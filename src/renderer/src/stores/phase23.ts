/**
 * Phase 2 / Phase 3 的渲染进程状态。
 * 与 app.ts 分离：这些数据只在对应页面使用，避免首屏加载无关数据。
 */
import { computed, reactive, readonly } from 'vue'
import type {
  AccountSlotView,
  ComplianceCheck,
  HandshakeResult,
  ResidentialNodeView,
  TransitNodeView,
} from '@shared/domain'
import type { IpcFailure, IpcResult, SlotMatrixRow } from '@shared/ipc'
import { reconcileMessage } from './reconcileMessage'

export interface Phase23State {
  residential: ResidentialNodeView[]
  transit: TransitNodeView[]
  slots: AccountSlotView[]
  matrix: SlotMatrixRow[]
  loading: boolean
  /** 每个槽位最近一次体检的进行中标记，用于按钮转圈 */
  checking: Record<string, boolean>
  /** 中转节点握手测试结果缓存 */
  handshake: Record<string, HandshakeResult>
  lastError: IpcFailure | null
  lastToast: { kind: 'ok' | 'error' | 'warn'; message: string } | null
}

const state = reactive<Phase23State>({
  residential: [],
  transit: [],
  slots: [],
  matrix: [],
  loading: false,
  checking: {},
  handshake: {},
  lastError: null,
  lastToast: null,
})

let toastTimer: number | null = null
function notify(kind: 'ok' | 'error' | 'warn', message: string): void {
  state.lastToast = { kind, message }
  if (toastTimer !== null) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    state.lastToast = null
    toastTimer = null
  }, 4200)
}

async function unwrap<T>(promise: Promise<IpcResult<T>>): Promise<{ data: T | null; error: IpcFailure | null }> {
  try {
    const result = await promise
    if (result.ok) return { data: result.data, error: null }
    return { data: null, error: result.error }
  } catch (err) {
    return {
      data: null,
      error: { code: 'bridge_error', message: err instanceof Error ? err.message : String(err), details: [] },
    }
  }
}

const api = (): Window['netanchor'] => window.netanchor

