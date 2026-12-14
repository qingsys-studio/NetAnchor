/**
 * 账号槽位持久化。
 * 槽位是「隔离矩阵」的一行：绑定一个住宅节点、（可选）一个中转节点，
 * 并独占一个本地隔离端口。
 */
import { randomUUID } from 'node:crypto'
import type { AccountSlot, AccountSlotView, ComplianceStatus } from '@shared/domain'
import { openDatabase } from './store'
import { getResidential } from './storeResidential'
import { getTransit } from './storeTransit'

interface SlotRow {
  id: string
  name: string
  residential_id: string | null
  transit_id: string | null
  use_transit: number
  target_country: string
  local_port: number
  enabled: number
  created_at: number
  updated_at: number
  bitbrowser_id: string | null
  bitbrowser_name: string | null
  account_handle: string | null
  notes: string | null
  health_status: string | null
  health_checked_at: number | null
  platform: string | null
}

function rowToSlot(row: SlotRow): AccountSlot {
  return {
    id: row.id,
    name: row.name,
    residentialId: row.residential_id,
    transitId: row.transit_id,
    useTransit: row.use_transit === 1,
    targetCountry: row.target_country,
    localPort: row.local_port,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    bitbrowserId: row.bitbrowser_id && row.bitbrowser_id.length > 0 ? row.bitbrowser_id : null,
    bitbrowserName: row.bitbrowser_name && row.bitbrowser_name.length > 0 ? row.bitbrowser_name : null,
    accountHandle: row.account_handle ?? '',
    notes: row.notes ?? '',
    healthStatus: (row.health_status ?? '') as AccountSlot['healthStatus'],
    healthCheckedAt: row.health_checked_at ?? null,
    platform: (row.platform ?? 'other') as AccountSlot['platform'],
  }
}

export function listSlots(): AccountSlot[] {
  const conn = openDatabase()
  const rows = conn.prepare('SELECT * FROM account_slots ORDER BY created_at ASC').all() as SlotRow[]
  return rows.map(rowToSlot)
}

export function getSlot(id: string): AccountSlot | null {
  const conn = openDatabase()
  const row = conn.prepare('SELECT * FROM account_slots WHERE id = ?').get(id) as SlotRow | undefined
  return row ? rowToSlot(row) : null
}

export function getSlotByName(name: string): AccountSlot | null {
  const conn = openDatabase()
  const row = conn.prepare('SELECT * FROM account_slots WHERE name = ?').get(name) as SlotRow | undefined
  return row ? rowToSlot(row) : null
}

/** 端口是否已被其它槽位占用（排除自身） */
export function slotPortTaken(port: number, excludeId?: string): boolean {
  const conn = openDatabase()
  const row = excludeId
    ? (conn.prepare('SELECT COUNT(*) AS c FROM account_slots WHERE local_port = ? AND id != ?').get(port, excludeId) as { c: number })
    : (conn.prepare('SELECT COUNT(*) AS c FROM account_slots WHERE local_port = ?').get(port) as { c: number })
  return row.c > 0
}

export function saveSlot(slot: AccountSlot): AccountSlot {
  const conn = openDatabase()
  const exists = getSlot(slot.id) !== null
  const now = Date.now()
  const createdAt = exists ? (getSlot(slot.id) as AccountSlot).createdAt : now

  conn
    .prepare(
      `INSERT INTO account_slots
         (id, name, residential_id, transit_id, use_transit, target_country, local_port, enabled,
          created_at, updated_at, bitbrowser_id, bitbrowser_name, account_handle, notes,
          health_status, health_checked_at, platform)
       VALUES (@id, @name, @residential_id, @transit_id, @use_transit, @target_country, @local_port, @enabled,
               @created_at, @updated_at, @bitbrowser_id, @bitbrowser_name, @account_handle, @notes,
               @health_status, @health_checked_at, @platform)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         residential_id = excluded.residential_id,
         transit_id = excluded.transit_id,
         use_transit = excluded.use_transit,
         target_country = excluded.target_country,
         local_port = excluded.local_port,
         enabled = excluded.enabled,
         bitbrowser_id = excluded.bitbrowser_id,
         bitbrowser_name = excluded.bitbrowser_name,
         account_handle = excluded.account_handle,
         notes = excluded.notes,
         health_status = excluded.health_status,
         health_checked_at = excluded.health_checked_at,
         platform = excluded.platform,
         updated_at = excluded.updated_at`,
    )
    .run({
      id: slot.id,
      name: slot.name,
      residential_id: slot.residentialId,
      transit_id: slot.transitId,
      use_transit: slot.useTransit ? 1 : 0,
      target_country: slot.targetCountry,
      local_port: slot.localPort,
      enabled: slot.enabled ? 1 : 0,
      created_at: createdAt,
      updated_at: now,
      bitbrowser_id: slot.bitbrowserId,
      bitbrowser_name: slot.bitbrowserName,
      account_handle: slot.accountHandle,
      notes: slot.notes,
      health_status: slot.healthStatus,
      health_checked_at: slot.healthCheckedAt,
      platform: slot.platform,
    })

  return { ...slot, createdAt, updatedAt: now }
}

