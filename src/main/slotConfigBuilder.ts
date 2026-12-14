/**
 * Phase 2 确定性配置编译器：账号槽位 → sing-box 配置。
 *
 * 与 Phase 1 的 profile 模式并存：
 * - Phase 1：单 mixed 入站 + 出站档案（buildConfig，保持不变）
 * - Phase 2：每槽位独立 socks 入站 + 住宅出站（可选经中转双跳）
 *
 * 链式转发语义：
 *   未开中转：in-slot-<id>  →  out-resi-<id>
 *   开启中转：in-slot-<id>  →  out-resi-<id>  --detour-->  out-transit-<id>
 *
 * 已用 runtime/bin/sing-box.exe check 实测以下写法在 1.14.8 有效：
 * - DNS 新格式 { type: "https", server: ..., detour: ... }
 * - 嗅探改为路由动作 { action: "sniff" }
 * - socks 出站支持 detour 字段
 */
import type { AccountSlot, AppSettings, ResidentialNode, TransitNode } from '@shared/domain'
import type { FieldError } from '@shared/validate'
import { isHost } from '@shared/validate'

export const SLOT_INBOUND_PREFIX = 'in-slot-'
export const RESI_OUTBOUND_PREFIX = 'out-resi-'
export const TRANSIT_OUTBOUND_PREFIX = 'out-transit-'

/** 短 id，避免 tag 过长；同一槽位三元 tag 用同一后缀 */
function shortId(slotId: string): string {
  return slotId.replace(/-/g, '').slice(0, 8)
}

export function slotInboundTag(slotId: string): string {
  return `${SLOT_INBOUND_PREFIX}${shortId(slotId)}`
}

export function resiOutboundTag(slotId: string): string {
  return `${RESI_OUTBOUND_PREFIX}${shortId(slotId)}`
}

export function transitOutboundTag(slotId: string): string {
  return `${TRANSIT_OUTBOUND_PREFIX}${shortId(slotId)}`
}

export interface SlotBundle {
  slot: AccountSlot
  residential: ResidentialNode
  transit: TransitNode | null
}

export interface SlotBuiltConfig {
  config: Record<string, unknown>
  inboundTags: string[]
  outboundTags: string[]
  /** 每个槽位的跳数（1=直连住宅，2=经中转） */
  hopsBySlot: Record<string, number>
  warnings: string[]
}

/**
 * 生成配置前的硬门禁。
 * 端口冲突必须在这里拦下：槽位靠端口隔离，端口重复等于隔离失效。
 */
export function validateSlots(settings: AppSettings, bundles: SlotBundle[]): FieldError[] {
  const errors: FieldError[] = []

  if (bundles.length === 0) {
    errors.push({
      path: 'slots',
      code: 'missing',
      message: '没有任何启用的账号槽位，无法生成隔离配置',
    })
    return errors
  }

  // 槽位端口两两冲突 + 与全局监听/控制端口冲突
  const seen = new Map<number, string>()
  for (const bundle of bundles) {
    const { slot } = bundle
    if (!Number.isInteger(slot.localPort) || slot.localPort < 1 || slot.localPort > 65535) {
      errors.push({
        path: `slot[${slot.name}].localPort`,
        code: 'out_of_range',
        message: `槽位「${slot.name}」本地端口必须在 1-65535 之间`,
      })
      continue
    }
    const prev = seen.get(slot.localPort)
    if (prev) {
      errors.push({
        path: `slot[${slot.name}].localPort`,
        code: 'port_conflict',
        message: `槽位「${slot.name}」端口 ${slot.localPort} 与「${prev}」重复`,
      })
    } else {
      seen.set(slot.localPort, slot.name)
    }
    if (slot.localPort === settings.listenPort || slot.localPort === settings.controlPort) {
      errors.push({
        path: `slot[${slot.name}].localPort`,
        code: 'port_conflict',
        message: `槽位「${slot.name}」端口 ${slot.localPort} 与全局端口冲突`,
      })
    }

    // 住宅节点必填
    if (!bundle.residential) {
      errors.push({
        path: `slot[${slot.name}].residentialId`,
        code: 'missing',
        message: `槽位「${slot.name}」未绑定静态住宅节点`,
      })
      continue
    }
    if (!isHost(bundle.residential.host)) {
      errors.push({
        path: `slot[${slot.name}].residential.host`,
        code: 'invalid_host',
        message: `槽位「${slot.name}」的住宅节点地址非法`,
      })
    }
    if (bundle.residential.port < 1 || bundle.residential.port > 65535) {
      errors.push({
        path: `slot[${slot.name}].residential.port`,
        code: 'out_of_range',
        message: `槽位「${slot.name}」的住宅节点端口非法`,
      })
    }

    // 开启中转时必须存在有效中转节点，否则双跳不成立
    if (slot.useTransit) {
      if (!bundle.transit) {
        errors.push({
          path: `slot[${slot.name}].transitId`,
          code: 'missing',
          message: `槽位「${slot.name}」已开启中转但未绑定有效中转节点`,
        })
      } else {
        if (!isHost(bundle.transit.host)) {
          errors.push({
            path: `slot[${slot.name}].transit.host`,
            code: 'invalid_host',
            message: `槽位「${slot.name}」的中转节点地址非法`,
          })
        }
        if (bundle.transit.port < 1 || bundle.transit.port > 65535) {
          errors.push({
            path: `slot[${slot.name}].transit.port`,
            code: 'out_of_range',
            message: `槽位「${slot.name}」的中转节点端口非法`,
          })
        }
      }
    }
  }

  return errors
}

