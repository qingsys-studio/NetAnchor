/**
 * 配置快照备份与恢复。
 *
 * 产物固定落在 runtime/backups/，文件名带时间戳，便于灾备回溯。
 * 快照包含住宅节点、中转节点与账号槽位映射关系（含凭据，因此属于敏感文件）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type {
  BackupFileInfo,
  BackupImportResult,
  BackupSnapshot,
  ResidentialNode,
} from '@shared/domain'
import { BACKUP_SCHEMA_VERSION, SLOT_PLATFORMS } from '@shared/domain'
import { logger } from './logger'
import { appVersion, getRuntimePaths } from './paths'
import { insertResidentialBatch, listResidential } from './storeResidential'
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

/** 组装当前状态快照 */
export function buildSnapshot(): BackupSnapshot {
  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    createdAt: Date.now(),
    appVersion: appVersion(),
    residential: listResidential(),
    transit: listTransit(),
    slots: listSlots(),
  }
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
    `已导出快照 ${fileName}（住宅 ${snapshot.residential.length} / 中转 ${snapshot.transit.length} / 槽位 ${snapshot.slots.length}）`,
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
