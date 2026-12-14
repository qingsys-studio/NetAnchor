import { createServer } from 'node:net'
import { createSocket } from 'node:dgram'
import type { PortProbe } from '@shared/domain'

/**
 * 探测超时上限。
 * 必须设置：若底层 bind 因驱动/防火墙原因挂起，Promise 永不 resolve，
 * 会把整条启动链路（busy 状态）永久卡住，界面表现为「所有按钮失灵」。
 */
const PROBE_TIMEOUT_MS = 1200

/** TCP 端口占用探测：尝试 bind，能 bind 即视为空闲 */
function probeTcp(host: string, port: number): Promise<{ available: boolean; reason: string | null }> {
  return new Promise((resolve) => {
    const server = createServer()
    let settled = false
    const timer = setTimeout(() => finish(false, '探测超时（无法确定端口状态）'), PROBE_TIMEOUT_MS)

    function finish(available: boolean, reason: string | null): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      server.removeAllListeners()
      try {
        server.close()
      } catch {
        // 已关闭
      }
      resolve({ available, reason })
    }

    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') finish(false, '端口已被占用')
      else if (err.code === 'EACCES') finish(false, '权限不足（低端口需管理员权限）')
      else if (err.code === 'EADDRNOTAVAIL') finish(false, '监听地址在本机不存在')
      else finish(false, err.code ?? err.message)
    })
    server.once('listening', () => finish(true, null))
    server.listen({ host, port, exclusive: true })
  })
}

function probeUdp(host: string, port: number): Promise<{ available: boolean; reason: string | null }> {
  return new Promise((resolve) => {
    const socket = createSocket('udp4')
    let settled = false
    const timer = setTimeout(() => finish(false, '探测超时（无法确定端口状态）'), PROBE_TIMEOUT_MS)

    function finish(available: boolean, reason: string | null): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      try {
        socket.close()
      } catch {
        // 已关闭
      }
      resolve({ available, reason })
    }

    socket.once('error', (err: NodeJS.ErrnoException) => {
      finish(false, err.code === 'EADDRINUSE' ? 'UDP 端口已被占用' : (err.code ?? err.message))
    })
    socket.once('listening', () => finish(true, null))
    socket.bind({ address: host, port, exclusive: true })
  })
}

export async function probePort(host: string, port: number, protocol: 'tcp' | 'udp'): Promise<PortProbe> {
  const { available, reason } = protocol === 'tcp' ? await probeTcp(host, port) : await probeUdp(host, port)
  return { port, host, protocol, available, reason }
}

/** 一次性探测本应用关心的全部端口 */
export async function probeAppPorts(host: string, listenPort: number, controlPort: number): Promise<PortProbe[]> {
  const results = await Promise.all([
    probePort(host, listenPort, 'tcp'),
    probePort(host, controlPort, 'tcp'),
  ])
  return results
}
