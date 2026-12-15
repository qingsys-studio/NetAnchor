/**
 * Phase 2 / Phase 3 的 IPC 路由。
 * 与 Phase 1 的 ipc.ts 分离，避免单文件持续膨胀。
 */
import { ipcMain } from 'electron'
import type {
  IpcResult,
  ResidentialDraftInput,
  ResidentialImportInput,
  ResidentialImportResult,
  SlotConfigApplyResult,
  SlotDeleteResult,
  SlotDraftInput,
  SlotMatrixRow,
  SlotWriteResult,
  TransitDraftInput,
} from '@shared/ipc'
import { IPC_CHANNELS } from '@shared/ipc'
import type {
  AccountSlotView,
  ComplianceCheck,
  HandshakeResult,
  ResidentialNodeView,
  ResidentialSource,
  TransitNodeView,
} from '@shared/domain'
import { RESIDENTIAL_SOURCES } from '@shared/domain'
import type { FieldError } from '@shared/validate'
import { runComplianceCheck, type ComplianceResult } from './complianceService'
import { logger } from './logger'
import { residentialService } from './residentialService'
import { transitService } from './transitService'
import { slotService } from './slotService'
import { scheduleAutoBackup } from './backupService'
import { applyActiveSlotConfig, reconcileAfterSlotChange } from './slotReconcile'
import { getResidential } from './storeResidential'
import { getTransit } from './storeTransit'
import { updateSlotHealth } from './storeSlot'
import { latestCheckForSlot, listChecksForSlot } from './storeCompliance'

function ok<T>(data: T): IpcResult<T> {
  return { ok: true, data }
}

function err<T>(code: string, message: string, details: FieldError[] = []): IpcResult<T> {
  return { ok: false, error: { code, message, details } }
}

function failFrom<T>(errors: FieldError[]): IpcResult<T> {
  const first = errors[0]
  return err<T>('validation_failed', first ? first.message : '参数校验未通过', errors)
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

function asSource(value: unknown): ResidentialSource {
  return typeof value === 'string' && (RESIDENTIAL_SOURCES as readonly string[]).includes(value)
    ? (value as ResidentialSource)
    : 'manual'
}

/** 新建时端口留空或为 0，从 21001 起分配；已填写的端口交给 upsert 校验 */
function needsAutoPort(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'number') return value < 1
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return true
    return Number(trimmed) === 0
  }
  return false
}

async function fillNewSlotPort(
  rec: Record<string, unknown>,
): Promise<{ ok: true; value: SlotDraftInput } | { ok: false; result: IpcResult<SlotWriteResult> }> {
  const draft = { ...rec } as unknown as SlotDraftInput
  const isNew = typeof draft.id !== 'string' || draft.id.length === 0
  if (isNew && needsAutoPort(draft.localPort)) {
    const allocated = await slotService.allocateLocalPort()
    if (allocated === null) {
      return { ok: false, result: err<SlotWriteResult>('port_exhausted', '没有可用的本地端口（自 21001 起）') }
    }
    draft.localPort = allocated
  }
  return { ok: true, value: draft }
}

/** 依据当前槽位重建配置并重载 sidecar，返回统一结果 */
async function applySlotConfig(): Promise<IpcResult<SlotConfigApplyResult>> {
  const applied = await applyActiveSlotConfig()
  if (!applied.ok) return failFrom<SlotConfigApplyResult>(applied.errors)
  return ok(applied.data)
}

