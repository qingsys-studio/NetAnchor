import { contextBridge, ipcRenderer } from 'electron'
import type { IpcResult, NetAnchorApi, LogStreamEvent, StatusStreamEvent } from '@shared/ipc'
import { IPC_CHANNELS } from '@shared/ipc'
import type { AppSettings } from '@shared/domain'

/**
 * 安全边界：这里只会把「显式列举」的方法挂到 window.netanchor。
 * 绝不暴露 ipcRenderer 本身 / require / process，渲染进程无法触达任意通道。
 */
function invoke<T>(channel: string, ...args: unknown[]): Promise<IpcResult<T>> {
  return ipcRenderer.invoke(channel, ...args) as Promise<IpcResult<T>>
}

/** 事件订阅：只接受受白名单约束的两个通道，并返回退订函数 */
function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, payload: T): void => {
    listener(payload)
  }
  ipcRenderer.on(channel, handler)
  return () => {
    ipcRenderer.removeListener(channel, handler)
  }
}

const api: NetAnchorApi = {
  health: () => invoke(IPC_CHANNELS.health),
  paths: () => invoke(IPC_CHANNELS.paths),
  settings: {
    get: () => invoke(IPC_CHANNELS.settingsGet),
    update: (patch: Partial<AppSettings>) => invoke(IPC_CHANNELS.settingsUpdate, patch),
  },
  profiles: {
    list: () => invoke(IPC_CHANNELS.profilesList),
    upsert: (input) => invoke(IPC_CHANNELS.profilesUpsert, input),
    remove: (id: string) => invoke(IPC_CHANNELS.profilesDelete, id),
    activate: (id: string) => invoke(IPC_CHANNELS.profilesActivate, id),
  },
  config: {
    preview: (id?: string) => invoke(IPC_CHANNELS.configPreview, id),
  },
  sidecar: {
    start: () => invoke(IPC_CHANNELS.sidecarStart),
    stop: () => invoke(IPC_CHANNELS.sidecarStop),
    restart: () => invoke(IPC_CHANNELS.sidecarRestart),
    status: () => invoke(IPC_CHANNELS.sidecarStatus),
    ping: () => invoke(IPC_CHANNELS.sidecarPing),
  },
  diagnostics: () => invoke(IPC_CHANNELS.diagnostics),
  logs: {
    tail: (limit: number) => invoke(IPC_CHANNELS.logsTail, limit),
    clear: () => invoke(IPC_CHANNELS.logsClear),
    subscribe: (listener) =>
      subscribe<LogStreamEvent>(IPC_CHANNELS.eventLog, (payload) => listener(payload.line)),
  },
  status: {
    subscribe: (listener) =>
      subscribe<StatusStreamEvent>(IPC_CHANNELS.eventStatus, (payload) => listener(payload.status)),
  },
  shell: {
    openRuntimeDir: () => invoke(IPC_CHANNELS.openRuntimeDir),
    reveal: (path: string) => invoke(IPC_CHANNELS.revealFile, path),
  },
  residential: {
    list: () => invoke(IPC_CHANNELS.residentialList),
    upsert: (input) => invoke(IPC_CHANNELS.residentialUpsert, input),
    remove: (id: string) => invoke(IPC_CHANNELS.residentialDelete, id),
    preview: (input) => invoke(IPC_CHANNELS.residentialPreview, input),
    import: (input) => invoke(IPC_CHANNELS.residentialImport, input),
  },
  transit: {
    list: () => invoke(IPC_CHANNELS.transitList),
    upsert: (input) => invoke(IPC_CHANNELS.transitUpsert, input),
    remove: (id: string) => invoke(IPC_CHANNELS.transitDelete, id),
    test: (id: string) => invoke(IPC_CHANNELS.transitTest, id),
  },
  slots: {
    list: () => invoke(IPC_CHANNELS.slotList),
    upsert: (input) => invoke(IPC_CHANNELS.slotUpsert, input),
    remove: (id: string) => invoke(IPC_CHANNELS.slotDelete, id),
    setTransit: (id: string, useTransit: boolean) => invoke(IPC_CHANNELS.slotSetTransit, { id, useTransit }),
    probePort: (port: number) => invoke(IPC_CHANNELS.slotProbePort, port),
    applyConfig: () => invoke(IPC_CHANNELS.slotApplyConfig),
  },
  compliance: {
    run: (slotId: string) => invoke(IPC_CHANNELS.complianceRun, slotId),
    matrix: () => invoke(IPC_CHANNELS.complianceMatrix),
    history: (slotId: string, limit?: number) => invoke(IPC_CHANNELS.complianceHistory, { slotId, limit }),
  },
  bitbrowser: {
    test: (port?: number) => invoke(IPC_CHANNELS.bitbrowserTest, { port }),
    profiles: (port?: number) => invoke(IPC_CHANNELS.bitbrowserProfiles, { port }),
    unbound: (port?: number) => invoke(IPC_CHANNELS.bitbrowserUnbound, { port }),
    importProfiles: (payload) => invoke(IPC_CHANNELS.bitbrowserImport, payload),
    syncProxy: (slotId: string, port?: number) => invoke(IPC_CHANNELS.bitbrowserSyncProxy, { slotId, port }),
    launch: (payload) => invoke(IPC_CHANNELS.bitbrowserLaunch, payload),
    close: (slotId: string, port?: number) => invoke(IPC_CHANNELS.bitbrowserClose, { slotId, port }),
  },
  backup: {
    list: () => invoke(IPC_CHANNELS.backupList),
    export: () => invoke(IPC_CHANNELS.backupExport),
    import: (fileName: string) => invoke(IPC_CHANNELS.backupImport, { fileName }),
    restore: () => invoke(IPC_CHANNELS.backupRestore),
    remove: (fileName: string) => invoke(IPC_CHANNELS.backupDelete, { fileName }),
    preview: (fileName: string) => invoke(IPC_CHANNELS.backupPreview, { fileName }),
  },
  ops: {
    metrics: () => invoke(IPC_CHANNELS.opsMetrics),
  },
  meta: {
    platform: process.platform,
    versions: {
      app: process.env.npm_package_version ?? '0.1.0',
      electron: process.versions.electron,
      node: process.versions.node,
      chrome: process.versions.chrome,
    },
  },
}

// 冻结导出对象，渲染进程无法篡改 API 形状
contextBridge.exposeInMainWorld('netanchor', Object.freeze(api))
