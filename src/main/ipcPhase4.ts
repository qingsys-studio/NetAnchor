/**
 * Phase 4 IPC 路由：BitBrowser 集成、风控硬互锁、配置备份、运营指标。
 *
 * 风控硬互锁是本期最关键的约束，全部在主进程强制实施：
 * 前端禁用按钮只是体验优化，真正的拦截必须发生在这里。
 */
import { BrowserWindow, dialog, ipcMain } from 'electron'
import { basename } from 'node:path'
import type {
  IpcResult,
  BackupImportPayload,
  BackupRestoreResult,
  BitbrowserImportResult,
  OpsMetrics,
  SlotImportItem,
  SlotReconcileReport,
} from '@shared/ipc'
import { IPC_CHANNELS } from '@shared/ipc'
import type {
  AccountSlot,
  AccountSlotView,
  BackupFileInfo,
  BackupImportResult,
  BitBrowserProfile,
  BitBrowserStatus,
  LaunchResult,
  ProxySyncResult,
} from '@shared/domain'
import { SLOT_PLATFORMS, type SlotPlatform } from '@shared/domain'
import type { FieldError } from '@shared/validate'
import {
  backupDir,
  countRestorableRows,
  deleteBackup,
  exportSnapshot,
  importSnapshot,
  listBackups,
  readBackup,
  readSnapshotFile,
  restoreSnapshot,
  scheduleAutoBackup,
} from './backupService'
import { healthIsStale, refreshSlotHealth, scheduleEnabledHealthRefresh, waitLocalPort } from './healthRefresh'
import { bitbrowser, type BitBrowserOptions } from './integrations/bitbrowser'
import { logger } from './logger'
import { prepareRuntimeConfig, reconcileAfterSlotChange } from './slotReconcile'
import { settingsService } from './settingsService'
import { sidecar } from './sidecar'
import { slotService } from './slotService'
import { boundBitbrowserIds, getSlot, listSlots, usedLocalPorts } from './storeSlot'
import { getTransit, listTransit } from './storeTransit'
import { getResidential, listResidential } from './storeResidential'
import { latestCheckForSlot } from './storeCompliance'

function ok<T>(data: T): IpcResult<T> {
  return { ok: true, data }
}

function err<T>(code: string, message: string, details: FieldError[] = []): IpcResult<T> {
  return { ok: false, error: { code, message, details } }
}

