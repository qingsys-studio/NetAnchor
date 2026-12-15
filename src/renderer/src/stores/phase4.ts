/**
 * Phase 4 渲染进程状态：BitBrowser 集成、备份、运营指标。
 */
import { computed, reactive, readonly } from 'vue'
import type {
  BackupFileInfo,
  BitBrowserProfile,
  BitBrowserStatus,
  LaunchResult,
  ProxySyncResult,
} from '@shared/domain'
import type { BitbrowserImportPayload, IpcFailure, IpcResult, OpsMetrics } from '@shared/ipc'
import { reconcileMessage } from './reconcileMessage'

export interface LaunchBlock {
  slotId: string
  code: string
  message: string
  forceable: boolean
}

export interface Phase4State {
  status: BitBrowserStatus | null
  unbound: BitBrowserProfile[]
  backups: BackupFileInfo[]
  metrics: OpsMetrics | null
  /** 启动被硬拦截时的原因，用于悬浮提示与二次确认 */
  launchBlock: LaunchBlock | null
  syncing: Record<string, boolean>
  launching: Record<string, boolean>
  connecting: boolean
  loadingProfiles: boolean
  /** 最近一次拉取环境失败，视为本地 API 离线 */
  apiOffline: boolean
  lastToast: { kind: 'ok' | 'error' | 'warn'; message: string } | null
}

const state = reactive<Phase4State>({
  status: null,
  unbound: [],
  backups: [],
  metrics: null,
  launchBlock: null,
  syncing: {},
  launching: {},
  connecting: false,
  loadingProfiles: false,
  apiOffline: false,
  lastToast: null,
})

let toastTimer: number | null = null
function notify(kind: 'ok' | 'error' | 'warn', message: string): void {
  state.lastToast = { kind, message }
  if (toastTimer !== null) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    state.lastToast = null
    toastTimer = null
  }, 4600)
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

