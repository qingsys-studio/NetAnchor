/**
 * SOCKS5 隧道客户端（socks5h 语义）。
 *
 * 合规探测的硬约束：所有检测请求必须经 `socks5h://127.0.0.1:<local_port>` 出网，
 * 严禁走本机直连。Node 内置的 http/https 不支持 SOCKS 代理，
 * 因此这里手写协议栈：
 *
 *   1. 连本地槽位端口
 *   2. 方法协商（无认证，sing-box 入站默认无认证）
 *   3. CONNECT 域名（ATYP=0x03，即 socks5h 的远端解析语义，避免本地 DNS 泄漏）
 *   4. 在已建立的隧道 socket 上叠加 TLS 或直接写 HTTP
 *
 * 这样可以精确控制「域名解析发生在代理侧」这一关键语义。
 */
import { createConnection, type Socket } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'

export interface SocksRequestOptions {
  /** 本地槽位隔离端口（sing-box socks 入站） */
  localPort: number
  /** 目标主机，域名形式会以 ATYP=0x03 交给代理远端解析 */
  targetHost: string
  targetPort: number
  method: 'GET' | 'HEAD' | 'POST'
  path: string
  headers?: Record<string, string>
  /** 整体超时（含握手 + 传输） */
  timeoutMs?: number
  /** 是否使用 TLS（https 需 true） */
  tls?: boolean
}

export interface SocksResponse {
  status: number
  headers: Record<string, string>
  body: string
}

export class SocksTunnelError extends Error {
  readonly stage: 'connect' | 'greeting' | 'request' | 'tls' | 'http' | 'timeout'
  constructor(stage: SocksTunnelError['stage'], message: string) {
    super(message)
    this.name = 'SocksTunnelError'
    this.stage = stage
  }
}

/** 建立到本地槽位端口的 SOCKS5 隧道，返回连通的目标 socket */
function openSocksTunnel(
  localPort: number,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: localPort })
    let settled = false
    let stage: 'connect' | 'greeting' | 'request' = 'connect'

    const fail = (s: SocksTunnelError['stage'], msg: string): void => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      reject(new SocksTunnelError(s, msg))
    }

    socket.setTimeout(timeoutMs, () => fail('timeout', `连接本地槽位端口 ${localPort} 超时`))
    socket.once('error', (err: NodeJS.ErrnoException) => {
      const msg = err.code === 'ECONNREFUSED'
        ? `槽位端口 ${localPort} 未在监听（sidecar 可能未启动）`
        : err.code === 'ECONNRESET'
          ? '隧道被重置'
          : (err.code ?? err.message)
      fail(stage, msg)
    })

    socket.once('connect', () => {
      stage = 'greeting'
      // 方法协商：仅提供「无认证」与「用户名密码」两种，sing-box 入站默认无认证
      socket.write(Buffer.from([0x05, 0x01, 0x00]))
    })

    socket.on('data', (buf: Buffer) => {
      if (stage === 'greeting') {
        if (buf.length < 2 || buf[0] !== 0x05) return fail('greeting', 'SOCKS5 协商响应非法')
        if (buf[1] === 0xff) return fail('greeting', '代理要求认证，但槽位入站未配置认证')
        if (buf[1] !== 0x00) return fail('greeting', `不支持的认证方式 0x${(buf[1] ?? 0).toString(16)}`)

        stage = 'request'
        const hostBuf = Buffer.from(targetHost, 'utf8')
        if (hostBuf.length > 255) return fail('request', '目标域名过长')
        const portBuf = Buffer.alloc(2)
        portBuf.writeUInt16BE(targetPort, 0)
        // ATYP=0x03（域名）→ 交由代理解析，这就是 socks5h 的语义
        const req = Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf])
        socket.write(req)
        return
      }

      if (stage === 'request') {
        if (buf.length < 2 || buf[0] !== 0x05) return fail('request', 'CONNECT 响应非法')
        const rep = buf[1] ?? 0xff
        if (rep !== 0x00) {
          const REP_MSG: Record<number, string> = {
            0x01: '代理内部错误',
            0x02: '代理规则拒绝连接',
            0x03: '网络不可达',
            0x04: '主机不可达',
            0x05: '连接被拒绝',
            0x06: 'TTL 过期',
            0x07: '不支持的命令',
            0x08: '不支持的地址类型',
          }
          return fail('request', `CONNECT 失败: ${REP_MSG[rep] ?? `0x${rep.toString(16)}`}`)
        }
        // 成功：后续数据即为隧道载荷
        settled = true
        socket.setTimeout(0)
        socket.removeAllListeners('data')
        socket.removeAllListeners('error')
        socket.removeAllListeners('timeout')
        resolve(socket)
      }
    })
  })
}

