/**
 * 配置快照备份与恢复。
 *
 * 产物固定落在 runtime/backups/，文件名带时间戳，便于灾备回溯。
 * 快照包含住宅节点、中转节点与账号槽位映射关系（含凭据，因此属于敏感文件）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AccountSlot,
  AppSettings,
  BackupFileInfo,
  BackupImportResult,
  BackupSnapshot,
  ResidentialNode,
  ResidentialSource,
  SlotPlatform,
  TransitNode,
  TransitProtocol,
} from '@shared/domain'
import {
  BACKUP_SCHEMA_VERSION,
  DEFAULT_SETTINGS,
  LOG_LEVELS,
  RESIDENTIAL_SOURCES,
  SLOT_PLATFORMS,
  TRANSIT_PROTOCOLS,
} from '@shared/domain'
import { validateListenAddress } from '@shared/validate'
import { logger } from './logger'
import { appVersion, getRuntimePaths } from './paths'
import { getProfile, openDatabase, readSettings, writeSettings } from './store'
import { insertResidentialBatch, listResidential, saveResidential } from './storeResidential'
import { listTransit, saveTransit } from './storeTransit'
import { findSlotByBitbrowserId, findSlotByLocalPort, listSlots, saveSlot } from './storeSlot'

export function backupDir(): string {
  const dir = join(getRuntimePaths().root, 'backups')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}

function timestampName(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `netanchor-backup-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.json`
}

/** 组装当前状态快照。含设置，迁到另一台机器后监听端口和比特端口也能一起回来。 */
export function buildSnapshot(): BackupSnapshot {
  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    createdAt: Date.now(),
    appVersion: appVersion(),
    settings: readSettings(),
    residential: listResidential(),
    transit: listTransit(),
    slots: listSlots(),
  }
}

const AUTO_BACKUP_KEEP = 5
let autoBackupTimer: NodeJS.Timeout | null = null