function buildResidentialOutbound(slot: AccountSlot, residential: ResidentialNode, transit: TransitNode | null): Record<string, unknown> {
  const outbound: Record<string, unknown> = {
    type: 'socks',
    tag: resiOutboundTag(slot.id),
    server: residential.host,
    server_port: residential.port,
    version: '5',
  }
  if (residential.username) outbound.username = residential.username
  if (residential.password) outbound.password = residential.password

  // 关键：开启中转时，住宅出站经中转出站转发，形成双跳链
  if (slot.useTransit && transit) {
    outbound.detour = transitOutboundTag(slot.id)
  }
  return outbound
}

function buildTransitOutbound(slot: AccountSlot, transit: TransitNode): Record<string, unknown> {
  const base = {
    tag: transitOutboundTag(slot.id),
    server: transit.host,
    server_port: transit.port,
  }

  switch (transit.protocol) {
    case 'socks5':
      return {
        type: 'socks',
        ...base,
        version: '5',
        ...(transit.username ? { username: transit.username } : {}),
        ...(transit.password ? { password: transit.password } : {}),
      }
    case 'shadowsocks':
      return {
        type: 'shadowsocks',
        ...base,
        method: transit.method,
        password: transit.password,
      }
    case 'vless':
      return {
        type: 'vless',
        ...base,
        uuid: transit.uuid,
        ...(transit.tls
          ? {
              tls: {
                enabled: true,
                server_name: transit.sni.trim().length > 0 ? transit.sni : transit.host,
              },
            }
          : {}),
      }
    default: {
      const exhaustive: never = transit.protocol
      throw new Error(`不支持的中转协议: ${String(exhaustive)}`)
    }
  }
}

/**
 * 构建槽位配置。
 *
 * DNS 策略：全部走远程 DoH，且 detour 指向首个槽位的出站，
 * 确保 DNS 查询本身也经代理，杜绝本地 DNS 泄漏。
 */
export function buildSlotConfig(settings: AppSettings, bundles: SlotBundle[]): SlotBuiltConfig {
  const warnings: string[] = []

  const inbounds: Record<string, unknown>[] = []
  const outbounds: Record<string, unknown>[] = []
  const rules: Record<string, unknown>[] = []
  const inboundTags: string[] = []
  const outboundTags: string[] = []
  const hopsBySlot: Record<string, number> = {}

  // 嗅探必须作为独立动作规则置顶，1.14.8 已移除入站级 sniff 字段
  rules.push({ action: 'sniff' })

  for (const bundle of bundles) {
    const { slot, residential, transit } = bundle
    const inTag = slotInboundTag(slot.id)
    const resiTag = resiOutboundTag(slot.id)

    inbounds.push({
      type: 'socks',
      tag: inTag,
      listen: '127.0.0.1',
      listen_port: slot.localPort,
    })
    inboundTags.push(inTag)

    if (slot.useTransit && transit) {
      outbounds.push(buildTransitOutbound(slot, transit))
      outboundTags.push(transitOutboundTag(slot.id))
      hopsBySlot[slot.id] = 2
    } else {
      hopsBySlot[slot.id] = 1
    }

    outbounds.push(buildResidentialOutbound(slot, residential, transit))
    outboundTags.push(resiTag)

    rules.push({
      inbound: [inTag],
      action: 'route',
      outbound: resiTag,
    })
  }

  // DNS 的 detour 必须指向真实存在的出站；用首个槽位的住宅出站（含其自身的 detour 链）
  const dnsDetour = outboundTags[0] ?? 'direct-fallback'
  outbounds.push({ type: 'direct', tag: 'direct-fallback' })
  outboundTags.push('direct-fallback')

  const config: Record<string, unknown> = {
    log: {
      level: settings.logLevel,
      timestamp: true,
    },
    dns: {
      servers: [
        {
          tag: 'dns-remote',
          // 1.14.0 起必须使用新格式，旧的 address 字段已被移除
          type: 'https',
          server: '1.1.1.1',
          detour: dnsDetour,
        },
      ],
      final: 'dns-remote',
      strategy: 'prefer_ipv4',
      disable_cache: false,
    },
    inbounds,
    outbounds,
    route: {
      rules,
      final: 'direct-fallback',
      auto_detect_interface: true,
      // 默认域名解析策略同样走远程
      default_domain_resolver: 'dns-remote',
    },
    experimental: {
      clash_api: {
        external_controller: `${settings.listenAddress === '0.0.0.0' ? '127.0.0.1' : settings.listenAddress}:${settings.controlPort}`,
        secret: '',
      },
    },
  }

  const directCount = bundles.filter((b) => !b.slot.useTransit).length
  const transitCount = bundles.length - directCount
  if (transitCount > 0) {
    warnings.push(`${transitCount} 个槽位启用中转（双跳），${directCount} 个直连住宅（单跳）`)
  }
  warnings.push('DNS 全部走远程 DoH 并经代理出站，查询不经过本机解析器')

  return { config, inboundTags, outboundTags, hopsBySlot, warnings }
}

