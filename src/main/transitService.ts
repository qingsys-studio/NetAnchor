/**
 * 跨境中转节点服务：CRUD + 单点连通性/握手延迟测试。
 */
import { createConnection } from 'node:net'
import type { HandshakeResult, TransitNode, TransitNodeView, TransitProtocol } from '@shared/domain'
import { TRANSIT_PROTOCOLS } from '@shared/domain'
import {
  fail,
  optionalText,
  requireBoolean,
  requireEnum,
  requireHost,
  requirePort,
  requireText,
  succeed,
  type FieldError,
  type ValidationResult,
} from '@shared/validate'
import { logger } from './logger'
import {
  deleteTransit,
  getTransit,
  getTransitByLabel,
  listTransit,
  newTransitId,
  saveTransit,
  transitReferencedBy,
  transitToView,
} from './storeTransit'

export interface TransitDraft {
  id?: string
  label: string
  protocol: TransitProtocol
  host: string
  port: number
  username: string
  /** 留空表示沿用已存凭据 */
  password: string
  method: string
  /** 留空表示沿用已存凭据 */
  uuid: string
  sni: string
  tls: boolean
  enabled: boolean
}

const SS_METHODS = [
  'aes-128-gcm',
  'aes-192-gcm',
  'aes-256-gcm',
  'chacha20-ietf-poly1305',
  'xchacha20-ietf-poly1305',
  '2022-blake3-aes-128-gcm',
  '2022-blake3-aes-256-gcm',
] as const

/**
 * SOCKS5 握手耗时测量（真实协议交互，非单纯 TCP 建连）。
 * 用于判断中转节点是否真的可用，而不只是端口开着。
 */
function measureSocks5Handshake(
  host: string,
  port: number,
  username: string,
  password: string,
  timeoutMs = 5000,
): Promise<{ ok: boolean; ms: number | null; detail: string }> {
  return new Promise((resolve) => {
    const started = Date.now()
    const socket = createConnection({ host, port })
    let settled = false
    let stage: 'greeting' | 'auth' | 'done' = 'greeting'

    const finish = (ok: boolean, detail: string): void => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      resolve({ ok, ms: ok ? Date.now() - started : null, detail })
    }

    socket.setTimeout(timeoutMs)
    socket.once('timeout', () => finish(false, `SOCKS5 握手超时（${timeoutMs}ms）`))
    socket.once('error', (err: NodeJS.ErrnoException) => finish(false, err.code ?? err.message))

    socket.once('connect', () => {
      // 支持无认证与用户名/密码两种方式
      const useAuth = username.length > 0
      // VER=5, NMETHODS, METHODS
      socket.write(Buffer.from(useAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]))
    })

    socket.on('data', (buf: Buffer) => {
      if (stage === 'greeting') {
        if (buf.length < 2 || buf[0] !== 0x05) {
          finish(false, '非 SOCKS5 响应')
          return
        }
        const method = buf[1] ?? 0xff
        if (method === 0x00) {
          stage = 'done'
          finish(true, 'SOCKS5 握手成功（无认证）')
          return
        }
        if (method === 0x02) {
          if (username.length === 0) {
            finish(false, '服务端要求认证，但未配置用户名')
            return
          }
          stage = 'auth'
          // VER=1, ULEN, UNAME, PLEN, PASSWD
          const u = Buffer.from(username, 'utf8')
          const p = Buffer.from(password, 'utf8')
          const packet = Buffer.concat([
            Buffer.from([0x01, u.length]),
            u,
            Buffer.from([p.length]),
            p,
          ])
          socket.write(packet)
          return
        }
        finish(false, `不支持 SOCKS5 认证方式: 0x${method.toString(16)}`)
        return
      }

      if (stage === 'auth') {
        if (buf.length >= 2 && buf[1] === 0x00) {
          stage = 'done'
          finish(true, 'SOCKS5 握手成功（用户名/密码认证）')
        } else {
          finish(false, 'SOCKS5 认证失败（用户名或密码错误）')
        }
      }
    })
  })
}

/** 普通 TCP 建连耗时（用于非 socks 协议） */
function measureTcpConnect(host: string, port: number, timeoutMs = 5000): Promise<{ ok: boolean; ms: number | null; detail: string }> {
  return new Promise((resolve) => {
    const started = Date.now()
    const socket = createConnection({ host, port })
    let settled = false
    const finish = (ok: boolean, detail: string): void => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      resolve({ ok, ms: ok ? Date.now() - started : null, detail })
    }
    socket.setTimeout(timeoutMs)
    socket.once('timeout', () => finish(false, `TCP 建连超时（${timeoutMs}ms）`))
    socket.once('error', (err: NodeJS.ErrnoException) => finish(false, err.code ?? err.message))
    socket.once('connect', () => finish(true, 'TCP 建连成功'))
  })
}

