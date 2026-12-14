/**
 * 合规体检记录持久化（Phase 3 第四维产出）。
 */
import { randomUUID } from 'node:crypto'
import type { AsnKind, ComplianceCheck, ComplianceStatus, ComplianceSummary } from '@shared/domain'
import { openDatabase } from './store'

interface ComplianceRow {
  id: string
  slot_id: string
  status: string
  checked_at: number
  local_port: number
  egress_ip: string | null
  country_code: string | null
  country_name: string | null
  asn: string | null
  asn_name: string | null
  asn_kind: string
  isp: string | null
  expected_country: string | null
  country_matched: number
  probe_target: string
  latency_ms: number | null
  packet_loss: number
  tunnel_reachable: number
  reasons: string
  failed_stage: string | null
}

function rowToCheck(row: ComplianceRow): ComplianceCheck {
  let reasons: string[] = []
  try {
    const parsed = JSON.parse(row.reasons) as unknown
    if (Array.isArray(parsed)) reasons = parsed.filter((r): r is string => typeof r === 'string')
  } catch {
    reasons = []
  }

  return {
    id: row.id,
    slotId: row.slot_id,
    status: row.status as ComplianceStatus,
    checkedAt: row.checked_at,
    localPort: row.local_port,
    egressIp: row.egress_ip,
    countryCode: row.country_code,
    countryName: row.country_name,
    asn: row.asn,
    asnName: row.asn_name,
    asnKind: (row.asn_kind || 'unknown') as AsnKind,
    isp: row.isp,
    expectedCountry: row.expected_country,
    countryMatched: row.country_matched === 1,
    probeTarget: row.probe_target,
    latencyMs: row.latency_ms,
    packetLoss: row.packet_loss,
    tunnelReachable: row.tunnel_reachable === 1,
    reasons,
    failedStage: (row.failed_stage as ComplianceCheck['failedStage']) ?? null,
  }
}

export function saveComplianceCheck(check: Omit<ComplianceCheck, 'id'> & { id?: string }): ComplianceCheck {
  const conn = openDatabase()
  const id = check.id ?? randomUUID()

  conn
    .prepare(
      `INSERT INTO compliance_checks
         (id, slot_id, status, checked_at, local_port, egress_ip, country_code, country_name,
          asn, asn_name, asn_kind, isp, expected_country, country_matched, probe_target,
          latency_ms, packet_loss, tunnel_reachable, reasons, failed_stage)
       VALUES (@id, @slot_id, @status, @checked_at, @local_port, @egress_ip, @country_code, @country_name,
               @asn, @asn_name, @asn_kind, @isp, @expected_country, @country_matched, @probe_target,
               @latency_ms, @packet_loss, @tunnel_reachable, @reasons, @failed_stage)`,
    )
    .run({
      id,
      slot_id: check.slotId,
      status: check.status,
      checked_at: check.checkedAt,
      local_port: check.localPort,
      egress_ip: check.egressIp,
      country_code: check.countryCode,
      country_name: check.countryName,
      asn: check.asn,
      asn_name: check.asnName,
      asn_kind: check.asnKind,
      isp: check.isp,
      expected_country: check.expectedCountry,
      country_matched: check.countryMatched ? 1 : 0,
      probe_target: check.probeTarget,
      latency_ms: check.latencyMs,
      packet_loss: check.packetLoss,
      tunnel_reachable: check.tunnelReachable ? 1 : 0,
      reasons: JSON.stringify(check.reasons),
      failed_stage: check.failedStage,
    })

  return { ...check, id }
}

export function listChecksForSlot(slotId: string, limit = 20): ComplianceCheck[] {
  const conn = openDatabase()
  const rows = conn
    .prepare('SELECT * FROM compliance_checks WHERE slot_id = ? ORDER BY checked_at DESC LIMIT ?')
    .all(slotId, limit) as ComplianceRow[]
  return rows.map(rowToCheck)
}

export function latestCheckForSlot(slotId: string): ComplianceCheck | null {
  const conn = openDatabase()
  const row = conn
    .prepare('SELECT * FROM compliance_checks WHERE slot_id = ? ORDER BY checked_at DESC LIMIT 1')
    .get(slotId) as ComplianceRow | undefined
  return row ? rowToCheck(row) : null
}

/** 矩阵页首屏需要的精简摘要，一次查询拿全部槽位的最新状态 */
export function latestSummaries(): ComplianceSummary[] {
  const conn = openDatabase()
  const rows = conn
    .prepare(
      `SELECT c.slot_id, c.status, c.checked_at, c.latency_ms, c.country_code, c.asn_kind
         FROM compliance_checks c
         JOIN (
           SELECT slot_id, MAX(checked_at) AS mx
             FROM compliance_checks
            GROUP BY slot_id
         ) latest ON latest.slot_id = c.slot_id AND latest.mx = c.checked_at`,
    )
    .all() as { slot_id: string; status: string; checked_at: number; latency_ms: number | null; country_code: string | null; asn_kind: string }[]

  return rows.map((r) => ({
    slotId: r.slot_id,
    status: r.status as ComplianceStatus,
    checkedAt: r.checked_at,
    latencyMs: r.latency_ms,
    countryCode: r.country_code,
    asnKind: (r.asn_kind || 'unknown') as AsnKind,
  }))
}

export function clearChecksForSlot(slotId: string): number {
  const conn = openDatabase()
  return conn.prepare('DELETE FROM compliance_checks WHERE slot_id = ?').run(slotId).changes
}