/**
 * 槽位配置的结构自检。
 * 相比 Phase 1 增加了 detour 引用完整性检查：
 * detour 指向的 tag 必须存在于 outbounds，否则 sing-box 会启动失败。
 */
export function selfCheckSlotConfig(config: Record<string, unknown>): FieldError[] {
  const errors: FieldError[] = []

  const outbounds = Array.isArray(config.outbounds) ? (config.outbounds as Record<string, unknown>[]) : []
  const inbounds = Array.isArray(config.inbounds) ? (config.inbounds as Record<string, unknown>[]) : []

  if (outbounds.length === 0) {
    errors.push({ path: 'config.outbounds', code: 'missing', message: '不存在任何出站' })
  }
  if (inbounds.length === 0) {
    errors.push({ path: 'config.inbounds', code: 'missing', message: '不存在任何入站' })
  }

  const tags = new Set<string>()
  for (const [i, ob] of outbounds.entries()) {
    const tag = ob.tag
    if (typeof tag !== 'string' || tag.length === 0) {
      errors.push({ path: `config.outbounds[${i}].tag`, code: 'required', message: '出站 tag 不能为空' })
      continue
    }
    if (tags.has(tag)) {
      errors.push({ path: `config.outbounds[${i}].tag`, code: 'duplicate', message: `出站 tag 重复: ${tag}` })
    }
    tags.add(tag)
  }

  // detour 引用完整性：这是链式转发最容易出错的地方
  for (const [i, ob] of outbounds.entries()) {
    const detour = ob.detour
    if (detour === undefined) continue
    if (typeof detour !== 'string' || !tags.has(detour)) {
      errors.push({
        path: `config.outbounds[${i}].detour`,
        code: 'dangling_reference',
        message: `detour 指向不存在的出站: ${String(detour)}`,
      })
    }
  }

  // DNS detour 同样必须有效
  const dns = config.dns as Record<string, unknown> | undefined
  const servers = Array.isArray(dns?.servers) ? (dns?.servers as Record<string, unknown>[]) : []
  for (const [i, srv] of servers.entries()) {
    const detour = srv.detour
    if (detour !== undefined && (typeof detour !== 'string' || !tags.has(detour))) {
      errors.push({
        path: `config.dns.servers[${i}].detour`,
        code: 'dangling_reference',
        message: `DNS detour 指向不存在的出站: ${String(detour)}`,
      })
    }
  }

  // 路由规则引用的出站必须存在
  const route = config.route as Record<string, unknown> | undefined
  const rules = Array.isArray(route?.rules) ? (route?.rules as Record<string, unknown>[]) : []
  for (const [i, rule] of rules.entries()) {
    const outbound = rule.outbound
    if (outbound !== undefined && (typeof outbound !== 'string' || !tags.has(outbound))) {
      errors.push({
        path: `config.route.rules[${i}].outbound`,
        code: 'dangling_reference',
        message: `路由规则指向不存在的出站: ${String(outbound)}`,
      })
    }
  }

  return errors
}
