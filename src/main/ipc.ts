import { BrowserWindow, ipcMain, shell } from 'electron'
import { existsSync } from 'node:fs'
import type {
  IpcResult,
  ProfileDraft,
  DiagnosticsReport,
  ActivateResult,
} from '@shared/ipc'
import { IPC_CHANNELS } from '@shared/ipc'
import type { AppSettings, ConfigPreview, HealthSnapshot, LogLine, PortProbe, RuntimePaths, SidecarStatus } from '@shared/domain'
import type { FieldError } from '@shared/validate'
import { activeConfigMeta, materializeConfig, toPreview } from './configWriter'
import { databaseSizeBytes, getProfile, listProfiles } from './store'
import { appVersion, ensureRuntimeDirs, getRuntimePaths, isInsideRuntime } from './paths'
import { logger, logBus } from './logger'
import { listeningPids, probeAppPorts } from './portProbe'
import { profileService } from './profileService'
import { settingsService } from './settingsService'
import { sidecar } from './sidecar'

/** 统一错误包装，保证渲染进程永远拿到结构化结果而不抛异常 */
function ok<T>(data: T): IpcResult<T> {
  return { ok: true, data }
}

function err<T>(code: string, message: string, details: FieldError[] = []): IpcResult<T> {
  return { ok: false, error: { code, message, details } }
}

function failFrom<T>(errors: FieldError[]): IpcResult<T> {
  const first = errors[0]
  return err<T>(
    'validation_failed',
    first ? first.message : '参数校验未通过',
    errors,
  )
}

/** 把未知异常收敛为 IpcResult，同时记日志 */
async function guard<T>(scope: string, fn: () => Promise<IpcResult<T>> | IpcResult<T>): Promise<IpcResult<T>> {
  try {
    return await fn()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.error(scope, `未捕获异常: ${message}`)
    return err<T>('internal_error', message)
  }
}

function isProfileDraft(value: unknown): value is ProfileDraft {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.name === 'string' && typeof record.type === 'string'
}

function requireString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

/**
 * 控制端口被当前 sidecar 监听时，总览不应报成红色冲突。
 * available 保持 false：这个结果只给诊断页看，不能让配置生成误以为端口空闲。
 * 查不到监听进程时，只要 sidecar 处于 running，就按自身占用展示。
 */
async function annotateControlPort(probes: PortProbe[], controlPort: number): Promise<PortProbe[]> {
  const status = sidecar.status()
  const annotated: PortProbe[] = []
  for (const probe of probes) {
    const idle = { ...probe, heldBySelf: false }
    if (probe.port !== controlPort || probe.protocol !== 'tcp' || probe.available) {
      annotated.push(idle)
      continue
    }
    if (status.phase !== 'running' || status.pid === null) {
      annotated.push(idle)
      continue
    }
    const pids = await listeningPids(probe.port)
    const owned = pids === null || pids.includes(status.pid)
    if (!owned) {
      annotated.push(idle)
      continue
    }
    annotated.push({
      ...probe,
      heldBySelf: true,
      reason: '内核运行中（当前进程占用）',
    })
  }
  return annotated
}

/**
 * 生成配置并（可选）落盘 + 重启 sidecar。
 * 激活档案是唯一会触发 sidecar 重启的路径。
 *
 * 顺序刻意安排为「先生成配置、后持久化激活标记」：
 * 若配置校验失败，数据库里不能留下「已激活但无对应配置」的悬空状态。
 */