export function registerPhase23Handlers(): void {
  /* ---------------- 静态住宅节点池 ---------------- */

  ipcMain.handle(IPC_CHANNELS.residentialList, () =>
    guard<ResidentialNodeView[]>('ipc.residential.list', () => ok(residentialService.list())),
  )

  ipcMain.handle(IPC_CHANNELS.residentialUpsert, (_e, raw: unknown) =>
    guard<ResidentialNodeView>('ipc.residential.upsert', () => {
      const rec = asRecord(raw)
      if (!rec) return err<ResidentialNodeView>('invalid_argument', '住宅节点数据格式非法')
      const result = residentialService.upsert(rec as unknown as ResidentialDraftInput)
      if (!result.ok) return failFrom<ResidentialNodeView>(result.errors)
      const view = residentialService.list().find((n) => n.id === result.value.id)
      if (!view) return err<ResidentialNodeView>('not_found', '保存后未能读取节点')
      scheduleAutoBackup()
      return ok(view)
    }),
  )

  ipcMain.handle(IPC_CHANNELS.residentialDelete, (_e, id: unknown) =>
    guard<{ deleted: boolean }>('ipc.residential.delete', () => {
      if (typeof id !== 'string' || id.length === 0) return err<{ deleted: boolean }>('invalid_argument', '缺少节点 id')
      if (slotService.isResidentialReferenced(id)) {
        return err<{ deleted: boolean }>('in_use', '该住宅节点仍被账号槽位引用，请先解除绑定')
      }
      const deleted = residentialService.remove(id)
      if (deleted) scheduleAutoBackup()
      return ok({ deleted })
    }),
  )

  ipcMain.handle(IPC_CHANNELS.residentialPreview, (_e, raw: unknown) =>
    guard<ResidentialImportResult>('ipc.residential.preview', () => {
      const rec = asRecord(raw)
      if (!rec || typeof rec.text !== 'string') return err<ResidentialImportResult>('invalid_argument', '缺少待解析文本')
      const parsed = residentialService.preview(rec.text, asSource(rec.sourceHint))
      return ok({
        totalLines: parsed.totalLines,
        inserted: parsed.entries.length,
        skippedExisting: parsed.duplicates,
        errors: parsed.errors,
      })
    }),
  )

  ipcMain.handle(IPC_CHANNELS.residentialImport, (_e, raw: unknown) =>
    guard<ResidentialImportResult>('ipc.residential.import', () => {
      const rec = asRecord(raw)
      if (!rec || typeof rec.text !== 'string') return err<ResidentialImportResult>('invalid_argument', '缺少待导入文本')
      const input: ResidentialImportInput = {
        text: rec.text,
        sourceHint: asSource(rec.sourceHint),
        labelPrefix: typeof rec.labelPrefix === 'string' ? rec.labelPrefix : undefined,
      }
      const summary = residentialService.importBatch(input.text, {
        sourceHint: input.sourceHint,
        labelPrefix: input.labelPrefix,
      })
      if (summary.inserted > 0) scheduleAutoBackup()
      return ok({
        totalLines: summary.parsed.totalLines,
        inserted: summary.inserted,
        skippedExisting: summary.skippedExisting,
        errors: summary.parsed.errors,
      })
    }),
  )

  /* ---------------- 跨境中转节点 ---------------- */

  ipcMain.handle(IPC_CHANNELS.transitList, () =>
    guard<TransitNodeView[]>('ipc.transit.list', () => ok(transitService.list())),
  )

  ipcMain.handle(IPC_CHANNELS.transitUpsert, (_e, raw: unknown) =>
    guard<TransitNodeView>('ipc.transit.upsert', () => {
      const rec = asRecord(raw)
      if (!rec) return err<TransitNodeView>('invalid_argument', '中转节点数据格式非法')
      const result = transitService.upsert(rec as unknown as TransitDraftInput)
      if (!result.ok) return failFrom<TransitNodeView>(result.errors)
      const view = transitService.list().find((n) => n.id === result.value.id)
      if (!view) return err<TransitNodeView>('not_found', '保存后未能读取节点')
      scheduleAutoBackup()
      return ok(view)
    }),
  )

  ipcMain.handle(IPC_CHANNELS.transitDelete, (_e, id: unknown) =>
    guard<{ deleted: boolean }>('ipc.transit.delete', () => {
      if (typeof id !== 'string' || id.length === 0) return err<{ deleted: boolean }>('invalid_argument', '缺少节点 id')
      const result = transitService.remove(id)
      if (!result.ok) return failFrom<{ deleted: boolean }>(result.errors)
      scheduleAutoBackup()
      return ok(result.value)
    }),
  )

  ipcMain.handle(IPC_CHANNELS.transitTest, (_e, id: unknown) =>
    guard<HandshakeResult>('ipc.transit.test', async () => {
      if (typeof id !== 'string' || id.length === 0) return err<HandshakeResult>('invalid_argument', '缺少节点 id')
      const result = await transitService.testHandshake(id)
      if (!result.ok) return failFrom<HandshakeResult>(result.errors)
      return ok(result.value)
    }),
  )

  /* ---------------- 账号槽位 ---------------- */

  ipcMain.handle(IPC_CHANNELS.slotList, () =>
    guard<AccountSlotView[]>('ipc.slot.list', () => ok(slotService.list())),
  )

  ipcMain.handle(IPC_CHANNELS.slotUpsert, (_e, raw: unknown) =>
    guard<SlotWriteResult>('ipc.slot.upsert', async () => {
      const rec = asRecord(raw)
      if (!rec) return err<SlotWriteResult>('invalid_argument', '槽位数据格式非法')
      const draft = await fillNewSlotPort(rec)
      if (!draft.ok) return draft.result
      const result = slotService.upsert(draft.value)
      if (!result.ok) return failFrom<SlotWriteResult>(result.errors)
      // 先入库再重载：校验失败不会留下半份配置，重载失败也不回滚已保存的槽位
      const reconcile = await reconcileAfterSlotChange([result.value])
      scheduleAutoBackup()
      return ok({ slot: slotService.view(result.value), reconcile })
    }),
  )

  ipcMain.handle(IPC_CHANNELS.slotDelete, (_e, id: unknown) =>
    guard<SlotDeleteResult>('ipc.slot.delete', async () => {
      if (typeof id !== 'string' || id.length === 0) return err<SlotDeleteResult>('invalid_argument', '缺少槽位 id')
      const result = await slotService.remove(id)
      if (!result.ok) return failFrom<SlotDeleteResult>(result.errors)
      const reconcile = await reconcileAfterSlotChange([])
      scheduleAutoBackup()
      return ok({ deleted: true, reconcile })
    }),
  )

  ipcMain.handle(IPC_CHANNELS.slotProbePort, (_e, port: unknown) =>
    guard<{ available: boolean; reason: string | null }>('ipc.slot.probePort', async () => {
      const p = typeof port === 'number' ? port : Number(port)
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        return err<{ available: boolean; reason: string | null }>('invalid_argument', '端口必须是 1-65535 的整数')
      }
      return ok(await slotService.probeLocalPort(p))
    }),
  )

  ipcMain.handle(IPC_CHANNELS.slotApplyConfig, () =>
    guard<SlotConfigApplyResult>('ipc.slot.applyConfig', () => applySlotConfig()),
  )

  // 一键切换直连/中转：切换后立刻重建配置并重载，形成闭环
  ipcMain.handle(IPC_CHANNELS.slotSetTransit, (_e, raw: unknown) =>
    guard<SlotConfigApplyResult>('ipc.slot.setTransit', async () => {
      const rec = asRecord(raw)
      if (!rec || typeof rec.id !== 'string' || typeof rec.useTransit !== 'boolean') {
        return err<SlotConfigApplyResult>('invalid_argument', '参数必须是 { id, useTransit }')
      }
      const toggled = slotService.setTransit(rec.id, rec.useTransit)
      if (!toggled.ok) return failFrom<SlotConfigApplyResult>(toggled.errors)
      scheduleAutoBackup()
      // 切换成功后立即应用配置，用户无需再点一次「应用」
      return applySlotConfig()
    }),
  )

  /* ---------------- 合规体检 ---------------- */

  ipcMain.handle(IPC_CHANNELS.complianceRun, (_e, slotId: unknown) =>
    guard<ComplianceCheck>('ipc.compliance.run', async () => {
      if (typeof slotId !== 'string' || slotId.length === 0) {
        return err<ComplianceCheck>('invalid_argument', '缺少槽位 id')
      }
      const slot = slotService.get(slotId)
      if (!slot) return err<ComplianceCheck>('not_found', '账号槽位不存在')

      const residential = slot.residentialId ? getResidential(slot.residentialId) : null
      const transit = slot.transitId ? getTransit(slot.transitId) : null

      const result: ComplianceResult = await runComplianceCheck({ slot, residential, transit })
      // 回写体检状态到槽位：启动窗口的风控硬互锁读取此字段，
      // 不回写会导致门禁永远认为「未体检」而拒绝放行。
      updateSlotHealth(slot.id, result.check.status, result.check.checkedAt)
      return ok(result.check)
    }),
  )

  ipcMain.handle(IPC_CHANNELS.complianceMatrix, () =>
    guard<SlotMatrixRow[]>('ipc.compliance.matrix', () => {
      const slots = slotService.list()
      // 摘要只含关键字段；未体检过的槽位 latest 为 null
      const byslot = new Map<string, ComplianceCheck>()
      for (const slot of slots) {
        const full = latestCheckForSlot(slot.id)
        if (full) byslot.set(slot.id, full)
      }
      return ok(slots.map((slot) => ({ slot, latest: byslot.get(slot.id) ?? null })))
    }),
  )

  ipcMain.handle(IPC_CHANNELS.complianceHistory, (_e, raw: unknown) =>
    guard<ComplianceCheck[]>('ipc.compliance.history', () => {
      const rec = asRecord(raw)
      if (!rec || typeof rec.slotId !== 'string') return err<ComplianceCheck[]>('invalid_argument', '缺少槽位 id')
      const limit = typeof rec.limit === 'number' && rec.limit > 0 ? Math.min(rec.limit, 100) : 20
      return ok(listChecksForSlot(rec.slotId, limit))
    }),
  )

  logger.info('app', 'Phase 2/3 IPC 通道已注册')
}

export function unregisterPhase23Handlers(): void {
  const phase23Channels = [
    IPC_CHANNELS.residentialList,
    IPC_CHANNELS.residentialUpsert,
    IPC_CHANNELS.residentialDelete,
    IPC_CHANNELS.residentialPreview,
    IPC_CHANNELS.residentialImport,
    IPC_CHANNELS.transitList,
    IPC_CHANNELS.transitUpsert,
    IPC_CHANNELS.transitDelete,
    IPC_CHANNELS.transitTest,
    IPC_CHANNELS.slotList,
    IPC_CHANNELS.slotUpsert,
    IPC_CHANNELS.slotDelete,
    IPC_CHANNELS.slotSetTransit,
    IPC_CHANNELS.slotProbePort,
    IPC_CHANNELS.slotApplyConfig,
    IPC_CHANNELS.complianceRun,
    IPC_CHANNELS.complianceMatrix,
    IPC_CHANNELS.complianceHistory,
  ]
  for (const channel of phase23Channels) ipcMain.removeHandler(channel)
}