export function usePhase23() {
  async function refreshResidential(): Promise<void> {
    const { data, error } = await unwrap(api().residential.list())
    if (data) state.residential = data
    else if (error) {
      state.lastError = error
      notify('error', error.message)
    }
  }

  async function refreshTransit(): Promise<void> {
    const { data, error } = await unwrap(api().transit.list())
    if (data) state.transit = data
    else if (error) {
      state.lastError = error
      notify('error', error.message)
    }
  }

  async function refreshSlots(): Promise<void> {
    const { data, error } = await unwrap(api().slots.list())
    if (data) state.slots = data
    else if (error) {
      state.lastError = error
      notify('error', error.message)
    }
  }

  async function refreshMatrix(): Promise<void> {
    const { data, error } = await unwrap(api().compliance.matrix())
    if (data) state.matrix = data
    else if (error) {
      state.lastError = error
      notify('error', error.message)
    }
  }

  /** 一次性刷新全部（进入页面时调用） */
  async function refreshAll(): Promise<void> {
    state.loading = true
    try {
      await Promise.all([refreshResidential(), refreshTransit(), refreshSlots(), refreshMatrix()])
    } finally {
      state.loading = false
    }
  }

  async function importResidential(text: string, sourceHint: string, labelPrefix?: string): Promise<boolean> {
    const { data, error } = await unwrap(api().residential.import({ text, sourceHint: sourceHint as never, labelPrefix }))
    if (data) {
      const errCount = data.errors.length
      notify(
        errCount > 0 ? 'warn' : 'ok',
        `导入完成：新增 ${data.inserted}，跳过重复 ${data.skippedExisting}${errCount > 0 ? `，${errCount} 行格式错误` : ''}`,
      )
      await refreshResidential()
      return data.inserted > 0
    }
    if (error) {
      state.lastError = error
      notify('error', error.message)
    }
    return false
  }

  async function previewImport(text: string, sourceHint: string) {
    return unwrap(api().residential.preview({ text, sourceHint: sourceHint as never }))
  }

  async function saveResidential(draft: Record<string, unknown>): Promise<boolean> {
    const { data, error } = await unwrap(api().residential.upsert(draft as never))
    if (data) {
      notify('ok', `住宅节点「${data.label}」已保存`)
      await refreshResidential()
      return true
    }
    if (error) {
      state.lastError = error
      notify('error', error.details[0]?.message ?? error.message)
    }
    return false
  }

  async function removeResidential(id: string): Promise<void> {
    const { data, error } = await unwrap(api().residential.remove(id))
    if (data?.deleted) {
      notify('ok', '住宅节点已删除')
      await refreshResidential()
    } else if (error) notify('error', error.message)
  }

  async function saveTransit(draft: Record<string, unknown>): Promise<boolean> {
    const { data, error } = await unwrap(api().transit.upsert(draft as never))
    if (data) {
      notify('ok', `中转节点「${data.label}」已保存`)
      await refreshTransit()
      return true
    }
    if (error) {
      state.lastError = error
      notify('error', error.details[0]?.message ?? error.message)
    }
    return false
  }

  async function removeTransit(id: string): Promise<void> {
    const { data, error } = await unwrap(api().transit.remove(id))
    if (data?.deleted) {
      notify('ok', '中转节点已删除')
      await refreshTransit()
    } else if (error) notify('error', error.message)
  }

  async function testTransit(id: string): Promise<void> {
    const { data, error } = await unwrap(api().transit.test(id))
    if (data) {
      state.handshake[id] = data
      notify(data.reachable ? 'ok' : 'error', `${data.detail}${data.tcpMs !== null ? ` · ${data.tcpMs}ms` : ''}`)
    } else if (error) notify('error', error.message)
  }

  async function saveSlot(draft: Record<string, unknown>): Promise<boolean> {
    const { data, error } = await unwrap(api().slots.upsert(draft as never))
    if (data) {
      const toast = reconcileMessage(`账号槽位「${data.slot.name}」已保存`, data.reconcile)
      notify(toast.kind, toast.message)
      await refreshSlots()
      await refreshMatrix()
      return true
    }
    if (error) {
      state.lastError = error
      notify('error', error.details[0]?.message ?? error.message)
    }
    return false
  }

  async function removeSlot(id: string): Promise<boolean> {
    const { data, error } = await unwrap(api().slots.remove(id))
    if (data?.deleted) {
      const toast = reconcileMessage('账号槽位已删除', data.reconcile)
      notify(toast.kind, toast.message)
      await refreshSlots()
      await refreshMatrix()
      return true
    }
    if (error) notify('error', error.message)
    return false
  }

  /** 一键切换直连/中转，成功后自动重载配置 */
  async function toggleTransit(id: string, useTransit: boolean): Promise<void> {
    const { data, error } = await unwrap(api().slots.setTransit(id, useTransit))
    if (data) {
      notify(
        'ok',
        `已切换为${useTransit ? '中转加速' : '直连'}，配置已重载（${data.slotCount} 槽位 / ${data.twoHopCount} 双跳）`,
      )
      await refreshSlots()
      await refreshMatrix()
    } else if (error) {
      state.lastError = error
      notify('error', error.details[0]?.message ?? error.message)
    }
  }

  async function applyConfig(): Promise<void> {
    const { data, error } = await unwrap(api().slots.applyConfig())
    if (data) {
      notify(
        'ok',
        `配置已应用：${data.slotCount} 槽位，${data.twoHopCount} 双跳${data.kernelChecked ? '，内核校验通过' : ''}`,
      )
    } else if (error) {
      state.lastError = error
      notify('error', error.details[0]?.message ?? error.message)
    }
  }

  /** 一键环境体检 */
  async function runCompliance(slotId: string): Promise<ComplianceCheck | null> {
    state.checking[slotId] = true
    try {
      const { data, error } = await unwrap(api().compliance.run(slotId))
      if (data) {
        const tone = data.status === 'PASS' ? 'ok' : data.status === 'WARN' ? 'warn' : 'error'
        notify(tone, `体检结果 ${data.status}：${data.reasons[0] ?? '无异常'}`)
        await refreshMatrix()
        return data
      }
      if (error) {
        state.lastError = error
        notify('error', error.message)
      }
      return null
    } finally {
      state.checking[slotId] = false
    }
  }

  async function probePort(port: number): Promise<{ available: boolean; reason: string | null } | null> {
    const { data, error } = await unwrap(api().slots.probePort(port))
    if (data) return data
    if (error) notify('error', error.message)
    return null
  }

  return {
    state: readonly(state) as Readonly<Phase23State>,
    loading: computed(() => state.loading),
    refreshAll,
    refreshResidential,
    refreshTransit,
    refreshSlots,
    refreshMatrix,
    importResidential,
    previewImport,
    saveResidential,
    removeResidential,
    saveTransit,
    removeTransit,
    testTransit,
    saveSlot,
    removeSlot,
    toggleTransit,
    applyConfig,
    runCompliance,
    probePort,
    notify,
  }
}
