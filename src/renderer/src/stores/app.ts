import { computed, reactive, readonly, ref, shallowRef } from 'vue'
import type {
  AppSettings,
  HealthSnapshot,
  LogLine,
  ProfileView,
  RuntimePaths,
  SidecarStatus,
} from '@shared/domain'
import type { IpcFailure, IpcResult } from '@shared/ipc'

/** 统一把 IpcResult 拆成 { data | error }，避免每个调用点重复写分支 */
export interface CallOutcome<T> {
  data: T | null
  error: IpcFailure | null
}

async function unwrap<T>(promise: Promise<IpcResult<T>>): Promise<CallOutcome<T>> {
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

const MAX_LOG_LINES = 1200

/**
 * 启动失败这类「阻塞型」错误不能用自动消失的 toast 承载：
 * toast 4 秒后消失，界面上不会留下任何痕迹，用户会以为操作卡住了。
 * 因此单独维护一份持久错误，直到用户手动关闭或操作成功才清除。
 */
export interface ActionError {
  title: string
  message: string
  /** 可选的下一步动作，引导用户脱离该状态 */
  action?: { label: string; view: 'profiles' | 'settings' }
}

const state = reactive({
  booted: false,
  busy: false,
  globalError: null as string | null,
  toast: null as { kind: 'ok' | 'error' | 'warn'; message: string } | null,
  actionError: null as ActionError | null,
  settings: null as AppSettings | null,
  paths: null as RuntimePaths | null,
  profiles: [] as ProfileView[],
  status: null as SidecarStatus | null,
  health: null as HealthSnapshot | null,
  logs: [] as LogLine[],
  ping: null as { reachable: boolean; latencyMs: number | null; detail: string } | null,
})

const api = (): Window['netanchor'] => window.netanchor

let toastTimer: number | null = null

function notify(kind: 'ok' | 'error' | 'warn', message: string): void {
  state.toast = { kind, message }
  if (toastTimer !== null) window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    state.toast = null
    toastTimer = null
  }, 4200)
}

function dismissToast(): void {
  state.toast = null
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer)
    toastTimer = null
  }
}

/** 清除持久错误（用户手动关闭或后续操作成功时调用） */
function clearActionError(): void {
  state.actionError = null
}

/**
 * 把启动/重启失败翻译成用户能照做的指引。
 * 只弹 toast 不足以说明"为什么启动不了、我该改哪里"。
 */
function explainStartFailure(error: IpcFailure, hasProfiles: boolean): ActionError {
  const detailPaths = error.details.map((d) => d.path).join(',')
  const firstDetail = error.details[0]?.message ?? error.message

  if (!hasProfiles || detailPaths.includes('activeProfileId')) {
    return {
      title: '尚未选择激活的配置档案',
      message: 'sidecar 需要一个已激活的配置档案才能生成 sing-box 配置。请先到「配置档案」新建一条并点击「激活」。',
      action: { label: '前往配置档案', view: 'profiles' },
    }
  }
  if (detailPaths.includes('controlPort') || detailPaths.includes('listenPort')) {
    return {
      title: '端口不可用',
      message: `${firstDetail}。请到「设置」更换监听端口或控制端口后重试。`,
      action: { label: '前往设置', view: 'settings' },
    }
  }
  if (detailPaths.includes('server') || detailPaths.includes('uuid') || detailPaths.includes('password')) {
    return {
      title: '配置档案参数不完整',
      message: `${firstDetail}。请到「配置档案」补全该档案的服务器信息与凭据。`,
      action: { label: '前往配置档案', view: 'profiles' },
    }
  }
  return { title: '启动失败', message: firstDetail }
}

function pushLog(line: LogLine): void {
  state.logs.push(line)
  if (state.logs.length > MAX_LOG_LINES) {
    state.logs.splice(0, state.logs.length - MAX_LOG_LINES)
  }
}

const unsubscribes: (() => void)[] = []