/** 仅更新体检状态缓存（体检完成后调用，避免整行重写） */
export function updateSlotHealth(id: string, status: ComplianceStatus, checkedAt: number): void {
  const conn = openDatabase()
  conn
    .prepare('UPDATE account_slots SET health_status = ?, health_checked_at = ?, updated_at = ? WHERE id = ?')
    .run(status, checkedAt, Date.now(), id)
}

/** 查找已绑定某比特环境 id 的槽位（用于同步时避免重复绑定） */
export function findSlotByBitbrowserId(bitbrowserId: string): AccountSlot | null {
  const conn = openDatabase()
  const row = conn
    .prepare('SELECT * FROM account_slots WHERE bitbrowser_id = ? LIMIT 1')
    .get(bitbrowserId) as SlotRow | undefined
  return row ? rowToSlot(row) : null
}

/** 按本地端口查找槽位（导入快照时检测端口冲突） */
export function findSlotByLocalPort(port: number): AccountSlot | null {
  const conn = openDatabase()
  const row = conn.prepare('SELECT * FROM account_slots WHERE local_port = ? LIMIT 1').get(port) as SlotRow | undefined
  return row ? rowToSlot(row) : null
}

/** 已占用的比特环境 id 集合 */
export function boundBitbrowserIds(): Set<string> {
  const conn = openDatabase()
  const rows = conn
    .prepare("SELECT bitbrowser_id FROM account_slots WHERE bitbrowser_id IS NOT NULL AND bitbrowser_id != ''")
    .all() as { bitbrowser_id: string }[]
  return new Set(rows.map((r) => r.bitbrowser_id))
}

/** 已占用的本地端口集合，用于自动分配 */
export function usedLocalPorts(): Set<number> {
  const conn = openDatabase()
  const rows = conn.prepare('SELECT local_port FROM account_slots').all() as { local_port: number }[]
  return new Set(rows.map((r) => r.local_port))
}

export function deleteSlot(id: string): boolean {
  const conn = openDatabase()
  return conn.prepare('DELETE FROM account_slots WHERE id = ?').run(id).changes > 0
}

export function newSlotId(): string {
  return randomUUID()
}

export function residentialReferencedBy(id: string): boolean {
  const conn = openDatabase()
  const row = conn.prepare('SELECT COUNT(*) AS c FROM account_slots WHERE residential_id = ?').get(id) as { c: number }
  return row.c > 0
}

/** 把槽位展开成视图：附带关联节点的展示信息，凭据永不下发 */
export function slotToView(slot: AccountSlot): AccountSlotView {
  const residential = slot.residentialId ? getResidential(slot.residentialId) : null
  const transit = slot.transitId ? getTransit(slot.transitId) : null

  return {
    id: slot.id,
    name: slot.name,
    residentialId: slot.residentialId,
    residentialLabel: residential?.label ?? null,
    residentialEndpoint: residential ? `${residential.host}:${residential.port}` : null,
    residentalSource: residential?.source ?? null,
    transitId: slot.transitId,
    transitLabel: transit?.label ?? null,
    transitEndpoint: transit ? `${transit.host}:${transit.port}` : null,
    transitProtocol: transit?.protocol ?? null,
    useTransit: slot.useTransit,
    targetCountry: slot.targetCountry,
    localPort: slot.localPort,
    enabled: slot.enabled,
    createdAt: slot.createdAt,
    updatedAt: slot.updatedAt,
    bitbrowserId: slot.bitbrowserId,
    bitbrowserName: slot.bitbrowserName,
    accountHandle: slot.accountHandle,
    notes: slot.notes,
    healthStatus: slot.healthStatus,
    healthCheckedAt: slot.healthCheckedAt,
    platform: slot.platform,
  }
}

export function listSlotViews(): AccountSlotView[] {
  return listSlots().map(slotToView)
}