function autoStamp(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function writeAutoBackup(): void {
  const dir = backupDir()
  const fileName = `auto-${autoStamp(new Date())}.json`
  const fullPath = join(dir, fileName)
  const snapshot = buildSnapshot()
  writeFileSync(fullPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')

  const autos = readdirSync(dir)
    .filter((name) => name.startsWith('auto-') && name.endsWith('.json'))
    .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
  for (const old of autos.slice(AUTO_BACKUP_KEEP)) {
    rmSync(join(dir, old.name))
  }
  logger.info('backup', `自动备份 ${fileName}（保留最近 ${AUTO_BACKUP_KEEP} 份）`)
}

/** 增删改成功后异步落一份 schema 2 快照。只清理 auto-*，不动手动导出的文件。 */
export function scheduleAutoBackup(): void {
  if (autoBackupTimer) clearTimeout(autoBackupTimer)
  autoBackupTimer = setTimeout(() => {
    autoBackupTimer = null
    try {
      writeAutoBackup()
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error('backup', `自动备份失败: ${message}`)
    }
  }, 400)
  if (typeof autoBackupTimer.unref === 'function') autoBackupTimer.unref()
}

/** 一键导出，返回落盘信息 */
export function exportSnapshot(): BackupFileInfo {
  const snapshot = buildSnapshot()
  const fileName = timestampName()
  const fullPath = join(backupDir(), fileName)
  const text = `${JSON.stringify(snapshot, null, 2)}\n`
  writeFileSync(fullPath, text, 'utf8')
  const stat = statSync(fullPath)
  logger.info(
    'backup',
    `已导出快照 ${fileName}（设置 1 / 住宅 ${snapshot.residential.length} / 中转 ${snapshot.transit.length} / 槽位 ${snapshot.slots.length}）`,
  )
  return { fileName, fullPath, sizeBytes: stat.size, createdAt: snapshot.createdAt }
}

/** 列出全部备份文件，按时间倒序 */
export function listBackups(): BackupFileInfo[] {
  const dir = backupDir()
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
  const infos: BackupFileInfo[] = []
  for (const fileName of files) {
    const fullPath = join(dir, fileName)
    try {
      const stat = statSync(fullPath)
      infos.push({ fileName, fullPath, sizeBytes: stat.size, createdAt: stat.mtimeMs })
    } catch {
      // 单个文件读取失败不影响其它
    }
  }
  return infos.sort((a, b) => b.createdAt - a.createdAt)
}

/** 校验快照结构，防止导入任意 JSON 破坏数据 */
function validateSnapshot(raw: unknown): { ok: true; snapshot: BackupSnapshot } | { ok: false; reason: string } {
  if (typeof raw !== 'object' || raw === null) return { ok: false, reason: '文件内容不是对象' }
  const rec = raw as Record<string, unknown>

  if (typeof rec.schemaVersion !== 'number') return { ok: false, reason: '缺少 schemaVersion' }
  if (rec.schemaVersion > BACKUP_SCHEMA_VERSION) {
    return { ok: false, reason: `快照版本 ${rec.schemaVersion} 高于当前支持的 ${BACKUP_SCHEMA_VERSION}` }
  }
  if (!Array.isArray(rec.residential)) return { ok: false, reason: 'residential 字段必须是数组' }
  if (!Array.isArray(rec.transit)) return { ok: false, reason: 'transit 字段必须是数组' }
  if (!Array.isArray(rec.slots)) return { ok: false, reason: 'slots 字段必须是数组' }

  return { ok: true, snapshot: raw as BackupSnapshot }
}

/**
 * 从文件导入。
 * 冲突策略：已存在的住宅（host+port+username）跳过；中转按 label 跳过；
 * 槽位按 localPort / bitbrowserId 跳过，避免破坏正在运行的隔离端口映射。
 */
export function importSnapshot(fileName: string): { ok: boolean; result: BackupImportResult | null; error: string | null } {
  const dir = backupDir()
  const safeName = fileName.replace(/[\\/]/g, '')
  const fullPath = join(dir, safeName)

  // 越界防护：只允许读取 backups 目录内的文件
  if (!fullPath.startsWith(dir)) {
    return { ok: false, result: null, error: '非法的文件名' }
  }
  if (!existsSync(fullPath)) {
    return { ok: false, result: null, error: `备份文件不存在: ${safeName}` }
  }

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(fullPath, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, result: null, error: `JSON 解析失败: ${message}` }
  }

  const validated = validateSnapshot(raw)
  if (!validated.ok) return { ok: false, result: null, error: validated.reason }

  const snapshot = validated.snapshot
  let skipped = 0

  // 住宅：批量插入，靠唯一索引天然去重
  const residentialItems = snapshot.residential
    .filter((n): n is ResidentialNode => typeof n === 'object' && n !== null && typeof n.host === 'string')
    .map((n) => ({
      label: n.label,
      host: n.host,
      port: n.port,
      username: n.username ?? '',
      password: n.password ?? '',
      source: n.source ?? 'manual',
    }))
  const resiResult = insertResidentialBatch(residentialItems)
  skipped += resiResult.skipped

  // 中转：按 id 覆盖写入（label 唯一索引冲突时跳过）
  let transitCount = 0
  for (const node of snapshot.transit) {
    if (typeof node?.id !== 'string' || typeof node.host !== 'string') {
      skipped += 1
      continue
    }
    try {
      saveTransit({
        ...node,
        createdAt: node.createdAt ?? Date.now(),
        updatedAt: Date.now(),
      })
      transitCount += 1
    } catch {
      skipped += 1
    }
  }

  // 槽位：端口与环境 id 冲突则跳过，避免覆盖正在使用的隔离映射
  let slotCount = 0
  for (const slot of snapshot.slots) {
    if (typeof slot?.id !== 'string' || !Number.isInteger(slot.localPort)) {
      skipped += 1
      continue
    }
    if (findSlotByLocalPort(slot.localPort) || (slot.bitbrowserId && findSlotByBitbrowserId(slot.bitbrowserId))) {
      skipped += 1
      continue
    }
    const platform = (SLOT_PLATFORMS as readonly string[]).includes(slot.platform) ? slot.platform : 'other'
    try {
      saveSlot({
        ...slot,
        platform,
        createdAt: slot.createdAt ?? Date.now(),
        updatedAt: Date.now(),
      })
      slotCount += 1
    } catch {
      skipped += 1
    }
  }

  const result: BackupImportResult = {
    residential: resiResult.inserted,
    transit: transitCount,
    slots: slotCount,
    skipped,
  }
  logger.info('backup', `已导入 ${safeName}：${JSON.stringify(result)}`)
  return { ok: true, result, error: null }
}

/** 读取指定备份内容（供 UI 预览） */
export function readBackup(fileName: string): { ok: boolean; snapshot: BackupSnapshot | null; error: string | null } {
  const dir = backupDir()
  const safeName = fileName.replace(/[\\/]/g, '')
  const fullPath = join(dir, safeName)
  if (!fullPath.startsWith(dir) || !existsSync(fullPath)) {
    return { ok: false, snapshot: null, error: '备份文件不存在' }
  }
  try {
    const validated = validateSnapshot(JSON.parse(readFileSync(fullPath, 'utf8')))
    if (!validated.ok) return { ok: false, snapshot: null, error: validated.reason }
    return { ok: true, snapshot: validated.snapshot, error: null }
  } catch (error) {
    return { ok: false, snapshot: null, error: error instanceof Error ? error.message : String(error) }
  }
}

const MAX_BACKUP_BYTES = 32 * 1024 * 1024

export function countRestorableRows(): { residential: number; transit: number; slots: number; settingsChanged: boolean } {
  const current = readSettings()
  const settingsChanged = (Object.keys(DEFAULT_SETTINGS) as (keyof AppSettings)[]).some(
    (key) => current[key] !== DEFAULT_SETTINGS[key],
  )
  return {
    residential: listResidential().length,
    transit: listTransit().length,
    slots: listSlots().length,
    settingsChanged,
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function asBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (value === 1 || value === 'true') return true
  if (value === 0 || value === 'false') return false
  return fallback
}

function asPort(value: unknown): number | null {
  const port = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return port
}

/** 读用户选定的 JSON。路径来自系统文件框，不要求落在 runtime 内，方便从别的机器拷来。 */
export function readSnapshotFile(fullPath: string): { ok: true; snapshot: BackupSnapshot } | { ok: false; error: string } {
  if (!fullPath.toLowerCase().endsWith('.json')) return { ok: false, error: '请选择 .json 备份文件' }
  if (!existsSync(fullPath)) return { ok: false, error: '备份文件不存在' }
  let size = 0
  try {
    size = statSync(fullPath).size
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  if (size > MAX_BACKUP_BYTES) return { ok: false, error: '备份文件超过 32MB，已拒绝读取' }
  try {
    const validated = validateSnapshot(JSON.parse(readFileSync(fullPath, 'utf8')))
    if (!validated.ok) return { ok: false, error: validated.reason }
    return { ok: true, snapshot: validated.snapshot }
  } catch (error) {
    return { ok: false, error: `JSON 解析失败: ${error instanceof Error ? error.message : String(error)}` }
  }
}

function parseSettings(raw: unknown): { ok: true; settings: AppSettings } | { ok: false; error: string } {
  const rec = asRecord(raw)
  if (!rec) return { ok: false, error: 'settings 必须是对象' }
  const listenAddress = typeof rec.listenAddress === 'string' ? rec.listenAddress.trim() : DEFAULT_SETTINGS.listenAddress
  const addressError = validateListenAddress(listenAddress)
  if (addressError) return { ok: false, error: addressError }
  const listenPort = asPort(rec.listenPort)
  const controlPort = asPort(rec.controlPort)
  const bitbrowserPort = asPort(rec.bitbrowserPort)
  if (listenPort === null || controlPort === null || bitbrowserPort === null) {
    return { ok: false, error: '设置中的端口必须是 1-65535 的整数' }
  }
  if (listenPort === controlPort) return { ok: false, error: '快照里的代理端口和控制端口相同' }
  if (bitbrowserPort === listenPort || bitbrowserPort === controlPort) {
    return { ok: false, error: '快照里的 BitBrowser 端口与代理/控制端口冲突' }
  }
  const allowLan = asBool(rec.allowLan, false)
  if (listenAddress === '0.0.0.0' && !allowLan) {
    return { ok: false, error: '快照监听 0.0.0.0 但未允许局域网接入' }
  }
  const level = typeof rec.logLevel === 'string' ? rec.logLevel : DEFAULT_SETTINGS.logLevel
  if (!(LOG_LEVELS as readonly string[]).includes(level)) return { ok: false, error: `不支持的日志级别: ${level}` }
  let activeProfileId = typeof rec.activeProfileId === 'string' && rec.activeProfileId.length > 0 ? rec.activeProfileId : null
  // 档案不在这份快照里。指向本机没有的档案会让下次启动去激活一个空 id。
  if (activeProfileId && !getProfile(activeProfileId)) activeProfileId = null
  return {
    ok: true,
    settings: {
      listenAddress,
      listenPort,
      controlPort,
      allowLan,
      logLevel: level as AppSettings['logLevel'],
      autoStart: asBool(rec.autoStart, false),
      activeProfileId,
      bitbrowserPort,
    },
  }
}

function parseResidential(raw: unknown[]): { ok: true; rows: ResidentialNode[] } | { ok: false; error: string } {
  const rows: ResidentialNode[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const rec = asRecord(item)
    if (!rec || typeof rec.id !== 'string' || rec.id.length === 0 || typeof rec.host !== 'string' || typeof rec.label !== 'string') {
      return { ok: false, error: '住宅节点缺少 id、名称或地址' }
    }
    const port = asPort(rec.port)
    if (port === null) return { ok: false, error: `住宅节点「${rec.label}」端口非法` }
    const source = typeof rec.source === 'string' && (RESIDENTIAL_SOURCES as readonly string[]).includes(rec.source)
      ? (rec.source as ResidentialSource)
      : 'manual'
    const key = `${rec.host.toLowerCase()}:${port}:${String(rec.username ?? '').toLowerCase()}`
    if (seen.has(rec.id) || seen.has(key)) return { ok: false, error: `住宅节点「${rec.label}」与快照内其它节点重复` }
    seen.add(rec.id)
    seen.add(key)
    rows.push({
      id: rec.id,
      label: rec.label,
      host: rec.host,
      port,
      username: typeof rec.username === 'string' ? rec.username : '',
      password: typeof rec.password === 'string' ? rec.password : '',
      source,
      enabled: asBool(rec.enabled, true),
      createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : Date.now(),
      updatedAt: Date.now(),
    })
  }
  return { ok: true, rows }
}

function parseTransit(raw: unknown[]): { ok: true; rows: TransitNode[] } | { ok: false; error: string } {
  const rows: TransitNode[] = []
  const seenId = new Set<string>()
  const seenLabel = new Set<string>()
  for (const item of raw) {
    const rec = asRecord(item)
    if (!rec || typeof rec.id !== 'string' || rec.id.length === 0 || typeof rec.label !== 'string' || typeof rec.host !== 'string') {
      return { ok: false, error: '中转节点缺少 id、名称或地址' }
    }
    const port = asPort(rec.port)
    if (port === null) return { ok: false, error: `中转节点「${rec.label}」端口非法` }
    if (typeof rec.protocol !== 'string' || !(TRANSIT_PROTOCOLS as readonly string[]).includes(rec.protocol)) {
      return { ok: false, error: `中转节点「${rec.label}」协议不受支持` }
    }
    if (seenId.has(rec.id) || seenLabel.has(rec.label)) return { ok: false, error: `中转节点「${rec.label}」与快照内其它节点重复` }
    seenId.add(rec.id)
    seenLabel.add(rec.label)
    rows.push({
      id: rec.id,
      label: rec.label,
      protocol: rec.protocol as TransitProtocol,
      host: rec.host,
      port,
      username: typeof rec.username === 'string' ? rec.username : '',
      password: typeof rec.password === 'string' ? rec.password : '',
      method: typeof rec.method === 'string' ? rec.method : '',
      uuid: typeof rec.uuid === 'string' ? rec.uuid : '',
      sni: typeof rec.sni === 'string' ? rec.sni : '',
      tls: asBool(rec.tls, false),
      enabled: asBool(rec.enabled, true),
      createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : Date.now(),
      updatedAt: Date.now(),
    })
  }
  return { ok: true, rows }
}

function parseSlots(
  raw: unknown[],
  residentialIds: Set<string>,
  transitIds: Set<string>,
): { ok: true; rows: AccountSlot[] } | { ok: false; error: string } {
  const rows: AccountSlot[] = []
  const seenId = new Set<string>()
  const seenName = new Set<string>()
  const seenPort = new Set<number>()
  const seenBit = new Set<string>()
  for (const item of raw) {
    const rec = asRecord(item)
    if (!rec || typeof rec.id !== 'string' || rec.id.length === 0 || typeof rec.name !== 'string') {
      return { ok: false, error: '账号槽位缺少 id 或名称' }
    }
    const localPort = asPort(rec.localPort)
    if (localPort === null) return { ok: false, error: `槽位「${rec.name}」本地端口非法` }
    const residentialId = typeof rec.residentialId === 'string' && rec.residentialId.length > 0 ? rec.residentialId : null
    const transitId = typeof rec.transitId === 'string' && rec.transitId.length > 0 ? rec.transitId : null
    if (residentialId && !residentialIds.has(residentialId)) {
      return { ok: false, error: `槽位「${rec.name}」引用了快照中不存在的住宅节点` }
    }
    if (transitId && !transitIds.has(transitId)) {
      return { ok: false, error: `槽位「${rec.name}」引用了快照中不存在的中转节点` }
    }
    const bitbrowserId = typeof rec.bitbrowserId === 'string' && rec.bitbrowserId.trim().length > 0 ? rec.bitbrowserId.trim() : null
    if (seenId.has(rec.id) || seenName.has(rec.name) || seenPort.has(localPort) || (bitbrowserId && seenBit.has(bitbrowserId))) {
      return { ok: false, error: `槽位「${rec.name}」的名称、端口或比特环境与快照内其它槽位重复` }
    }
    seenId.add(rec.id)
    seenName.add(rec.name)
    seenPort.add(localPort)
    if (bitbrowserId) seenBit.add(bitbrowserId)
    const platform = typeof rec.platform === 'string' && (SLOT_PLATFORMS as readonly string[]).includes(rec.platform)
      ? (rec.platform as SlotPlatform)
      : 'other'
    const health = rec.healthStatus
    const healthStatus = health === 'PASS' || health === 'WARN' || health === 'BLOCK' ? health : ''
    rows.push({
      id: rec.id,
      name: rec.name,
      residentialId,
      transitId,
      useTransit: asBool(rec.useTransit, false),
      targetCountry: typeof rec.targetCountry === 'string' ? rec.targetCountry.slice(0, 2).toUpperCase() : '',
      localPort,
      enabled: asBool(rec.enabled, true),
      createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : Date.now(),
      updatedAt: Date.now(),
      bitbrowserId,
      bitbrowserName: typeof rec.bitbrowserName === 'string' && rec.bitbrowserName.length > 0 ? rec.bitbrowserName : null,
      accountHandle: typeof rec.accountHandle === 'string' ? rec.accountHandle : '',
      notes: typeof rec.notes === 'string' ? rec.notes : '',
      healthStatus,
      healthCheckedAt: typeof rec.healthCheckedAt === 'number' ? rec.healthCheckedAt : null,
      platform,
    })
  }
  return { ok: true, rows }
}

/**
 * 用快照覆盖住宅、中转、槽位，以及快照里携带的设置。
 * 先整份校验再进事务：校验失败时现有数据库保持原样。档案表不在快照里，不删除。
 */
export function restoreSnapshot(snapshot: BackupSnapshot):
  | { ok: true; residential: number; transit: number; slots: number; settingsRestored: boolean }
  | { ok: false; error: string } {
  const residential = parseResidential(snapshot.residential)
  if (!residential.ok) return residential
  const transit = parseTransit(snapshot.transit)
  if (!transit.ok) return transit
  const slots = parseSlots(
    snapshot.slots,
    new Set(residential.rows.map((row) => row.id)),
    new Set(transit.rows.map((row) => row.id)),
  )
  if (!slots.ok) return slots

  let settings: AppSettings | null = null
  if (snapshot.settings !== undefined) {
    const parsed = parseSettings(snapshot.settings)
    if (!parsed.ok) return parsed
    settings = parsed.settings
  }

  const conn = openDatabase()
  const tx = conn.transaction(() => {
    // 槽位外键指向节点。先删槽位（体检记录级联删除），再删节点，最后按原 id 写回。
    conn.prepare('DELETE FROM account_slots').run()
    conn.prepare('DELETE FROM transit_nodes').run()
    conn.prepare('DELETE FROM residential_nodes').run()
    for (const row of residential.rows) saveResidential(row)
    for (const row of transit.rows) saveTransit(row)
    for (const row of slots.rows) saveSlot(row)
    if (settings) writeSettings(settings)
  })
  try {
    tx()
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
  logger.info(
    'backup',
    `已还原快照：住宅 ${residential.rows.length} / 中转 ${transit.rows.length} / 槽位 ${slots.rows.length} / 设置 ${settings ? '是' : '保留'}`,
  )
  return {
    ok: true,
    residential: residential.rows.length,
    transit: transit.rows.length,
    slots: slots.rows.length,
    settingsRestored: settings !== null,
  }
}

export function deleteBackup(fileName: string): boolean {
  const dir = backupDir()
  const safeName = fileName.replace(/[\\/]/g, '')
  const fullPath = join(dir, safeName)
  if (!fullPath.startsWith(dir) || !existsSync(fullPath)) return false
  try {
    rmSync(fullPath, { force: true })
    return true
  } catch {
    return false
  }
}
