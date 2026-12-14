/**
 * Phase 2 双跳链路验证用：模拟上游 SOCKS5 服务。
 *
 * 用于 e2e:live 中充当「静态住宅节点」，使本地不需要真实的代理商账号
 * 也能验证 sing-box 的 detour 链是否真的按 本地端口 → 中转 → 住宅 转发。
 *
 * 同时提供命中计数，用来断言流量确实穿过了该跳。
 */
import { createConnection, createServer, type Server, type Socket } from 'node:net'

export interface MockSocksServer {
  port: number
  /** 累计完成的 CONNECT 次数，用于断言流量是否经过本跳 */
  connectCount: number
  /** 最近一次 CONNECT 的目标，形如 host:port */
  lastTarget: string | null
  close: () => Promise<void>
}

function decodeTarget(buf: Buffer): { host: string; port: number; consumed: number } | null {
  if (buf.length < 5) return null
  const atyp = buf[3]
  if (atyp === 0x01) {
    // IPv4
    if (buf.length < 10) return null
    const host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
    const port = buf.readUInt16BE(8)
    return { host, port, consumed: 10 }
  }
  if (atyp === 0x03) {
    // 域名
    const len = buf[4] ?? 0
    if (buf.length < 5 + len + 2) return null
    const host = buf.subarray(5, 5 + len).toString('utf8')
    const port = buf.readUInt16BE(5 + len)
    return { host, port, consumed: 5 + len + 2 }
  }
  if (atyp === 0x04) {
    // IPv6，仅解析长度以便跳过
    if (buf.length < 22) return null
    const host = buf.subarray(4, 20).toString('hex')
    const port = buf.readUInt16BE(20)
    return { host, port, consumed: 22 }
  }
  return null
}

/**
 * 启动一个最小 SOCKS5 服务：仅支持无认证 + CONNECT。
 * CONNECT 成功后被代理的流量会被计数并原样透传（此处直接返回成功即可，
 * 我们关心的是「请求是否到达本跳」，而不是真正的转发）。
 */
export function startMockSocks(): Promise<MockSocksServer> {
  return new Promise((resolve, reject) => {
    const state: MockSocksServer = {
      port: 0,
      connectCount: 0,
      lastTarget: null,
      close: async () => {},
    }

    const sockets = new Set<Socket>()
    const server: Server = createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => sockets.delete(socket))

      let stage: 'greeting' | 'request' = 'greeting'
      let buf = Buffer.alloc(0)

      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk])

        if (stage === 'greeting') {
          if (buf.length < 2) return
          const nMethods = buf[1] ?? 0
          // greeting 总长 = VER + NMETHODS + METHODS[nMethods]
          if (buf.length < 2 + nMethods) return
          // 回「无认证即可」
          socket.write(Buffer.from([0x05, 0x00]))
          buf = buf.subarray(2 + nMethods)
          stage = 'request'
          if (buf.length === 0) return
        }

        if (stage === 'request') {
          const target = decodeTarget(buf)
          if (!target) return
          state.connectCount += 1
          state.lastTarget = `${target.host}:${target.port}`
          buf = buf.subarray(target.consumed)

          // 关键：真正连接目标并透传，否则链路末端拿不到响应
          const upstream = createConnection({ host: target.host, port: target.port })
          upstream.once('connect', () => {
            // CONNECT 成功
            socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            // 双向透传
            if (buf.length > 0) upstream.write(buf)
            socket.pipe(upstream)
            upstream.pipe(socket)
          })
          upstream.once('error', () => {
            // 目标不可达：回 REP=0x05
            try {
              socket.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            } catch {
              // 忽略
            }
            socket.destroy()
          })
          socket.once('close', () => upstream.destroy())
          socket.once('error', () => upstream.destroy())
        }
      })
    })

    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') {
        reject(new Error('无法获取 mock socks 监听端口'))
        return
      }
      state.port = addr.port
      state.close = () =>
        new Promise<void>((done) => {
          for (const s of sockets) s.destroy()
          server.close(() => done())
        })
      resolve(state)
    })
  })
}

/**
 * 启动一个最小 HTTP echo 服务，作为链路的最终目标。
 * 用于验证「经过双跳后仍能拿到真实响应」，而不只是端口握手成功。
 */
export function startMockHttpEcho(): Promise<{ port: number; hits: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<Socket>()
    const state = { port: 0, hits: 0, close: async () => {} }

    const server = createServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => sockets.delete(socket))
      socket.once('data', () => {
        state.hits += 1
        const body = 'NETANCHOR_CHAIN_OK'
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
        )
        socket.end()
      })
    })

    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') {
        reject(new Error('无法获取 echo 监听端口'))
        return
      }
      state.port = addr.port
      state.close = () =>
        new Promise<void>((done) => {
          for (const s of sockets) s.destroy()
          server.close(() => done())
        })
      resolve(state)
    })
  })
}
