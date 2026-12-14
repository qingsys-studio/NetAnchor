/**
 * Phase 3：四维风控合规体检引擎。
 *
 * 硬约束：所有检测必须经 `socks5h://127.0.0.1:<local_port>` 隧道出网，
 * 严禁本机直连（否则测到的出口 IP 是本机，结论毫无意义）。
 *
 * 四个维度：
 *   1. 出口 IP 情报（IP / 国家 / ASN / ASN 类型 isp|hosting）
 *   2. 地域一致性（实际国家 vs 槽位目标国家）
 *   3. HTTPS HEAD 延迟探针（3 次取均值 + 丢包率）
 *   4. 综合裁决 PASS / WARN / BLOCK 并落库
 */
import type {
  AccountSlot,
  AsnKind,
  ComplianceCheck,
  ComplianceStatus,
  ResidentialNode,
  TransitNode,
} from '@shared/domain'
import { COMPLIANCE_THRESHOLDS } from '@shared/domain'
import { logger } from './logger'
import { saveComplianceCheck } from './storeCompliance'
import { requestViaSocks, SocksTunnelError } from './socksTunnel'

/** IP 情报查询端点（经隧道访问，因此必须支持 HTTPS + 返回结构化字段） */
const IP_INTEL_ENDPOINT = {
  host: 'ipinfo.io',
  port: 443,
  path: '/json',
} as const

/** 延迟探针目标：真实站点，能反映实际可用性 */
export const LATENCY_PROBE_TARGETS = ['https://www.tiktok.com', 'https://x.com'] as const

export interface IpIntel {
  ip: string | null
  countryCode: string | null
  countryName: string | null
  asn: string | null
  asnName: string | null
  asnKind: AsnKind
  isp: string | null
}

/**
 * 从 ASN 组织名判定类型。
 * 这是「住宅 vs 机房」区分的核心启发式：
 * 云厂商 / 数据中心 ASN 名称通常含 hosting 关键词。
 */
const HOSTING_KEYWORDS = [
  'hosting',
  'datacenter',
  'data center',
  'cloud',
  'vps',
  'server',
  'amazon',
  'aws',
  'google',
  'microsoft',
  'azure',
  'digitalocean',
  'linode',
  'vultr',
  'ovh',
  'hetzner',
  'alibaba',
  'aliyun',
  'tencent',
  'oracle',
  'contabo',
  'rackspace',
  'leaseweb',
  'choopa',
  'colocation',
  'colo',
  'idc',
]

const ISP_KEYWORDS = [
  'telecom',
  'communications',
  'broadband',
  'cable',
  'fiber',
  'mobile',
  'wireless',
  'cellular',
  'internet service',
  'telefonica',
  'vodafone',
  'verizon',
  'comcast',
  'at&t',
  'orange',
  'dtag',
  'deutsche telekom',
  'ntt',
  'kddi',
  'softbank',
  'chinanet',
  'china telecom',
  'china unicom',
  'china mobile',
]

export function classifyAsn(orgName: string | null): AsnKind {
  if (!orgName) return 'unknown'
  const lower = orgName.toLowerCase()
  // hosting 判定优先：云厂商名称往往同时含 telecom 之类字样，先判机房
  if (HOSTING_KEYWORDS.some((k) => lower.includes(k))) return 'hosting'
  if (ISP_KEYWORDS.some((k) => lower.includes(k))) return 'isp'
  return 'unknown'
}

interface IpInfoResponse {
  ip?: string
  country?: string
  city?: string
  org?: string
  // ipinfo 的 org 形如 "AS15169 Google LLC"
}

function parseAsnFromOrg(org: string | undefined): { asn: string | null; asnName: string | null } {
  if (!org) return { asn: null, asnName: null }
  const m = /^(AS\d+)\s+(.*)$/i.exec(org.trim())
  if (m) return { asn: m[1] ?? null, asnName: m[2] ?? null }
  return { asn: null, asnName: org }
}

