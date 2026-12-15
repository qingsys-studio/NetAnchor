/**
 * BitBrowser 本地 API 适配器。
 *
 * 比特浏览器（BitBrowser）在本地监听 HTTP 端口（默认 54345），
 * 提供环境管理、代理设置、窗口开关等能力。
 *
 * 关键约束：
 * - 所有请求 3 秒超时（本地接口不应慢，慢说明客户端未启动）；
 * - 代理一律指向 `socks5://127.0.0.1:<slot.localPort>`，并清空账密，
 *   上游认证由 sing-box 统一托管，比特侧不保存任何凭据；
 * - 任何失败都以结构化结果返回，不向上抛异常（IPC 层需要可读原因）。
 */
import type {
  AccountSlot,
  BitBrowserProfile,
  BitBrowserStatus,
  LaunchResult,
  ProxySyncResult,
} from '@shared/domain'
import { BITBROWSER_DEFAULT_PORT, BITBROWSER_TIMEOUT_MS } from '@shared/domain'
import { logger } from '../logger'

export interface BitBrowserOptions {
  /** 自定义端口，默认 54345 */
  port?: number
  /** 覆盖 host，仅测试用 */
  host?: string
}

export interface BitBrowserCallResult<T> {
  ok: boolean
  data: T | null
  error: string | null
}

function endpointOf(options: BitBrowserOptions = {}): string {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? BITBROWSER_DEFAULT_PORT
  return `http://${host}:${port}`
}

/**
 * 统一的 POST 调用封装。
 * 比特接口全部走 POST + JSON body，响应形如 { success: bool, data: ... }。
 */
