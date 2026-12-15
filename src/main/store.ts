import Database from 'better-sqlite3'
import { existsSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import {
  DEFAULT_SETTINGS,
  LOG_LEVELS,
  type AppSettings,
  type LogLevel,
  type Profile,
  type ProfileView,
} from '@shared/domain'
import { toProfileView } from '@shared/profileView'
import { logger } from './logger'
import { getRuntimePaths } from './paths'

let db: Database.Database | null = null

const SCHEMA_VERSION = 3

/** 单例连接：启动时打开一次，退出时统一关闭 */
export function openDatabase(): Database.Database {
  if (db) return db
  const { dbFile } = getRuntimePaths()
  const isNew = !existsSync(dbFile)

  db = new Database(dbFile)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('synchronous = NORMAL')

  migrate(db)
  logger.info('db', `${isNew ? '已创建' : '已打开'}数据库 ${dbFile}`)
  return db
}

export function closeDatabase(): void {
  if (!db) return
  try {
    db.pragma('wal_checkpoint(TRUNCATE)')
    db.close()
  } finally {
    db = null
  }
}

export function databaseSizeBytes(): number {
  const { dbFile } = getRuntimePaths()
  let total = 0
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
    try {
      if (existsSync(f)) total += statSync(f).size
    } catch {
      // 忽略统计失败
    }
  }
  return total
}