/** 维度 1：经隧道查询出口 IP 情报 */
async function probeIpIntel(localPort: number, timeoutMs: number): Promise<IpIntel> {
  const res = await requestViaSocks({
    localPort,
    targetHost: IP_INTEL_ENDPOINT.host,
    targetPort: IP_INTEL_ENDPOINT.port,
    method: 'GET',
    path: IP_INTEL_ENDPOINT.path,
    headers: { Accept: 'application/json' },
    tls: true,
    timeoutMs,
  })

  if (res.status < 200 || res.status >= 300) {
    throw new SocksTunnelError('http', `IP 情报接口返回 HTTP ${res.status}`)
  }

  let parsed: IpInfoResponse
  try {
    parsed = JSON.parse(res.body) as IpInfoResponse
  } catch {
    throw new SocksTunnelError('http', 'IP 情报接口返回非 JSON 内容')
  }

  const { asn, asnName } = parseAsnFromOrg(parsed.org)
  return {
    ip: parsed.ip ?? null,
    countryCode: parsed.country ? parsed.country.toUpperCase() : null,
    countryName: parsed.country ?? null,
    asn,
    asnName,
    asnKind: classifyAsn(parsed.org ?? null),
    isp: parsed.org ?? null,
  }
}

/** 维度 3：单次 HTTPS HEAD 探针，返回往返耗时（ms） */
async function probeHeadOnce(localPort: number, target: string, timeoutMs: number): Promise<number> {
  const url = new URL(target)
  const started = Date.now()
  const res = await requestViaSocks({
    localPort,
    targetHost: url.hostname,
    targetPort: Number(url.port || '443'),
    method: 'HEAD',
    path: `${url.pathname}${url.search}` || '/',
    tls: true,
    timeoutMs,
  })
  if (res.status < 200 || res.status >= 400) {
    throw new SocksTunnelError('http', `HEAD 探针返回 HTTP ${res.status}`)
  }
  return Date.now() - started
}

export interface ComplianceResult {
  check: ComplianceCheck
  /** 原始探针明细，供 UI 展开查看 */
  detail: {
    samples: number[]
    successCount: number
    probeTarget: string
  }
}

export interface ComplianceInput {
  slot: AccountSlot
  residential: ResidentialNode | null
  transit: TransitNode | null
  /** 单次探针超时 */
  timeoutMs?: number
}

/**
 * 执行一次完整体检。
 *
 * 失败也要落库（status=BLOCK），因为「隧道不可达」本身就是需要留痕的风控结论。
 */