/** 在隧道上发送 HTTP 请求并读取完整响应 */
function exchange(socket: Socket | TLSSocket, opts: SocksRequestOptions, targetHost: string, timeoutMs: number): Promise<SocksResponse> {
  return new Promise((resolve, reject) => {
    let settled = false
    const chunks: Buffer[] = []

    const fail = (msg: string): void => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      reject(new SocksTunnelError('http', msg))
    }

    const timer = setTimeout(() => fail(`HTTP 响应超时（${timeoutMs}ms）`), timeoutMs)

    socket.once('error', (err: NodeJS.ErrnoException) => fail(err.code ?? err.message))
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      const raw = Buffer.concat(chunks)
      const headerEnd = raw.indexOf('\r\n\r\n')
      if (headerEnd === -1) return

      const headerText = raw.subarray(0, headerEnd).toString('latin1')
      const lines = headerText.split('\r\n')
      const statusLine = lines[0] ?? ''
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(statusLine)
      if (!statusMatch) return fail(`无法解析状态行: ${statusLine.slice(0, 60)}`)

      const headers: Record<string, string> = {}
      for (const line of lines.slice(1)) {
        const idx = line.indexOf(':')
        if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
      }

      const bodyStart = headerEnd + 4
      const contentLength = Number(headers['content-length'] ?? '0')

      // HEAD 无 body；有 content-length 时等齐；否则按 chunked/连接关闭处理
      const isHead = opts.method === 'HEAD'
      if (isHead) {
        settled = true
        clearTimeout(timer)
        socket.removeAllListeners()
        socket.destroy()
        resolve({ status: Number(statusMatch[1]), headers, body: '' })
        return
      }
      if (Number.isFinite(contentLength) && contentLength > 0) {
        if (raw.length - bodyStart >= contentLength) {
          const body = raw.subarray(bodyStart, bodyStart + contentLength).toString('utf8')
          settled = true
          clearTimeout(timer)
          socket.removeAllListeners()
          socket.destroy()
          resolve({ status: Number(statusMatch[1]), headers, body })
        }
        return
      }
      // 无 content-length：以 64KB 上限兜底，避免无限等待
      if (raw.length - bodyStart > 64 * 1024) {
        const body = raw.subarray(bodyStart, bodyStart + 64 * 1024).toString('utf8')
        settled = true
        clearTimeout(timer)
        socket.removeAllListeners()
        socket.destroy()
        resolve({ status: Number(statusMatch[1]), headers, body })
      }
    })

    socket.once('end', () => {
      if (settled) return
      const raw = Buffer.concat(chunks)
      const headerEnd = raw.indexOf('\r\n\r\n')
      if (headerEnd === -1) return fail('连接关闭但未收到完整响应头')
      const statusMatch = /^HTTP\/\d\.\d\s+(\d{3})/.exec(raw.subarray(0, headerEnd).toString('latin1'))
      if (!statusMatch) return fail('连接关闭且状态行非法')
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve({ status: Number(statusMatch[1]), headers: {}, body: raw.subarray(headerEnd + 4).toString('utf8') })
    })

    const headerLines = [
      `${opts.method} ${opts.path} HTTP/1.1`,
      `Host: ${targetHost}`,
      'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) NetAnchor/0.1',
      'Accept: */*',
      'Connection: close',
    ]
    for (const [k, v] of Object.entries(opts.headers ?? {})) headerLines.push(`${k}: ${v}`)

    socket.write(`${headerLines.join('\r\n')}\r\n\r\n`)
  })
}

/**
 * 经本地槽位 SOCKS5 隧道发起一次 HTTP(S) 请求。
 * 这是合规探测唯一允许的出网方式。
 */
export async function requestViaSocks(opts: SocksRequestOptions): Promise<SocksResponse> {
  const timeoutMs = opts.timeoutMs ?? 8000
  const useTls = opts.tls !== false

  const socket = await openSocksTunnel(opts.localPort, opts.targetHost, opts.targetPort, timeoutMs)

  let channel: Socket | TLSSocket = socket
  if (useTls) {
    channel = await new Promise<TLSSocket>((resolve, reject) => {
      const tlsSocket = tlsConnect(
        {
          socket,
          servername: opts.targetHost,
          // 探测用：不因证书链问题误判出口不可用
          rejectUnauthorized: false,
        },
        () => resolve(tlsSocket),
      )
      tlsSocket.once('error', (err: NodeJS.ErrnoException) => {
        reject(new SocksTunnelError('tls', `TLS 握手失败: ${err.code ?? err.message}`))
      })
    })
  }

  return exchange(channel, opts, opts.targetHost, timeoutMs)
}