async function activateProfile(id: string): Promise<IpcResult<ActivateResult>> {
  const profile = getProfile(id)
  if (!profile) return err<ActivateResult>('not_found', `档案不存在: ${id}`)

  const settings = settingsService.get()
  const candidate: AppSettings = { ...settings, activeProfileId: id }
  const enabled = listProfiles().filter((p) => p.enabled)
  const wasRunning = sidecar.status().phase === 'running'

  // sidecar 运行中时端口被自身持有，探测会误报冲突
  const outcome = await materializeConfig(candidate, profile, enabled, { portsHeldBySelf: wasRunning })
  if (!outcome.ok) {
    // 配置已落盘失败，回滚侧不写激活标记，保持原有激活项不变
    logger.warn('app', `激活「${profile.name}」失败，已保持原激活档案不变`)
    return failFrom<ActivateResult>(outcome.errors)
  }

  const persisted = settingsService.update({ activeProfileId: id })
  if (!persisted.ok) return failFrom<ActivateResult>(persisted.errors)

  if (wasRunning) {
    sidecar.resetCrashCount()
    sidecar.restart(outcome.configPath)
  }

  logger.info('app', `已激活档案「${profile.name}」→ ${outcome.configPath}`)
  return ok<ActivateResult>({
    profileId: id,
    configPath: outcome.configPath,
    configUpdatedAt: outcome.updatedAt,
    sidecarRestarted: wasRunning,
    sidecar: sidecar.status(),
  })
}

/** 按当前设置与激活档案重新生成配置（不落盘） */
async function previewConfig(id?: string): Promise<IpcResult<ConfigPreview>> {
  const settings = settingsService.get()
  const targetId = id ?? settings.activeProfileId
  const active = targetId ? getProfile(targetId) : null
  if (targetId && !active) return err<ConfigPreview>('not_found', `档案不存在: ${targetId}`)

  const enabled = listProfiles().filter((p) => p.enabled)
  const outcome = await materializeConfig(settings, active, enabled, { write: false, skipPortProbe: true })
  if (!outcome.ok) return failFrom<ConfigPreview>(outcome.errors)

  return ok(toPreview(outcome.built, outcome.text, outcome.warnings))
}

/**
 * 安全地向渲染进程推送事件。
 * 窗口关闭与 sidecar 退出是两个独立的异步时序：
 * 退出过程中 sidecar 的 status/line 事件仍会触发，
 * 此时 webContents 可能已被销毁，直接 send 会抛异常并拖垮主进程。
 */
function safeSend(getWindow: () => BrowserWindow | null, channel: string, payload: unknown): void {
  const win = getWindow()
  if (!win || win.isDestroyed()) return
  const contents = win.webContents
  if (!contents || contents.isDestroyed()) return
  try {
    contents.send(channel, payload)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    logger.warn('ipc', `事件推送失败（${channel}）: ${message}`)
  }
}

