/**
 * 跨境中转节点持久化。
 */
import { randomUUID } from 'node:crypto'
import type { TransitNode, TransitNodeView, TransitProtocol } from '@shared/domain'
import { openDatabase } from './store'

interface TransitRow {
  id: string
  label: string
  protocol: string
  host: string
  port: number
  username: string
  password: string
  method: string
  uuid: string
  sni: string
  tls: number
  enabled: number
  created_at: number
  updated_at: number
}

function rowToNode(row: TransitRow): TransitNode {
  return {
    id: row.id,
    label: row.label,
    protocol: (row.protocol || 'socks5') as TransitProtocol,
    host: row.host,
    port: row.port,
    username: row.username,
    password: row.password,
    method: row.method,
    uuid: row.uuid,
    sni: row.sni,
    tls: row.tls === 1,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function transitToView(node: TransitNode): TransitNodeView {
  const secret = node.protocol === 'vless' ? node.uuid : node.password
  return {
    id: node.id,
    label: node.label,
    protocol: node.protocol,
    host: node.host,
    port: node.port,
    username: node.username,
    method: node.method,
    sni: node.sni,
    tls: node.tls,
    enabled: node.enabled,
    secretSet: secret.length > 0,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  }
}

export function listTransit(): TransitNode[] {
  const conn = openDatabase()
  const rows = conn.prepare('SELECT * FROM transit_nodes ORDER BY created_at ASC').all() as TransitRow[]
  return rows.map(rowToNode)
}

export function getTransit(id: string): TransitNode | null {
  const conn = openDatabase()
  const row = conn.prepare('SELECT * FROM transit_nodes WHERE id = ?').get(id) as TransitRow | undefined
  return row ? rowToNode(row) : null
}

export function getTransitByLabel(label: string): TransitNode | null {
  const conn = openDatabase()
  const row = conn.prepare('SELECT * FROM transit_nodes WHERE label = ?').get(label) as TransitRow | undefined
  return row ? rowToNode(row) : null
}

export function saveTransit(node: TransitNode): TransitNode {
  const conn = openDatabase()
  const exists = getTransit(node.id) !== null
  const now = Date.now()
  const createdAt = exists ? (getTransit(node.id) as TransitNode).createdAt : now

  conn
    .prepare(
      `INSERT INTO transit_nodes
         (id, label, protocol, host, port, username, password, method, uuid, sni, tls, enabled, created_at, updated_at)
       VALUES (@id, @label, @protocol, @host, @port, @username, @password, @method, @uuid, @sni, @tls, @enabled, @created_at, @updated_at)
       ON CONFLICT(id) DO UPDATE SET
         label = excluded.label,
         protocol = excluded.protocol,
         host = excluded.host,
         port = excluded.port,
         username = excluded.username,
         password = excluded.password,
         method = excluded.method,
         uuid = excluded.uuid,
         sni = excluded.sni,
         tls = excluded.tls,
         enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
    )
    .run({
      id: node.id,
      label: node.label,
      protocol: node.protocol,
      host: node.host,
      port: node.port,
      username: node.username,
      password: node.password,
      method: node.method,
      uuid: node.uuid,
      sni: node.sni,
      tls: node.tls ? 1 : 0,
      enabled: node.enabled ? 1 : 0,
      created_at: createdAt,
      updated_at: now,
    })

  return { ...node, createdAt, updatedAt: now }
}

export function deleteTransit(id: string): boolean {
  const conn = openDatabase()
  return conn.prepare('DELETE FROM transit_nodes WHERE id = ?').run(id).changes > 0
}

export function newTransitId(): string {
  return randomUUID()
}

/** 中转节点标签被账号槽位引用时不允许直接删除，避免悬空关联 */
export function transitReferencedBy(id: string): boolean {
  const conn = openDatabase()
  const row = conn.prepare('SELECT COUNT(*) AS c FROM account_slots WHERE transit_id = ?').get(id) as { c: number }
  return row.c > 0
}
