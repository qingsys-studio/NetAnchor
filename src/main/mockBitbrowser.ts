/**
 * 模拟 BitBrowser 本地 HTTP 服务（仅测试用）。
 *
 * 复刻三个接口，并记录收到的载荷，用于断言：
 * - /browser/list          环境列表
 * - /browser/proxy/update  代理写入（断言 127.0.0.1:<local_port>）
 * - /browser/open          启动窗口
 * - /browser/close         关闭窗口
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export interface MockBitBrowser {
  port: number
  /** /browser/proxy/update 收到的最后一次载荷 */
  lastProxyUpdate: Record<string, unknown> | null
  /** proxy/update 调用次数 */
  proxyUpdateCount: number
  /** /browser/open 收到的最后一次载荷 */
  lastOpen: Record<string, unknown> | null
  openCount: number
  closeCount: number
  close: () => Promise<void>
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {})
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

function sendJson(res: ServerResponse, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) })
  res.end(body)
}

export function startMockBitbrowser(profiles: { id: string; name: string }[] = []): Promise<MockBitBrowser> {
  return new Promise((resolve, reject) => {
    const state: MockBitBrowser = {
      port: 0,
      lastProxyUpdate: null,
      proxyUpdateCount: 0,
      lastOpen: null,
      openCount: 0,
      closeCount: 0,
      close: async () => {},
    }

    const server: Server = createServer((req, res) => {
      const url = req.url ?? '/'
      void (async () => {
        const body = await readBody(req)

        if (url.startsWith('/browser/list')) {
          sendJson(res, { success: true, data: profiles })
          return
        }
        if (url.startsWith('/browser/proxy/update')) {
          state.lastProxyUpdate = body
          state.proxyUpdateCount += 1
          sendJson(res, { success: true, data: null })
          return
        }
        if (url.startsWith('/browser/open')) {
          state.lastOpen = body
          state.openCount += 1
          sendJson(res, { success: true, data: { ws: 'ws://mock/devtools', http: 'http://mock/1' } })
          return
        }
        if (url.startsWith('/browser/close')) {
          state.closeCount += 1
          sendJson(res, { success: true, data: null })
          return
        }
        res.writeHead(404)
        res.end()
      })()
    })

    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const addr = server.address()
      if (addr === null || typeof addr === 'string') {
        reject(new Error('无法获取 mock BitBrowser 端口'))
        return
      }
      state.port = addr.port
      state.close = () =>
        new Promise<void>((done) => {
          server.closeAllConnections?.()
          server.close(() => done())
        })
      resolve(state)
    })
  })
}