async function guard<T>(scope: string, fn: () => Promise<IpcResult<T>> | IpcResult<T>): Promise<IpcResult<T>> {
  try {
    return await fn()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error(scope, `未捕获异常: ${message}`)
    return err<T>('internal_error', message)
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** 平台标签类型守卫：非法值统一降级为 other，避免脏数据写入 */
function isSlotPlatform(value: unknown): value is SlotPlatform {
  return typeof value === 'string' && (SLOT_PLATFORMS as readonly string[]).includes(value)
}

/** BitBrowser 连接参数取自设置，允许测试覆盖端口 */
function bbOptions(overridePort?: unknown): BitBrowserOptions {
  const settings = settingsService.get()
  const port = typeof overridePort === 'number' && Number.isInteger(overridePort) && overridePort > 0
    ? overridePort
    : settings.bitbrowserPort
  return { port }
}

/**
 * 体检状态门禁（可独立测试）。
 * 与 sidecar 运行态解耦，便于在不启动真实内核的情况下验证拦截逻辑。
 */
export function checkHealthGate(
  slotId: string,
  forceWarn: boolean,
):
  | { blocked: false; status: 'PASS' | 'WARN' }
  | { blocked: true; code: string; message: string; retryableWithForce?: boolean } {
  const slot = getSlot(slotId)
  if (!slot) {
    return { blocked: true, code: 'not_found', message: '账号槽位不存在' }
  }
  if (!slot.bitbrowserId) {
    return { blocked: true, code: 'not_bound', message: '该槽位未绑定比特浏览器环境，请先同步环境' }
  }

  // 以最近一次体检记录为准；无记录时回落到槽位缓存字段
  const latest = latestCheckForSlot(slotId)
  const status = latest?.status ?? (slot.healthStatus || null)

  if (!status) {
    return {
      blocked: true,
      code: 'health_missing',
      message: '该槽位尚未进行环境体检。请先点击「一键体检」确认出口环境合规。',
    }
  }
  if (status === 'BLOCK') {
    const reason = latest?.reasons?.[0] ?? '出口环境不合规'
    return {
      blocked: true,
      code: 'health_block',
      message: `环境体检结果为 BLOCK，禁止启动：${reason}`,
    }
  }
  if (status === 'WARN' && !forceWarn) {
    const reason = latest?.reasons?.[0] ?? '延迟或丢包超过阈值'
    return {
      blocked: true,
      code: 'health_warn',
      message: `环境体检结果为 WARN：${reason}。确认仍要启动请再次点击并选择「仍然启动」。`,
      retryableWithForce: true,
    }
  }

  return { blocked: false, status: status as 'PASS' | 'WARN' }
}

/**
 * 完整的启动门禁：sidecar 运行态 → 体检状态 → WARN 二次确认。
 * 前端禁用按钮只是体验优化，真正的拦截必须发生在这里。
 */
export function checkLaunchGate(
  slotId: string,
  forceWarn: boolean,
): { blocked: false } | { blocked: true; code: string; message: string; retryableWithForce?: boolean } {
  // 1) sidecar 必须在运行：否则本地隔离端口无人监听，比特设了代理也连不通
  if (sidecar.status().phase !== 'running') {
    return {
      blocked: true,
      code: 'sidecar_down',
      message: 'sing-box Sidecar 未运行，无法建立隔离隧道。请先在总览页启动 Sidecar。',
    }
  }

  const health = checkHealthGate(slotId, forceWarn)
  if (health.blocked) return health
  return { blocked: false }
}

export function registerPhase4Handlers(): void {
  /* ---------------- BitBrowser 连接与环境 ---------------- */

  ipcMain.handle(IPC_CHANNELS.bitbrowserTest, (_e, raw: unknown) =>
    guard<BitBrowserStatus>('ipc.bb.test', async () => {
      const rec = asRecord(raw)
      const status = await bitbrowser.testConnection(bbOptions(rec?.port))
      if (status.online) logger.info('bitbrowser', `连接成功：${status.endpoint}（${status.profileCount} 个环境）`)
      else logger.warn('bitbrowser', `连接失败：${status.lastError}`)
      return ok(status)
    }),
  )

  ipcMain.handle(IPC_CHANNELS.bitbrowserProfiles, (_e, raw: unknown) =>
    guard<BitBrowserProfile[]>('ipc.bb.profiles', async () => {
      const rec = asRecord(raw)
      const result = await bitbrowser.fetchProfiles(bbOptions(rec?.port))
      if (!result.ok) return err<BitBrowserProfile[]>('bitbrowser_error', result.error ?? '拉取环境列表失败')
      return ok(result.data ?? [])
    }),
  )

  /** 未绑定的环境（用于同步弹窗勾选） */
  ipcMain.handle(IPC_CHANNELS.bitbrowserUnbound, (_e, raw: unknown) =>
    guard<BitBrowserProfile[]>('ipc.bb.unbound', async () => {
      const rec = asRecord(raw)
      const result = await bitbrowser.fetchProfiles(bbOptions(rec?.port))
      if (!result.ok) return err<BitBrowserProfile[]>('bitbrowser_error', result.error ?? '拉取环境列表失败')
      const bound = boundBitbrowserIds()
      const unbound = (result.data ?? []).filter((p) => !bound.has(p.id))
      return ok(unbound)
    }),
  )

  /** 勾选环境批量建槽位。住宅/中转来自弹窗，端口从 21001 起自动分配 */
  ipcMain.handle(IPC_CHANNELS.bitbrowserImport, (_e, raw: unknown) =>
    guard<BitbrowserImportResult>('ipc.bb.import', async () => {
      const rec = asRecord(raw)
      const items = Array.isArray(rec?.items) ? (rec.items as SlotImportItem[]) : []
      if (items.length === 0) return err('invalid_argument', '未选择任何环境')

      const batchResidential = typeof rec?.residentialId === 'string' ? rec.residentialId : ''
      const transitId = typeof rec?.transitId === 'string' && rec.transitId.length > 0 ? rec.transitId : null
      const useTransit = rec?.useTransit === true
      if (useTransit && (!transitId || !getTransit(transitId))) {
        return err('validation_failed', '开启中转时必须选择有效的中转节点')
      }
      const batchCountry = (typeof rec?.targetCountry === 'string' ? rec.targetCountry : '').toUpperCase().slice(0, 2)

      const taken = usedLocalPorts()
      const created: AccountSlotView[] = []
      const createdSlots: AccountSlot[] = []
      const failed: { name: string; reason: string }[] = []

      for (const item of items) {
        if (typeof item?.bitbrowserId !== 'string' || item.bitbrowserId.length === 0) {
          failed.push({ name: String(item?.name ?? '未知'), reason: '缺少环境 id' })
          continue
        }
        const port = await slotService.allocateLocalPort(taken)
        if (port === null) {
          failed.push({ name: item.name, reason: '没有可用的本地端口' })
          continue
        }
        const platform: SlotPlatform = isSlotPlatform(item.platform) ? item.platform : 'other'
        const residentialId =
          (typeof item.residentialId === 'string' && item.residentialId.length > 0 ? item.residentialId : '') ||
          batchResidential
        if (!residentialId || !getResidential(residentialId)) {
          failed.push({ name: item.name, reason: '请为该环境选择静态住宅节点' })
          continue
        }
        const targetCountry = (
          (typeof item.targetCountry === 'string' && item.targetCountry.length > 0 ? item.targetCountry : '') ||
          batchCountry
        )
          .toUpperCase()
          .slice(0, 2)

        // 不传 id。upsert 把非空且库中不存在的 id 视为更新失败，
        // 预生成 UUID 会让整批创建都报「要更新的账号槽位不存在」。
        const result = slotService.upsert({
          name: (item.name || item.bitbrowserId).slice(0, 60),
          residentialId,
          transitId,
          useTransit,
          targetCountry,
          localPort: port,
          enabled: true,
          bitbrowserId: item.bitbrowserId,
          bitbrowserName: item.name,
          accountHandle: item.accountHandle ?? '',
          notes: '',
          platform,
        })
        if (result.ok) {
          created.push(slotService.view(result.value))
          createdSlots.push(result.value)
        } else {
          failed.push({ name: item.name, reason: result.errors[0]?.message ?? '创建失败' })
        }
      }

      let reconcile: SlotReconcileReport | null = null
      if (createdSlots.length > 0) {
        reconcile = await reconcileAfterSlotChange(createdSlots)
      }

      logger.info('bitbrowser', `批量同步完成：成功 ${created.length}，失败 ${failed.length}`)
      if (created.length > 0) scheduleAutoBackup()
      return ok({ created, failed, reconcile })
    }),
  )

  ipcMain.handle(IPC_CHANNELS.bitbrowserSyncProxy, (_e, raw: unknown) =>
    guard<ProxySyncResult>('ipc.bb.syncProxy', async () => {
      const rec = asRecord(raw)
      if (typeof rec?.slotId !== 'string') return err<ProxySyncResult>('invalid_argument', '缺少槽位 id')
      const slot = getSlot(rec.slotId)
      if (!slot) return err<ProxySyncResult>('not_found', '账号槽位不存在')
      const result = await bitbrowser.syncSlotProxy(slot, bbOptions(rec.port))
      return ok(result)
    }),
  )

  /* ---------------- 风控硬互锁：启动窗口 ---------------- */

  ipcMain.handle(IPC_CHANNELS.bitbrowserLaunch, (_e, raw: unknown) =>
    guard<LaunchResult>('ipc.bb.launch', async () => {
      const rec = asRecord(raw)
      if (typeof rec?.slotId !== 'string') return err<LaunchResult>('invalid_argument', '缺少槽位 id')

      const forceWarn = rec.forceWarn === true
      let slot = getSlot(rec.slotId)
      if (!slot) return err<LaunchResult>('not_found', '账号槽位不存在')

      // 行内启动自己把内核拉起来，不再要求用户先去总览点启动
      if (sidecar.status().phase !== 'running') {
        if (sidecar.status().phase !== 'starting') {
          const prepared = await prepareRuntimeConfig(false)
          if (!prepared.ok) {
            const first = prepared.errors[0]
            return err<LaunchResult>(first?.code ?? 'validation_failed', first?.message ?? '配置未通过校验', prepared.errors)
          }
          sidecar.resetCrashCount()
          const startedAt = Date.now()
          const status = sidecar.start(prepared.configPath)
          if (status.phase === 'crashed' || status.phase === 'unavailable') {
            return err<LaunchResult>('sidecar_down', status.lastError ?? '内核启动失败')
          }
          scheduleEnabledHealthRefresh(startedAt)
          const running = await sidecar.waitForRunning(startedAt, 12000)
          if (!running) {
            return err<LaunchResult>('sidecar_down', sidecar.status().lastError ?? '内核未能进入运行状态')
          }
        } else {
          const running = await sidecar.waitForRunning(Date.now() - 15000, 12000)
          if (!running) {
            return err<LaunchResult>('sidecar_down', sidecar.status().lastError ?? '内核未能进入运行状态')
          }
        }
        const portUp = await waitLocalPort(slot.localPort, 8000)
        if (!portUp) {
          return err<LaunchResult>('sidecar_down', `槽位端口 ${slot.localPort} 未开始监听`)
        }
      }

      if (healthIsStale(slot)) {
        await refreshSlotHealth(slot.id)
        slot = getSlot(rec.slotId)
        if (!slot) return err<LaunchResult>('not_found', '账号槽位不存在')
      }

      const gate = checkLaunchGate(rec.slotId, forceWarn)
      if (gate.blocked) {
        // 硬拦截必须留痕：事后可追溯是哪个槽位因何被拒
        logger.warn('bitbrowser', `启动被拦截（${gate.code}）: ${gate.message}`)
        return err<LaunchResult>(gate.code, gate.message)
      }

      // 放行前同步代理，确保比特环境指向正确的隔离端口
      const synced = await bitbrowser.syncSlotProxy(slot, bbOptions(rec.port))
      if (!synced.synced) {
        return err<LaunchResult>('proxy_sync_failed', `代理同步失败：${synced.detail}`)
      }

      const launched = await bitbrowser.launchProfile(slot, bbOptions(rec.port))
      if (!launched.ok || !launched.data) {
        return err<LaunchResult>('launch_failed', launched.error ?? '启动窗口失败')
      }

      logger.info(
        'bitbrowser',
        `已启动窗口「${slot.name}」（端口 ${slot.localPort}${forceWarn ? '，WARN 强制放行' : ''}）`,
      )
      return ok({ ...launched.data, forced: forceWarn && (slot.healthStatus === 'WARN') })
    }),
  )

  ipcMain.handle(IPC_CHANNELS.bitbrowserClose, (_e, raw: unknown) =>
    guard<{ closed: boolean; detail: string }>('ipc.bb.close', async () => {
      const rec = asRecord(raw)
      if (typeof rec?.slotId !== 'string') return err('invalid_argument', '缺少槽位 id')
      const slot = getSlot(rec.slotId)
      if (!slot) return err('not_found', '账号槽位不存在')
      const result = await bitbrowser.closeProfile(slot, bbOptions(rec.port))
      if (!result.ok || !result.data) return err('close_failed', result.error ?? '关闭窗口失败')
      return ok(result.data)
    }),
  )

  /* ---------------- 配置备份 ---------------- */

  ipcMain.handle(IPC_CHANNELS.backupList, () =>
    guard<BackupFileInfo[]>('ipc.backup.list', () => ok(listBackups())),
  )

  ipcMain.handle(IPC_CHANNELS.backupExport, () =>
    guard<BackupFileInfo>('ipc.backup.export', () => {
      const info = exportSnapshot()
      return ok(info)
    }),
  )

  ipcMain.handle(IPC_CHANNELS.backupImport, (_e, raw: unknown) =>
    guard<BackupImportResult>('ipc.backup.import', () => {
      const rec = asRecord(raw) as BackupImportPayload | null
      if (!rec || typeof rec.fileName !== 'string') return err('invalid_argument', '缺少备份文件名')
      const result = importSnapshot(rec.fileName)
      if (!result.ok || !result.result) return err('import_failed', result.error ?? '导入失败')
      scheduleAutoBackup()
      return ok(result.result)
    }),
  )

  ipcMain.handle(IPC_CHANNELS.backupRestore, () =>
    guard<BackupRestoreResult>('ipc.backup.restore', async () => {
      const win = BrowserWindow.getFocusedWindow() ?? undefined
      const dialogOptions = {
        title: '选择 NetAnchor 备份',
        defaultPath: backupDir(),
        filters: [{ name: 'JSON 备份', extensions: ['json'] }],
        properties: ['openFile'] as Array<'openFile'>,
      }
      const picked = win ? dialog.showOpenDialogSync(win, dialogOptions) : dialog.showOpenDialogSync(dialogOptions)
      const fullPath = picked?.[0]
      const empty: BackupRestoreResult = {
        cancelled: true,
        fileName: '',
        residential: 0,
        transit: 0,
        slots: 0,
        settingsRestored: false,
        reconcile: null,
      }
      if (!fullPath) return ok(empty)

      const loaded = readSnapshotFile(fullPath)
      if (!loaded.ok) return err<BackupRestoreResult>('import_failed', loaded.error)

      const existing = countRestorableRows()
      if (existing.residential + existing.transit + existing.slots > 0 || existing.settingsChanged) {
        const confirmOptions = {
          type: 'warning' as const,
          buttons: ['覆盖还原', '取消'],
          defaultId: 1,
          cancelId: 1,
          title: '覆盖现有配置',
          message: '还原会覆盖当前数据库里的设置、住宅节点、中转节点和账号槽位。',
          detail: `当前有住宅 ${existing.residential}、中转 ${existing.transit}、槽位 ${existing.slots}。档案不会删除。`,
        }
        const choice = win ? dialog.showMessageBoxSync(win, confirmOptions) : dialog.showMessageBoxSync(confirmOptions)
        if (choice !== 0) return ok(empty)
      }

      const restored = restoreSnapshot(loaded.snapshot)
      if (!restored.ok) return err<BackupRestoreResult>('import_failed', restored.error)
      scheduleAutoBackup()

      // 有启用槽位才重写配置。空快照写不进 active_config，数据库还原仍然有效。
      const enabled = listSlots().filter((slot) => slot.enabled)
      const reconcile = enabled.length > 0 ? await reconcileAfterSlotChange([]) : null
      logger.info('backup', `已从文件还原 ${basename(fullPath)}`)
      return ok({
        cancelled: false,
        fileName: basename(fullPath),
        residential: restored.residential,
        transit: restored.transit,
        slots: restored.slots,
        settingsRestored: restored.settingsRestored,
        reconcile,
      })
    }),
  )

  ipcMain.handle(IPC_CHANNELS.backupDelete, (_e, raw: unknown) =>
    guard<{ deleted: boolean }>('ipc.backup.delete', () => {
      const rec = asRecord(raw)
      if (typeof rec?.fileName !== 'string') return err('invalid_argument', '缺少备份文件名')
      return ok({ deleted: deleteBackup(rec.fileName) })
    }),
  )

  ipcMain.handle(IPC_CHANNELS.backupPreview, (_e, raw: unknown) =>
    guard<{ residential: number; transit: number; slots: number; createdAt: number }>('ipc.backup.preview', () => {
      const rec = asRecord(raw)
      if (typeof rec?.fileName !== 'string') return err('invalid_argument', '缺少备份文件名')
      const result = readBackup(rec.fileName)
      if (!result.ok || !result.snapshot) return err('read_failed', result.error ?? '读取失败')
      return ok({
        residential: result.snapshot.residential.length,
        transit: result.snapshot.transit.length,
        slots: result.snapshot.slots.length,
        createdAt: result.snapshot.createdAt,
      })
    }),
  )

  /* ---------------- 运营总览指标 ---------------- */

  ipcMain.handle(IPC_CHANNELS.opsMetrics, () =>
    guard<OpsMetrics>('ipc.ops.metrics', async () => {
      const slots = listSlots()
      const enabled = slots.filter((s) => s.enabled)
      const conn = bitbrowser.endpoint(bbOptions())
      const bbStatus = await bitbrowser.testConnection(bbOptions())

      return ok<OpsMetrics>({
        activePorts: enabled.length,
        passSlots: slots.filter((s) => s.healthStatus === 'PASS').length,
        warnSlots: slots.filter((s) => s.healthStatus === 'WARN').length,
        blockSlots: slots.filter((s) => s.healthStatus === 'BLOCK').length,
        uncheckedSlots: slots.filter((s) => !s.healthStatus).length,
        transitSlots: slots.filter((s) => s.useTransit).length,
        totalSlots: slots.length,
        bitbrowserOnline: bbStatus.online,
        bitbrowserEndpoint: conn,
        bitbrowserError: bbStatus.lastError,
        residentialCount: listResidential().length,
        transitCount: listTransit().length,
      })
    }),
  )

  logger.info('app', 'Phase 4 IPC 通道已注册')
}

export function unregisterPhase4Handlers(): void {
  const channels = [
    IPC_CHANNELS.bitbrowserTest,
    IPC_CHANNELS.bitbrowserProfiles,
    IPC_CHANNELS.bitbrowserUnbound,
    IPC_CHANNELS.bitbrowserSyncProxy,
    IPC_CHANNELS.bitbrowserLaunch,
    IPC_CHANNELS.bitbrowserClose,
    IPC_CHANNELS.bitbrowserImport,
    IPC_CHANNELS.backupList,
    IPC_CHANNELS.backupExport,
    IPC_CHANNELS.backupImport,
    IPC_CHANNELS.backupRestore,
    IPC_CHANNELS.backupDelete,
    IPC_CHANNELS.backupPreview,
    IPC_CHANNELS.opsMetrics,
  ]
  for (const channel of channels) ipcMain.removeHandler(channel)
}
