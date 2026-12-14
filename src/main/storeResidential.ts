/**
 * 静态住宅节点池持久化。
 * 凭据（password）只在此层与配置编译器之间流转，视图层永远拿不到明文。
 */
import { randomUUID } from 'node:crypto'
import type { ResidentialNode, ResidentialNodeView, ResidentialSource } from '@shared/domain'
import { openDatabase } from './store'

export interface ResidentialRow {
  id: string
  label: string
  host: string
  port: number
  username: string
  password: string
  source: string
  enabled: number
  created_at: number
  updated_at: number
}

function rowToNode(row: ResidentialRow): ResidentialNode {
  return {
    id: row.id,
    label: row.label,
    host: row.host,
    port: row.port,
    username: row.username,
    password: row.password,
    source: (row.source || 'manual') as ResidentialSource,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function residentialToView(node: ResidentialNode): ResidentialNodeView {
  return {
    id: node.id,
    label: node.label,
    host: node.host,
    port: node.port,
    username: node.username,
    source: node.source,
    enabled: node.enabled,
    secretSet: node.password.length > 0,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  }
}

export function listResidential(): ResidentialNode[] {
  const conn = openDatabase()
  const rows = conn.prepare('SELECT * FROM residential_nodes ORDER BY created_at ASC').all() as ResidentialRow[]
  return rows.map(rowToNode)
}

export function getResidential(id: string): ResidentialNode | null {
  const conn = openDatabase()
  const row = conn.prepare('SELECT * FROM residential_nodes WHERE id = ?').get(id) as ResidentialRow | undefined
  return row ? rowToNode(row) : null
}

/** 已存在的去重键（host:port:username），供批量导入预检使用 */
export function existingResidentialKeys(): Set<string> {
  return new Set(listResidential().map((n) => `${n.host.toLowerCase()}:${n.port}:${n.username.toLowerCase()}`))
}

export interface ResidentialInsert {
  label: string
  host: string
  port: number
  username: string
  password: string
  source: ResidentialSource
  enabled?: boolean
}

/**
 * 批量插入，使用事务保证原子性。
 * 已存在（同 host+port+username）的行会被跳过，返回实际插入数。
 */
export function insertResidentialBatch(items: ResidentialInsert[]): { inserted: number; skipped: number } {
  const conn = openDatabase()
  const now = Date.now()
  const stmt = conn.prepare(
    `INSERT INTO residential_nodes
       (id, label, host, port, username, password, source, enabled, created_at, updated_at)
     VALUES (@id, @label, @host, @port, @username, @password, @source, @enabled, @created_at, @updated_at)
     ON CONFLICT(host, port, username) DO NOTHING`,
  )

  let inserted = 0
  let skipped = 0
  const tx = conn.transaction((rows: ResidentialInsert[]) => {
    for (const row of rows) {
      const result = stmt.run({
        id: randomUUID(),
        label: row.label,
        host: row.host,
        port: row.port,
        username: row.username,
        password: row.password,
        source: row.source,
        enabled: row.enabled === false ? 0 : 1,
        created_at: now,
        updated_at: now,
      })
      if (result.changes > 0) inserted += 1
      else skipped += 1
    }
  })
  tx(items)
  return { inserted, skipped }
}

export function saveResidential(node: ResidentialNode): ResidentialNode {
  const conn = openDatabase()
  const exists = getResidential(node.id) !== null
  const now = Date.now()
  const createdAt = exists ? (getResidential(node.id) as ResidentialNode).createdAt : now

  conn
    .prepare(
      `INSERT INTO residential_nodes
         (id, label, host, port, username, password, source, enabled, created_at, updated_at)
       VALUES (@id, @label, @host, @port, @username, @password, @source, @enabled, @created_at, @updated_at)
       ON CONFLICT(id) DO UPDATE SET
         label = excluded.label,
         host = excluded.host,
         port = excluded.port,
         username = excluded.username,
         password = excluded.password,
         source = excluded.source,
         enabled = excluded.enabled,
         updated_at = excluded.updated_at`,
    )
    .run({
      id: node.id,
      label: node.label,
      host: node.host,
      port: node.port,
      username: node.username,
      password: node.password,
      source: node.source,
      enabled: node.enabled ? 1 : 0,
      created_at: createdAt,
      updated_at: now,
    })

  return { ...node, createdAt, updatedAt: now }
}

export function deleteResidential(id: string): boolean {
  const conn = openDatabase()
  return conn.prepare('DELETE FROM residential_nodes WHERE id = ?').run(id).changes > 0
}

export function newResidentialId(): string {
  return randomUUID()
}