async function callApi<T>(
  path: string,
  body: Record<string, unknown>,
  options: BitBrowserOptions = {},
): Promise<BitBrowserCallResult<T>> {
  const url = `${endpointOf(options)}${path}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), BITBROWSER_TIMEOUT_MS)

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })

    if (!res.ok) {
      return { ok: false, data: null, error: `HTTP ${res.status} ${res.statusText}` }
    }

    const text = await res.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { ok: false, data: null, error: '响应不是合法 JSON（端口可能不是比特浏览器）' }
    }

    const record = parsed as { success?: unknown; data?: unknown; msg?: unknown }
    // 比特用 success=true 表示业务成功；部分接口直接返回数组
    if (record && typeof record === 'object' && 'success' in record && record.success === false) {
      const msg = typeof record.msg === 'string' ? record.msg : '接口返回失败'
      return { ok: false, data: null, error: msg }
    }
    const data = (record && typeof record === 'object' && 'data' in record ? record.data : parsed) as T
    return { ok: true, data, error: null }
  } catch (error) {
    const err = error as { name?: string; cause?: { code?: string }; message?: string }
    const message =
      err.name === 'AbortError'
        ? `请求超时（${BITBROWSER_TIMEOUT_MS}ms）`
        : err.cause?.code === 'ECONNREFUSED'
          ? '连接被拒绝（比特浏览器未启动或端口不对）'
          : (err.message ?? '未知错误')
    return { ok: false, data: null, error: message }
  } finally {
    clearTimeout(timer)
  }
}

/** 比特 /browser/list 返回的原始环境项（字段名与官方一致） */
interface RawProfile {
  id?: string
  name?: string
  remark?: string
  proxyType?: string
  proxyHost?: string
  proxyPort?: number | string
  host?: string
  port?: number | string
}

function normalizeProfile(raw: RawProfile): BitBrowserProfile | null {
  if (!raw || typeof raw.id !== 'string' || raw.id.length === 0) return null
  const portRaw = raw.proxyPort ?? raw.port
  const proxyPort = typeof portRaw === 'number' ? portRaw : typeof portRaw === 'string' ? Number(portRaw) : null
  return {
    id: raw.id,
    name: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : raw.id,
    remark: typeof raw.remark === 'string' ? raw.remark : '',
    proxyHost: typeof raw.proxyHost === 'string' && raw.proxyHost.length > 0 ? raw.proxyHost : (raw.host ?? null),
    proxyPort: Number.isFinite(proxyPort) ? proxyPort : null,
    proxyType: typeof raw.proxyType === 'string' && raw.proxyType.length > 0 ? raw.proxyType : null,
  }
}

export const bitbrowser = {
  endpoint(options: BitBrowserOptions = {}): string {
    return endpointOf(options)
  },

  /** 探测客户端是否在线 */
  async testConnection(options: BitBrowserOptions = {}): Promise<BitBrowserStatus> {
    const checkedAt = Date.now()
    const endpoint = endpointOf(options)
    const result = await callApi<unknown>('/browser/list', { page: 0, pageSize: 1 }, options)

    if (!result.ok) {
      return {
        online: false,
        endpoint,
        profileCount: null,
        lastError: result.error,
        checkedAt,
      }
    }

    // 列表接口成功即可认为在线；顺带记录环境数量
    const list = Array.isArray(result.data) ? result.data : []
    return {
      online: true,
      endpoint,
      profileCount: list.length,
      lastError: null,
      checkedAt,
    }
  },

  /** 拉取环境列表 */
  async fetchProfiles(options: BitBrowserOptions = {}): Promise<BitBrowserCallResult<BitBrowserProfile[]>> {
    const result = await callApi<RawProfile[] | { list?: RawProfile[] }>(
      '/browser/list',
      { page: 0, pageSize: 1000 },
      options,
    )
    if (!result.ok) return { ok: false, data: null, error: result.error }

    // 兼容两种响应形态：直接数组 或 { list: [...] }
    const rawList = Array.isArray(result.data) ? result.data : (result.data?.list ?? [])
    const profiles = rawList.map(normalizeProfile).filter((p): p is BitBrowserProfile => p !== null)
    logger.info('bitbrowser', `拉取环境列表成功：${profiles.length} 个`)
    return { ok: true, data: profiles, error: null }
  },

  /**
   * 把槽位的隔离端口写入比特环境代理。
   * 账密显式清空：上游住宅认证由 sing-box 托管，比特侧不得保存凭据。
   */
  async syncSlotProxy(slot: AccountSlot, options: BitBrowserOptions = {}): Promise<ProxySyncResult> {
    if (!slot.bitbrowserId) {
      return { synced: false, appliedHost: null, appliedPort: null, detail: '该槽位未绑定比特浏览器环境' }
    }

  // 本地 API 要求 ids 数组；只传单个 id 会返回「请传入 ids」
  const payload = {
    ids: [slot.bitbrowserId],
    proxyType: 'socks5',
    host: '127.0.0.1',
    port: String(slot.localPort),
    proxyUserName: '',
    proxyPassword: '',
  }

    const result = await callApi<unknown>('/browser/proxy/update', payload, options)
    if (!result.ok) {
      logger.warn('bitbrowser', `同步代理失败（${slot.name}）: ${result.error}`)
      return { synced: false, appliedHost: null, appliedPort: null, detail: result.error ?? '同步失败' }
    }

    logger.info('bitbrowser', `已同步代理 ${slot.name} → socks5://127.0.0.1:${slot.localPort}`)
    return {
      synced: true,
      appliedHost: '127.0.0.1',
      appliedPort: slot.localPort,
      detail: `已设置为 socks5://127.0.0.1:${slot.localPort}（账密已清空，由 sing-box 托管）`,
    }
  },

  /** 启动环境窗口 */
  async launchProfile(slot: AccountSlot, options: BitBrowserOptions = {}): Promise<BitBrowserCallResult<LaunchResult>> {
    if (!slot.bitbrowserId) {
      return { ok: false, data: null, error: '该槽位未绑定比特浏览器环境' }
    }
    const result = await callApi<{ ws?: string; pid?: number; http?: string }>(
      '/browser/open',
      { id: slot.bitbrowserId },
      options,
    )
    if (!result.ok) return { ok: false, data: null, error: result.error }

    const detail =
      result.data?.ws ??
      result.data?.http ??
      (typeof result.data?.pid === 'number' ? `pid=${result.data.pid}` : '已下发启动指令')
    return { ok: true, data: { launched: true, detail, forced: false }, error: null }
  },

  /** 关闭环境窗口 */
  async closeProfile(
    slot: AccountSlot,
    options: BitBrowserOptions = {},
  ): Promise<BitBrowserCallResult<{ closed: boolean; detail: string }>> {
    if (!slot.bitbrowserId) {
      return { ok: false, data: null, error: '该槽位未绑定比特浏览器环境' }
    }
    const result = await callApi<unknown>('/browser/close', { id: slot.bitbrowserId }, options)
    if (!result.ok) return { ok: false, data: null, error: result.error }
    return { ok: true, data: { closed: true, detail: '已下发关闭指令' }, error: null }
  },
}