export async function runComplianceCheck(input: ComplianceInput): Promise<ComplianceResult> {
  const { slot, residential, transit } = input
  const timeoutMs = input.timeoutMs ?? 8000
  const checkedAt = Date.now()
  const localPort = slot.localPort
  const expectedCountry = slot.targetCountry.toUpperCase() || null

  const base = {
    slotId: slot.id,
    checkedAt,
    localPort,
    egressIp: null,
    countryCode: null,
    countryName: null,
    asn: null,
    asnName: null,
    asnKind: 'unknown' as AsnKind,
    isp: null,
    expectedCountry,
    countryMatched: false,
    probeTarget: LATENCY_PROBE_TARGETS[0],
    latencyMs: null,
    packetLoss: 0,
    tunnelReachable: false,
    reasons: [] as string[],
    failedStage: null as ComplianceCheck['failedStage'],
  }

  // ---- 维度 0：前置条件 ----
  if (!residential) {
    const check = saveComplianceCheck({
      ...base,
      status: 'BLOCK',
      reasons: ['未绑定静态住宅节点，无法发起探测'],
      failedStage: 'tunnel',
    })
    return { check, detail: { samples: [], successCount: 0, probeTarget: base.probeTarget } }
  }

  logger.info('compliance', `开始体检槽位「${slot.name}」（端口 ${localPort}，中转 ${slot.useTransit ? '开' : '关'}）`)

  // ---- 维度 1：出口 IP 情报（经隧道） ----
  let intel: IpIntel
  try {
    intel = await probeIpIntel(localPort, timeoutMs)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const check = saveComplianceCheck({
      ...base,
      status: 'BLOCK',
      reasons: [`隧道不可达或 IP 情报获取失败：${message}`],
      failedStage: 'tunnel',
      tunnelReachable: false,
    })
    logger.warn('compliance', `槽位「${slot.name}」体检中断: ${message}`)
    return { check, detail: { samples: [], successCount: 0, probeTarget: base.probeTarget } }
  }

  const reasons: string[] = []
  let status: ComplianceStatus = 'PASS'

  // ---- 维度 2：地域一致性 ----
  const countryMatched = expectedCountry !== null && intel.countryCode === expectedCountry
  if (expectedCountry && !countryMatched) {
    reasons.push(`出口国家 ${intel.countryCode ?? '未知'} 与目标国家 ${expectedCountry} 不一致`)
    status = 'BLOCK'
  }

  // ---- ASN 类型：机房 IP 直接 BLOCK ----
  if (intel.asnKind === 'hosting') {
    reasons.push(`出口为机房 IP（${intel.isp ?? intel.asn ?? '未知 ASN'}），非住宅属性`)
    status = 'BLOCK'
  } else if (intel.asnKind === 'unknown') {
    reasons.push('无法判定 ASN 类型（名称未命中 ISP/机房特征），请人工复核')
    if (status === 'PASS') status = 'WARN'
  }

  // ---- 维度 3：HTTPS HEAD 延迟探针（3 次取均值） ----
  const samples: number[] = []
  let successCount = 0
  const probeTarget = LATENCY_PROBE_TARGETS[0]

  for (let i = 0; i < COMPLIANCE_THRESHOLDS.probeSamples; i += 1) {
    try {
      const ms = await probeHeadOnce(localPort, probeTarget, timeoutMs)
      samples.push(ms)
      successCount += 1
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.warn('compliance', `第 ${i + 1} 次探针失败: ${message}`)
    }
  }

  const totalProbes = COMPLIANCE_THRESHOLDS.probeSamples
  const packetLoss = totalProbes > 0 ? (totalProbes - successCount) / totalProbes : 0
  const latencyMs = samples.length > 0 ? samples.reduce((a, b) => a + b, 0) / samples.length : null

  if (successCount === 0) {
    reasons.push(`延迟探针全部失败（${probeTarget}），隧道虽通但目标不可达`)
    status = 'BLOCK'
  } else {
    if (packetLoss > COMPLIANCE_THRESHOLDS.maxPacketLoss) {
      reasons.push(`丢包率 ${(packetLoss * 100).toFixed(1)}% 超过阈值 ${(COMPLIANCE_THRESHOLDS.maxPacketLoss * 100).toFixed(0)}%`)
      if (status === 'PASS') status = 'WARN'
    }
    if (latencyMs !== null && latencyMs > COMPLIANCE_THRESHOLDS.maxLatencyMs) {
      reasons.push(`平均延迟 ${Math.round(latencyMs)}ms 超过阈值 ${COMPLIANCE_THRESHOLDS.maxLatencyMs}ms`)
      if (status === 'PASS') status = 'WARN'
    }
    if (status === 'WARN' && !slot.useTransit && transit) {
      reasons.push('建议开启中转加速以降低延迟')
    }
  }

  if (status === 'PASS') {
    reasons.push('出口属性、地域一致性与延迟均在合规范围内')
  }

  const check = saveComplianceCheck({
    ...base,
    status,
    egressIp: intel.ip,
    countryCode: intel.countryCode,
    countryName: intel.countryName,
    asn: intel.asn,
    asnName: intel.asnName,
    asnKind: intel.asnKind,
    isp: intel.isp,
    countryMatched,
    probeTarget,
    latencyMs,
    packetLoss,
    tunnelReachable: true,
    reasons,
    failedStage: status === 'BLOCK' ? (countryMatched ? 'latency' : 'geo') : null,
  })

  logger.info(
    'compliance',
    `槽位「${slot.name}」体检完成: ${status}（IP ${intel.ip ?? '-'} / ${intel.countryCode ?? '-'} / ${intel.asnKind} / ${latencyMs !== null ? Math.round(latencyMs) + 'ms' : '-'} / 丢包 ${(packetLoss * 100).toFixed(0)}%）`,
  )

  return { check, detail: { samples, successCount, probeTarget } }
}