export const transitService = {
  list(): TransitNodeView[] {
    return listTransit().map(transitToView)
  },

  get(id: string): TransitNode | null {
    return getTransit(id)
  },

  upsert(draft: TransitDraft): ValidationResult<TransitNode> {
    const errors: FieldError[] = []
    const input = draft as unknown as Record<string, unknown>

    const label = requireText(input, 'label', 'transit', errors, 96)
    const protocol = requireEnum(input, 'protocol', 'transit', errors, TRANSIT_PROTOCOLS, 'socks5')
    const host = requireHost(input, 'host', 'transit', errors)
    const port = requirePort(input, 'port', 'transit', errors)
    const enabled = requireBoolean(input, 'enabled', 'transit', errors, true)

    const existing = typeof draft.id === 'string' && draft.id.length > 0 ? getTransit(draft.id) : null
    if (typeof draft.id === 'string' && draft.id.length > 0 && !existing) {
      errors.push({ path: 'transit.id', code: 'not_found', message: '要更新的中转节点不存在' })
    }

    const clash = getTransitByLabel(label)
    if (clash && clash.id !== existing?.id) {
      errors.push({ path: 'transit.label', code: 'duplicate', message: `名称「${label}」已被占用` })
    }

    const username = optionalText(input, 'username', 'transit', errors, '', 128)
    const typedPassword = optionalText(input, 'password', 'transit', errors, '', 256)
    const typedUuid = optionalText(input, 'uuid', 'transit', errors, '', 64)
    const sni = optionalText(input, 'sni', 'transit', errors, '', 253)
    const tls = requireBoolean(input, 'tls', 'transit', errors, true)

    // 按协议分别校验必填项，并支持「留空沿用」
    let password = typedPassword
    let uuid = typedUuid
    let method = existing?.method ?? ''

    if (protocol === 'socks5') {
      password = typedPassword || (existing?.password ?? '')
      // SOCKS5 允许无认证，密码可空
    } else if (protocol === 'shadowsocks') {
      method = requireEnum(input, 'method', 'transit', errors, SS_METHODS, 'aes-256-gcm') as string
      password = typedPassword || (existing?.password ?? '')
      if (password.length === 0) {
        errors.push({ path: 'transit.password', code: 'required', message: 'Shadowsocks 密码不能为空' })
      }
    } else {
      // vless
      uuid = typedUuid || (existing?.uuid ?? '')
      if (uuid.length === 0) {
        errors.push({ path: 'transit.uuid', code: 'required', message: 'VLESS UUID 不能为空' })
      } else if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(uuid)) {
        errors.push({ path: 'transit.uuid', code: 'invalid_uuid', message: '必须是标准 UUID 格式' })
      }
      password = ''
    }

    if (errors.length > 0) return fail(...errors)

    const now = Date.now()
    const node: TransitNode = {
      id: existing?.id ?? newTransitId(),
      label,
      protocol,
      host,
      port,
      username: protocol === 'socks5' ? username : '',
      password,
      method,
      uuid: protocol === 'vless' ? uuid : '',
      sni,
      tls: protocol === 'vless' ? tls : false,
      enabled,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }

    const saved = saveTransit(node)
    logger.info('transit', `已保存中转节点「${label}」（${protocol} ${host}:${port}）`)
    return succeed(saved)
  },

  /** 单点连接与握手延迟测试 */
  async testHandshake(id: string): Promise<ValidationResult<HandshakeResult>> {
    const node = getTransit(id)
    if (!node) return fail({ path: 'transit.id', code: 'not_found', message: '中转节点不存在' })

    const target = `${node.protocol}://${node.host}:${node.port}`
    const tcp = await measureTcpConnect(node.host, node.port)

    let handshakeMs: number | null = null
    let detail = tcp.detail

    if (tcp.ok && node.protocol === 'socks5') {
      const hs = await measureSocks5Handshake(node.host, node.port, node.username, node.password)
      handshakeMs = hs.ms
      detail = hs.detail
      if (!hs.ok) {
        return succeed({
          target,
          reachable: false,
          tcpMs: tcp.ms,
          handshakeMs: null,
          detail: hs.detail,
          testedAt: Date.now(),
        })
      }
    } else if (tcp.ok) {
      // 非 socks 协议只做 TCP 建连（协议内握手需内核能力，此处不模拟）
      detail = `${tcp.detail}（${node.protocol} 协议层握手需经 sing-box 实测）`
    }

    return succeed({
      target,
      reachable: tcp.ok,
      tcpMs: tcp.ms,
      handshakeMs,
      detail,
      testedAt: Date.now(),
    })
  },

  remove(id: string): ValidationResult<{ deleted: boolean }> {
    if (transitReferencedBy(id)) {
      return fail({
        path: 'transit.id',
        code: 'in_use',
        message: '该中转节点仍被账号槽位引用，请先解除绑定',
      })
    }
    return succeed({ deleted: deleteTransit(id) })
  },
}