function migrate(conn: Database.Database): void {
  const current = conn.pragma('user_version', { simple: true }) as number
  if (current >= SCHEMA_VERSION) return

  // v1：基础档案与设置
  if (current < 1) {
    conn.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS profiles (
      id               TEXT PRIMARY KEY,
      name             TEXT NOT NULL,
      remark           TEXT NOT NULL DEFAULT '',
      enabled          INTEGER NOT NULL DEFAULT 1,
      type             TEXT NOT NULL,
      server           TEXT NOT NULL DEFAULT '',
      server_port      INTEGER NOT NULL DEFAULT 0,
      sni              TEXT NOT NULL DEFAULT '',
      skip_cert_verify INTEGER NOT NULL DEFAULT 0,
      username         TEXT NOT NULL DEFAULT '',
      password         TEXT NOT NULL DEFAULT '',
      method           TEXT NOT NULL DEFAULT '',
      uuid             TEXT NOT NULL DEFAULT '',
      alter_id         INTEGER NOT NULL DEFAULT 0,
      security         TEXT NOT NULL DEFAULT 'auto',
      tls              INTEGER NOT NULL DEFAULT 0,
      flow             TEXT NOT NULL DEFAULT '',
      obfs_password    TEXT NOT NULL DEFAULT '',
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_name ON profiles (name);
  `)
    logger.info('db', 'schema 迁移至 v1')
  }

  // v2：静态住宅节点池 / 中转节点 / 账号槽位 / 合规体检记录
  if (current < 2) {
    conn.exec(`
    CREATE TABLE IF NOT EXISTS residential_nodes (
      id         TEXT PRIMARY KEY,
      label      TEXT NOT NULL,
      host       TEXT NOT NULL,
      port       INTEGER NOT NULL,
      username   TEXT NOT NULL DEFAULT '',
      password   TEXT NOT NULL DEFAULT '',
      source     TEXT NOT NULL DEFAULT 'manual',
      enabled    INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_residential_dedupe
      ON residential_nodes (host, port, username);

    CREATE TABLE IF NOT EXISTS transit_nodes (
      id         TEXT PRIMARY KEY,
      label      TEXT NOT NULL,
      protocol   TEXT NOT NULL,
      host       TEXT NOT NULL,
      port       INTEGER NOT NULL,
      username   TEXT NOT NULL DEFAULT '',
      password   TEXT NOT NULL DEFAULT '',
      method     TEXT NOT NULL DEFAULT '',
      uuid       TEXT NOT NULL DEFAULT '',
      sni        TEXT NOT NULL DEFAULT '',
      tls        INTEGER NOT NULL DEFAULT 0,
      enabled    INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_transit_label ON transit_nodes (label);

    CREATE TABLE IF NOT EXISTS account_slots (
      id             TEXT PRIMARY KEY,
      name           TEXT NOT NULL,
      residential_id TEXT,
      transit_id     TEXT,
      use_transit    INTEGER NOT NULL DEFAULT 0,
      target_country TEXT NOT NULL DEFAULT '',
      local_port     INTEGER NOT NULL,
      enabled        INTEGER NOT NULL DEFAULT 1,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL,
      FOREIGN KEY (residential_id) REFERENCES residential_nodes (id) ON DELETE SET NULL,
      FOREIGN KEY (transit_id) REFERENCES transit_nodes (id) ON DELETE SET NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_slot_name ON account_slots (name);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_slot_port ON account_slots (local_port);

    CREATE TABLE IF NOT EXISTS compliance_checks (
      id               TEXT PRIMARY KEY,
      slot_id          TEXT NOT NULL,
      status           TEXT NOT NULL,
      checked_at       INTEGER NOT NULL,
      local_port       INTEGER NOT NULL,
      egress_ip        TEXT,
      country_code     TEXT,
      country_name     TEXT,
      asn              TEXT,
      asn_name         TEXT,
      asn_kind         TEXT NOT NULL DEFAULT 'unknown',
      isp              TEXT,
      expected_country TEXT,
      country_matched  INTEGER NOT NULL DEFAULT 0,
      probe_target     TEXT NOT NULL DEFAULT '',
      latency_ms       REAL,
      packet_loss      REAL NOT NULL DEFAULT 0,
      tunnel_reachable INTEGER NOT NULL DEFAULT 0,
      reasons          TEXT NOT NULL DEFAULT '',
      failed_stage     TEXT,
      FOREIGN KEY (slot_id) REFERENCES account_slots (id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_compliance_slot ON compliance_checks (slot_id, checked_at DESC);
  `)
    logger.info('db', 'schema 迁移至 v2')
  }

  // v3：账号槽位补充比特浏览器绑定与运营台账字段
  // 必须用 PRAGMA table_info 逐列检测：v2 已上线的库不能重建表，
  // 只能 ALTER TABLE ADD COLUMN，否则会丢失已录入的槽位数据。
  if (current < 3) {
    const requiredColumns: { name: string; ddl: string }[] = [
      { name: 'bitbrowser_id', ddl: 'bitbrowser_id TEXT' },
      { name: 'bitbrowser_name', ddl: 'bitbrowser_name TEXT' },
      { name: 'account_handle', ddl: 'account_handle TEXT' },
      { name: 'notes', ddl: 'notes TEXT' },
      // 风控门禁需要读取最近一次体检状态，缓存在槽位上避免每次 JOIN
      { name: 'health_status', ddl: "health_status TEXT NOT NULL DEFAULT ''" },
      { name: 'health_checked_at', ddl: 'health_checked_at INTEGER' },
      { name: 'platform', ddl: "platform TEXT NOT NULL DEFAULT 'other'" },
    ]

    const existing = new Set(
      (conn.pragma('table_info(account_slots)') as { name: string }[]).map((c) => c.name),
    )

    for (const col of requiredColumns) {
      if (existing.has(col.name)) continue
      conn.exec(`ALTER TABLE account_slots ADD COLUMN ${col.ddl}`)
      logger.info('db', `account_slots 新增列 ${col.name}`)
    }

    // 台账唯一性：同一比特环境不应被两个槽位同时绑定
    conn.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_slot_bitbrowser
        ON account_slots (bitbrowser_id) WHERE bitbrowser_id IS NOT NULL AND bitbrowser_id != '';
    `)
    logger.info('db', 'schema 迁移至 v3')
  }

  conn.pragma(`user_version = ${SCHEMA_VERSION}`)
}

interface ProfileRow {
  id: string
  name: string
  remark: string
  enabled: number
  type: string
  server: string
  server_port: number
  sni: string
  skip_cert_verify: number
  username: string
  password: string
  method: string
  uuid: string
  alter_id: number
  security: string
  tls: number
  flow: string
  obfs_password: string
  created_at: number
  updated_at: number
}

function rowToProfile(row: ProfileRow): Profile {
  const common = {
    id: row.id,
    name: row.name,
    remark: row.remark,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  const remote = {
    server: row.server,
    serverPort: row.server_port,
    sni: row.sni,
    skipCertVerify: row.skip_cert_verify === 1,
  }

  switch (row.type) {
    case 'direct':
      return { ...common, type: 'direct' }
    case 'socks':
      return { ...common, ...remote, type: 'socks', version: '5', username: row.username, password: row.password }
    case 'http':
      return { ...common, ...remote, type: 'http', username: row.username, password: row.password }
    case 'shadowsocks':
      return { ...common, ...remote, type: 'shadowsocks', method: row.method, password: row.password }
    case 'vmess':
      return {
        ...common,
        ...remote,
        type: 'vmess',
        uuid: row.uuid,
        alterId: row.alter_id,
        security: (row.security || 'auto') as 'auto' | 'none' | 'aes-128-gcm' | 'chacha20-poly1305',
        tls: row.tls === 1,
      }
    case 'vless':
      return {
        ...common,
        ...remote,
        type: 'vless',
        uuid: row.uuid,
        flow: (row.flow === 'xtls-rprx-vision' ? row.flow : '') as '' | 'xtls-rprx-vision',
        tls: row.tls === 1,
      }
    case 'trojan':
      return { ...common, ...remote, type: 'trojan', password: row.password }
    case 'hysteria2':
      return { ...common, ...remote, type: 'hysteria2', password: row.password, obfsPassword: row.obfs_password }
    default:
      // 未知类型降级为直连，保证 UI 不炸
      return { ...common, type: 'direct' }
  }
}

export function listProfiles(): Profile[] {
  const conn = openDatabase()
  const rows = conn.prepare('SELECT * FROM profiles ORDER BY created_at ASC').all() as ProfileRow[]
  return rows.map(rowToProfile)
}

export function listProfileViews(): ProfileView[] {
  return listProfiles().map(toProfileView)
}

export function getProfile(id: string): Profile | null {
  const conn = openDatabase()
  const row = conn.prepare('SELECT * FROM profiles WHERE id = ?').get(id) as ProfileRow | undefined
  return row ? rowToProfile(row) : null
}

export function getProfileByName(name: string): Profile | null {
  const conn = openDatabase()
  const row = conn.prepare('SELECT * FROM profiles WHERE name = ?').get(name) as ProfileRow | undefined
  return row ? rowToProfile(row) : null
}

export interface ProfilePersist {
  profile: Profile
  isNew: boolean
}

export function saveProfile(profile: Profile): ProfilePersist {
  const conn = openDatabase()
  const exists = getProfile(profile.id) !== null
  const now = Date.now()
  const createdAt = exists ? (getProfile(profile.id) as Profile).createdAt : now

  const remote = profile.type === 'direct' ? null : profile

  const row = {
    id: profile.id,
    name: profile.name,
    remark: profile.remark,
    enabled: profile.enabled ? 1 : 0,
    type: profile.type,
    server: remote?.server ?? '',
    server_port: remote?.serverPort ?? 0,
    sni: remote?.sni ?? '',
    skip_cert_verify: remote && remote.skipCertVerify ? 1 : 0,
    username: profile.type === 'socks' || profile.type === 'http' ? profile.username : '',
    password:
      profile.type === 'socks' ||
      profile.type === 'http' ||
      profile.type === 'shadowsocks' ||
      profile.type === 'trojan' ||
      profile.type === 'hysteria2'
        ? profile.password
        : '',
    method: profile.type === 'shadowsocks' ? profile.method : '',
    uuid: profile.type === 'vmess' || profile.type === 'vless' ? profile.uuid : '',
    alter_id: profile.type === 'vmess' ? profile.alterId : 0,
    security: profile.type === 'vmess' ? profile.security : 'auto',
    tls: profile.type === 'vmess' || profile.type === 'vless' ? (profile.tls ? 1 : 0) : 0,
    flow: profile.type === 'vless' ? profile.flow : '',
    obfs_password: profile.type === 'hysteria2' ? profile.obfsPassword : '',
    created_at: createdAt,
    updated_at: now,
  }

  conn
    .prepare(
      `INSERT INTO profiles (
        id, name, remark, enabled, type, server, server_port, sni, skip_cert_verify,
        username, password, method, uuid, alter_id, security, tls, flow, obfs_password,
        created_at, updated_at
      ) VALUES (
        @id, @name, @remark, @enabled, @type, @server, @server_port, @sni, @skip_cert_verify,
        @username, @password, @method, @uuid, @alter_id, @security, @tls, @flow, @obfs_password,
        @created_at, @updated_at
      )
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        remark = excluded.remark,
        enabled = excluded.enabled,
        type = excluded.type,
        server = excluded.server,
        server_port = excluded.server_port,
        sni = excluded.sni,
        skip_cert_verify = excluded.skip_cert_verify,
        username = excluded.username,
        password = excluded.password,
        method = excluded.method,
        uuid = excluded.uuid,
        alter_id = excluded.alter_id,
        security = excluded.security,
        tls = excluded.tls,
        flow = excluded.flow,
        obfs_password = excluded.obfs_password,
        updated_at = excluded.updated_at`,
    )
    .run(row)

  return { profile: { ...profile, createdAt, updatedAt: now }, isNew: !exists }
}

export function deleteProfile(id: string): boolean {
  const conn = openDatabase()
  const result = conn.prepare('DELETE FROM profiles WHERE id = ?').run(id)
  return result.changes > 0
}

export function newProfileId(): string {
  return randomUUID()
}

/** 设置以 key-value 存储，读取时与默认值合并并逐字段校验类型 */
export function readSettings(): AppSettings {
  const conn = openDatabase()
  const rows = conn.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[]
  const stored = new Map(rows.map((r) => [r.key, r.value]))

  const num = (key: keyof AppSettings, fallback: number): number => {
    const raw = stored.get(key)
    const n = raw === undefined ? Number.NaN : Number(raw)
    return Number.isInteger(n) ? n : fallback
  }
  const bool = (key: keyof AppSettings, fallback: boolean): boolean => {
    const raw = stored.get(key)
    if (raw === 'true') return true
    if (raw === 'false') return false
    return fallback
  }
  const str = (key: keyof AppSettings, fallback: string): string => stored.get(key) ?? fallback

  const level = str('logLevel', DEFAULT_SETTINGS.logLevel)
  const activeId = stored.get('activeProfileId')

  return {
    listenAddress: str('listenAddress', DEFAULT_SETTINGS.listenAddress),
    listenPort: num('listenPort', DEFAULT_SETTINGS.listenPort),
    controlPort: num('controlPort', DEFAULT_SETTINGS.controlPort),
    allowLan: bool('allowLan', DEFAULT_SETTINGS.allowLan),
    logLevel: (LOG_LEVELS as readonly string[]).includes(level) ? (level as LogLevel) : DEFAULT_SETTINGS.logLevel,
    autoStart: bool('autoStart', DEFAULT_SETTINGS.autoStart),
    activeProfileId: activeId && activeId.length > 0 ? activeId : null,
    bitbrowserPort: num('bitbrowserPort', DEFAULT_SETTINGS.bitbrowserPort),
  }
}

export function hasSettingKey(key: string): boolean {
  const row = openDatabase().prepare('SELECT 1 AS ok FROM settings WHERE key = ?').get(key)
  return row !== undefined
}

export function writeSettings(settings: AppSettings): void {
  const conn = openDatabase()
  const entries: [string, string][] = [
    ['listenAddress', settings.listenAddress],
    ['listenPort', String(settings.listenPort)],
    ['controlPort', String(settings.controlPort)],
    ['allowLan', String(settings.allowLan)],
    ['logLevel', settings.logLevel],
    ['autoStart', String(settings.autoStart)],
    ['activeProfileId', settings.activeProfileId ?? ''],
    ['bitbrowserPort', String(settings.bitbrowserPort)],
  ]
  const stmt = conn.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  )
  const tx = conn.transaction((rows: [string, string][]) => {
    for (const [k, v] of rows) stmt.run(k, v)
  })
  tx(entries)
}
