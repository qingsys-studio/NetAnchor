import type { NetAnchorApi } from '@shared/ipc'

declare global {
  interface Window {
    /** 由 preload 通过 contextBridge 注入，唯一的主进程能力入口 */
    readonly netanchor: NetAnchorApi
  }
}

export {}