export function registerIpcHandlers(getWindow: () => BrowserWindow | null): void {
  // ---- 健康与路径 ----
  ipcMain.handle(IPC_CHANNELS.health, () =>
    guard<HealthSnapshot>('ipc.health', () => {
      const settings = settingsService.get()
      const profiles = listProfiles()
      const meta = activeConfigMeta()
      return ok<HealthSnapshot>({
        paths: getRuntimePaths(),
        settings,
        sidecar: sidecar.status(),
        profileCount: profiles.length,
        enabledProfileCount: profiles.filter((p) => p.enabled).length,
        dbSizeBytes: databaseSizeBytes(),
        configValid: meta.valid,
        configUpdatedAt: meta.updatedAt,
        appVersion: appVersion(),
      })
    }),
  )

  ipcMain.handle(IPC_CHANNELS.paths, () => guard<RuntimePaths>('ipc.paths', () => ok(getRuntimePaths())))

  // ---- 设置 ----
  ipcMain.handle(IPC_CHANNELS.settingsGet, () =>
    guard<AppSettings>('ipc.settings.get', () => ok(settingsService.get())),
  )

  ipcMain.handle(IPC_CHANNELS.settingsUpdate, (_event, patch: unknown) =>
    guard<AppSettings>('ipc.settings.update', () => {
      if (typeof patch !== 'object' || patch === null) {
        return err<AppSettings>('invalid_argument', '设置补丁必须是对象')
      }
      const result = settingsService.update(patch as Partial<AppSettings>)
      if (!result.ok) return failFrom<AppSettings>(result.errors)
      return ok(result.value)
    }),
  )

  // ---- 档案 ----
  ipcMain.handle(IPC_CHANNELS.profilesList, () =>
    guard('ipc.profiles.list', () => ok(profileService.list())),
  )

  ipcMain.handle(IPC_CHANNELS.profilesUpsert, (_event, draft: unknown) =>
    guard('ipc.profiles.upsert', () => {
      if (!isProfileDraft(draft)) return err('invalid_argument', '档案数据格式非法')
      const result = profileService.upsert(draft)
      if (!result.ok) return failFrom(result.errors)
      return ok(profileService.view(result.value))
    }),
  )

  ipcMain.handle(IPC_CHANNELS.profilesDelete, (_event, id: unknown) =>
    guard<{ deleted: boolean }>('ipc.profiles.delete', () => {
      const target = requireString(id)
      if (!target) return err<{ deleted: boolean }>('invalid_argument', '缺少档案 id')

      const settings = settingsService.get()
      if (settings.activeProfileId === target) {
        // 删除激活档案时同步清空激活标记，避免悬空引用
        settingsService.update({ activeProfileId: null })
      }
      const deleted = profileService.remove(target)
      if (deleted) logger.info('app', `已删除档案 ${target}`)
      return ok({ deleted })
    }),
  )

  ipcMain.handle(IPC_CHANNELS.profilesActivate, (_event, id: unknown) =>
    guard<ActivateResult>('ipc.profiles.activate', () => {
      const target = requireString(id)
      if (!target) return err<ActivateResult>('invalid_argument', '缺少档案 id')
      return activateProfile(target)
    }),
  )

  // ---- 配置预览 ----
  ipcMain.handle(IPC_CHANNELS.configPreview, (_event, id: unknown) =>
    guard<ConfigPreview>('ipc.config.preview', () => {
      const target = typeof id === 'string' && id.length > 0 ? id : undefined
      return previewConfig(target)
    }),
  )

  // ---- sidecar 控制 ----
  ipcMain.handle(IPC_CHANNELS.sidecarStart, () =>
    guard<SidecarStatus>('ipc.sidecar.start', async () => {
      const settings = settingsService.get()
      const active = settings.activeProfileId ? getProfile(settings.activeProfileId) : null
      const enabled = listProfiles().filter((p) => p.enabled)
      const outcome = await materializeConfig(settings, active, enabled)
      if (!outcome.ok) return failFrom<SidecarStatus>(outcome.errors)

      sidecar.resetCrashCount()
      const status = sidecar.start(outcome.configPath)
      if (status.phase === 'crashed') {
        return err<SidecarStatus>('sidecar_unavailable', status.lastError ?? 'sidecar 启动失败')
      }
      return ok(status)
    }),
  )

  ipcMain.handle(IPC_CHANNELS.sidecarStop, () =>
    guard<SidecarStatus>('ipc.sidecar.stop', () => ok(sidecar.stop())),
  )

  ipcMain.handle(IPC_CHANNELS.sidecarRestart, () =>
    guard<SidecarStatus>('ipc.sidecar.restart', async () => {
      const settings = settingsService.get()
      const active = settings.activeProfileId ? getProfile(settings.activeProfileId) : null
      const enabled = listProfiles().filter((p) => p.enabled)
      // 重启时旧进程仍持有端口，必须跳过占用探测
      const outcome = await materializeConfig(settings, active, enabled, { portsHeldBySelf: true })
      if (!outcome.ok) return failFrom<SidecarStatus>(outcome.errors)

      sidecar.resetCrashCount()
      return ok(sidecar.restart(outcome.configPath))
    }),
  )

  ipcMain.handle(IPC_CHANNELS.sidecarStatus, () =>
    guard<SidecarStatus>('ipc.sidecar.status', () => ok(sidecar.status())),
  )

  ipcMain.handle(IPC_CHANNELS.sidecarPing, () =>
    guard('ipc.sidecar.ping', async () => {
      const settings = settingsService.get()
      const host = settings.listenAddress === '0.0.0.0' ? '127.0.0.1' : settings.listenAddress
      const result = await sidecar.ping(host, settings.listenPort)
      return ok(result)
    }),
  )

  // ---- 诊断 ----
  ipcMain.handle(IPC_CHANNELS.diagnostics, () =>
    guard<DiagnosticsReport>('ipc.diagnostics', async () => {
      const settings = settingsService.get()
      const host = settings.listenAddress === '0.0.0.0' ? '127.0.0.1' : settings.listenAddress
      const portProbes = await annotateControlPort(
        await probeAppPorts(host, settings.listenPort, settings.controlPort),
        settings.controlPort,
      )
      const profiles = listProfiles()
      return ok<DiagnosticsReport>({
        generatedAt: Date.now(),
        paths: getRuntimePaths(),
        settings,
        sidecar: sidecar.status(),
        portProbes,
        profileCount: profiles.length,
        configValid: activeConfigMeta().valid,
      })
    }),
  )

  // ---- 日志 ----
  ipcMain.handle(IPC_CHANNELS.logsTail, (_event, limit: unknown) =>
    guard<LogLine[]>('ipc.logs.tail', () => {
      const n = typeof limit === 'number' && Number.isFinite(limit) ? limit : 200
      return ok(logBus.tail(n))
    }),
  )

  ipcMain.handle(IPC_CHANNELS.logsClear, () =>
    guard<{ cleared: number }>('ipc.logs.clear', () => ok({ cleared: logBus.clear() })),
  )

  // ---- 受限 shell 能力 ----
  ipcMain.handle(IPC_CHANNELS.openRuntimeDir, () =>
    guard<{ opened: boolean }>('ipc.shell.openRuntime', async () => {
      const paths = ensureRuntimeDirs()
      await shell.openPath(paths.root)
      return ok({ opened: true })
    }),
  )

  ipcMain.handle(IPC_CHANNELS.revealFile, (_event, target: unknown) =>
    guard<{ opened: boolean }>('ipc.shell.reveal', () => {
      const p = requireString(target)
      if (!p) return err<{ opened: boolean }>('invalid_argument', '缺少路径参数')
      // 越界防护：只允许 runtime 内的路径
      if (!isInsideRuntime(p)) {
        logger.warn('ipc.shell.reveal', `拒绝越界路径访问: ${p}`)
        return err<{ opened: boolean }>('path_escape', '仅允许访问 runtime 目录内的文件')
      }
      if (!existsSync(p)) return err<{ opened: boolean }>('not_found', `文件不存在: ${p}`)
      shell.showItemInFolder(p)
      return ok({ opened: true })
    }),
  )

  // ---- 主进程 → 渲染进程 事件流 ----
  sidecar.on('status', (status: SidecarStatus) => {
    safeSend(getWindow, IPC_CHANNELS.eventStatus, { status })
  })
  sidecar.on('line', (line: string) => {
    safeSend(getWindow, IPC_CHANNELS.eventLog, {
      line: { ts: Date.now(), level: 'stream', scope: 'sing-box', message: line },
    })
  })
  logBus.on('line', (line: LogLine) => {
    if (line.scope === 'sing-box') return
    safeSend(getWindow, IPC_CHANNELS.eventLog, { line })
  })

  logger.info('app', `IPC 通道已注册（${Object.keys(IPC_CHANNELS).length} 条）`)
}

export function unregisterIpcHandlers(): void {
  for (const channel of Object.values(IPC_CHANNELS)) {
    if (channel === IPC_CHANNELS.eventLog || channel === IPC_CHANNELS.eventStatus) continue
    ipcMain.removeHandler(channel)
  }
}

/** 供主入口复用的激活逻辑（自动启动场景） */
export { activateProfile }

/** 应用退出前的统一清理顺序 */
export function disposeRuntime(): void {
  logger.info('app', '开始执行退出清理')
  sidecar.dispose()
}