export function useNetAnchor() {
  const loading = ref(false)
  const lastError = shallowRef<IpcFailure | null>(null)

  /** 首次装配：拉取全部初始状态并挂上事件流 */
  async function boot(): Promise<void> {
    if (state.booted) return
    loading.value = true
    try {
      const [health, settings, profiles, logs] = await Promise.all([
        unwrap(api().health()),
        unwrap(api().settings.get()),
        unwrap(api().profiles.list()),
        unwrap(api().logs.tail(400)),
      ])

      if (health.data) {
        state.health = health.data
        state.paths = health.data.paths
        state.status = health.data.sidecar
      }
      if (settings.data) state.settings = settings.data
      if (profiles.data) state.profiles = profiles.data
      if (logs.data) state.logs = logs.data

      const firstError = health.error ?? settings.error ?? profiles.error
      if (firstError) {
        state.globalError = firstError.message
        notify('error', firstError.message)
      }

      unsubscribes.push(
        api().status.subscribe((status) => {
          state.status = status
        }),
        api().logs.subscribe((line) => {
          pushLog(line)
        }),
      )

      state.booted = true
    } finally {
      loading.value = false
    }
  }

  function dispose(): void {
    for (const off of unsubscribes) off()
    unsubscribes.length = 0
  }

  async function refreshHealth(): Promise<void> {
    const outcome = await unwrap(api().health())
    if (outcome.data) {
      state.health = outcome.data
      state.status = outcome.data.sidecar
      state.settings = outcome.data.settings
      state.paths = outcome.data.paths
    }
  }

  async function refreshProfiles(): Promise<void> {
    const outcome = await unwrap(api().profiles.list())
    if (outcome.data) state.profiles = outcome.data
    else if (outcome.error) notify('error', outcome.error.message)
  }

  async function saveSettings(patch: Partial<AppSettings>): Promise<boolean> {
    const outcome = await unwrap(api().settings.update(patch))
    if (outcome.data) {
      state.settings = outcome.data
      notify('ok', '设置已保存')
      void refreshHealth()
      return true
    }
    lastError.value = outcome.error
    notify('error', outcome.error?.message ?? '保存失败')
    return false
  }

  async function activateProfile(id: string): Promise<boolean> {
    state.busy = true
    try {
      const outcome = await unwrap(api().profiles.activate(id))
      if (outcome.data) {
        state.status = outcome.data.sidecar
        state.actionError = null
        await Promise.all([refreshProfiles(), refreshHealth()])
        notify('ok', `已激活配置，配置文件已更新`)
        return true
      }
      lastError.value = outcome.error
      // 激活失败同样是阻塞型：档案看似"加进去了但用不了"，
      // 只弹 toast 会让用户以为操作无效，必须持久说明原因并给出修改入口。
      const error = outcome.error ?? { code: 'unknown', message: '激活失败', details: [] }
      state.actionError = explainStartFailure(error, true)
      return false
    } finally {
      state.busy = false
    }
  }

  async function startSidecar(): Promise<void> {
    state.busy = true
    try {
      const outcome = await unwrap(api().sidecar.start())
      if (outcome.data) {
        state.status = outcome.data
        state.actionError = null
        notify('ok', 'sidecar 启动指令已下发')
      } else {
        lastError.value = outcome.error
        // 启动失败是阻塞型错误：必须持久展示 + 给出下一步，而不是弹个 toast 了事
        const error = outcome.error ?? { code: 'unknown', message: '启动失败', details: [] }
        state.actionError = explainStartFailure(error, state.profiles.length > 0)
      }
      await refreshHealth()
    } finally {
      state.busy = false
    }
  }

  async function stopSidecar(): Promise<void> {
    state.busy = true
    try {
      const outcome = await unwrap(api().sidecar.stop())
      if (outcome.data) {
        state.status = outcome.data
        notify('warn', 'sidecar 正在停止')
      } else if (outcome.error) {
        notify('error', outcome.error.message)
      }
      await refreshHealth()
    } finally {
      state.busy = false
    }
  }

  async function restartSidecar(): Promise<void> {
    state.busy = true
    try {
      const outcome = await unwrap(api().sidecar.restart())
      if (outcome.data) {
        state.status = outcome.data
        state.actionError = null
        notify('ok', 'sidecar 正在重启')
      } else {
        lastError.value = outcome.error
        const error = outcome.error ?? { code: 'unknown', message: '重启失败', details: [] }
        state.actionError = explainStartFailure(error, state.profiles.length > 0)
      }
      await refreshHealth()
    } finally {
      state.busy = false
    }
  }

  async function pingSidecar(): Promise<void> {
    const outcome = await unwrap(api().sidecar.ping())
    if (outcome.data) {
      state.ping = outcome.data
      notify(outcome.data.reachable ? 'ok' : 'warn', outcome.data.detail)
    } else if (outcome.error) {
      notify('error', outcome.error.message)
    }
  }

  async function clearLogs(): Promise<void> {
    const outcome = await unwrap(api().logs.clear())
    if (outcome.data) {
      state.logs = []
      notify('ok', `已清空 ${outcome.data.cleared} 条日志`)
    }
  }

  return {
    state: readonly(state) as Readonly<typeof state>,
    loading: readonly(loading),
    lastError,
    boot,
    dispose,
    refreshHealth,
    refreshProfiles,
    saveSettings,
    activateProfile,
    startSidecar,
    stopSidecar,
    restartSidecar,
    pingSidecar,
    clearLogs,
    notify,
    dismissToast,
    clearActionError,
    isRunning: computed(() => state.status?.phase === 'running'),
    isBusy: computed(() => state.busy),
  }
}