export function usePhase4() {
  async function testConnection(port?: number): Promise<boolean> {
    state.connecting = true
    try {
      const { data, error } = await unwrap(api().bitbrowser.test(port))
      if (data) {
        state.status = data
        if (data.online) notify('ok', `BitBrowser 已连接（${data.profileCount ?? 0} 个环境）`)
        else notify('error', data.lastError ?? '无法连接 BitBrowser')
        return data.online
      }
      if (error) notify('error', error.message)
      return false
    } finally {
      state.connecting = false
    }
  }

  /**
   * 拉取未绑定环境。
   * quiet 用于抽屉和「未绑定」选择器：离线时由界面自己写明原因，不再弹一条泛化错误。
   */
  async function loadUnbound(options?: { quiet?: boolean }): Promise<'online' | 'offline'> {
    state.loadingProfiles = true
    try {
      const { data, error } = await unwrap(api().bitbrowser.unbound())
      if (data) {
        state.unbound = data
        state.apiOffline = false
        if (!options?.quiet && data.length === 0) notify('warn', '没有可同步的环境（可能全部已绑定）')
        return 'online'
      }
      state.unbound = []
      state.apiOffline = true
      if (!options?.quiet && error) notify('error', error.message)
      return 'offline'
    } finally {
      state.loadingProfiles = false
    }
  }

  /** 勾选环境批量建槽位（端口自 21001 自动分配），成功后主进程会重载配置并下发代理 */
  async function importProfiles(payload: BitbrowserImportPayload): Promise<boolean> {
    const { data, error } = await unwrap(api().bitbrowser.importProfiles(payload))
    if (data) {
      const failCount = data.failed.length
      if (data.created.length === 0) {
        notify('error', data.failed[0]?.reason ?? error?.message ?? '没有槽位被创建')
        return false
      }
      const firstFail = data.failed[0]?.reason
      const summary =
        failCount > 0
          ? `已创建 ${data.created.length} 个槽位，${failCount} 个失败：${firstFail ?? '未知原因'}`
          : `已创建 ${data.created.length} 个槽位`
      if (data.reconcile) {
        const toast = reconcileMessage(summary, data.reconcile)
        // 部分失败不能显示成纯成功，否则失败原因只剩一个数字
        notify(failCount > 0 && toast.kind === 'ok' ? 'warn' : toast.kind, toast.message)
      } else {
        notify(failCount > 0 ? 'warn' : 'ok', summary)
      }
      return true
    }
    if (error) notify('error', error.message)
    return false
  }

  async function syncProxy(slotId: string): Promise<ProxySyncResult | null> {
    state.syncing[slotId] = true
    try {
      const { data, error } = await unwrap(api().bitbrowser.syncProxy(slotId))
      if (data) {
        notify(data.synced ? 'ok' : 'error', data.detail)
        return data
      }
      if (error) notify('error', error.message)
      return null
    } finally {
      state.syncing[slotId] = false
    }
  }

  /**
   * 启动窗口。
   * WARN 拦截时记录 launchBlock，前端据此弹出二次确认。
   */
  async function launch(slotId: string, forceWarn = false): Promise<LaunchResult | null> {
    state.launching[slotId] = true
    try {
      const { data, error } = await unwrap(api().bitbrowser.launch({ slotId, forceWarn }))
      if (data) {
        state.launchBlock = null
        notify('ok', `窗口已启动${data.forced ? '（WARN 强制放行）' : ''}：${data.detail}`)
        return data
      }
      if (error) {
        // 门禁拦截是预期路径，不当作异常噪音
        const forceable = error.code === 'health_warn'
        state.launchBlock = {
          slotId,
          code: error.code,
          message: error.message,
          forceable,
        }
        notify(forceable ? 'warn' : 'error', error.message)
      }
      return null
    } finally {
      state.launching[slotId] = false
    }
  }

  function dismissLaunchBlock(): void {
    state.launchBlock = null
  }

  async function closeProfile(slotId: string): Promise<void> {
    const { data, error } = await unwrap(api().bitbrowser.close(slotId))
    if (data) notify('ok', data.detail)
    else if (error) notify('error', error.message)
  }

  async function refreshMetrics(): Promise<void> {
    const { data } = await unwrap(api().ops.metrics())
    if (data) {
      state.metrics = data
      // 指标里带回 BitBrowser 在线状态，顺带同步
      if (state.status === null || state.status.online !== data.bitbrowserOnline) {
        state.status = {
          online: data.bitbrowserOnline,
          endpoint: data.bitbrowserEndpoint,
          profileCount: state.status?.profileCount ?? null,
          lastError: data.bitbrowserError,
          checkedAt: Date.now(),
        }
      }
    }
  }

  async function refreshBackups(): Promise<void> {
    const { data, error } = await unwrap(api().backup.list())
    if (data) state.backups = data
    else if (error) notify('error', error.message)
  }

  async function exportBackup(): Promise<void> {
    const { data, error } = await unwrap(api().backup.export())
    if (data) {
      notify('ok', `已导出 ${data.fileName}（${(data.sizeBytes / 1024).toFixed(1)} KB）`)
      await refreshBackups()
    } else if (error) notify('error', error.message)
  }

  async function importBackup(fileName: string): Promise<boolean> {
    const { data, error } = await unwrap(api().backup.import(fileName))
    if (data) {
      notify(
        'ok',
        `导入完成：住宅 ${data.residential}、中转 ${data.transit}、槽位 ${data.slots}${data.skipped > 0 ? `，跳过 ${data.skipped}` : ''}`,
      )
      return true
    }
    if (error) notify('error', error.message)
    return false
  }

  /** 系统文件框选择快照并覆盖还原。取消文件框或覆盖确认时返回 false，不弹错误。 */
  async function restoreBackup(): Promise<boolean> {
    const { data, error } = await unwrap(api().backup.restore())
    if (data?.cancelled) return false
    if (data) {
      const settingsNote = data.settingsRestored ? '，设置已恢复' : '，快照不含设置，已保留当前设置'
      const summary = `已还原 ${data.fileName}：住宅 ${data.residential}、中转 ${data.transit}、槽位 ${data.slots}${settingsNote}`
      if (data.reconcile) {
        const toast = reconcileMessage(summary, data.reconcile)
        notify(toast.kind, toast.message)
      } else {
        notify('ok', `${summary}。没有启用的槽位，未重写内核配置`)
      }
      await refreshBackups()
      return true
    }
    if (error) notify('error', error.message)
    return false
  }

  async function deleteBackup(fileName: string): Promise<void> {
    const { data, error } = await unwrap(api().backup.remove(fileName))
    if (data?.deleted) {
      notify('ok', '备份已删除')
      await refreshBackups()
    } else if (error) notify('error', error.message)
  }

  return {
    state: readonly(state) as Readonly<Phase4State>,
    connecting: computed(() => state.connecting),
    testConnection,
    loadUnbound,
    importProfiles,
    syncProxy,
    launch,
    dismissLaunchBlock,
    closeProfile,
    refreshMetrics,
    refreshBackups,
    exportBackup,
    importBackup,
    restoreBackup,
    deleteBackup,
    notify,
  }
}
