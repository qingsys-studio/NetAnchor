import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createWriteStream, existsSync, statSync, type WriteStream } from 'node:fs'
import { connect } from 'node:net'
import type { Readable } from 'node:stream'
import type { SidecarStatus } from '@shared/domain'
import { logger } from './logger'
import { getRuntimePaths } from './paths'

/** 崩溃自动重启上限，超过后进入 crashed 终态等人为干预 */
const MAX_AUTO_RESTARTS = 3
const RESTART_BACKOFF_MS = [500, 1500, 3000]

export interface SidecarEvents {
  status: (status: SidecarStatus) => void
  line: (line: string) => void
}

/**
 * sing-box sidecar 受控子进程管理器。
 * 单一职责：拉起、停止、重启、崩溃兜底、状态广播。
 * 不在本层做配置生成（由 configWriter 负责）。
 */
class SidecarManager extends EventEmitter {
  private child: ChildProcessByStdio<null, Readable, Readable> | null = null
  private logStream: WriteStream | null = null
  private phase: SidecarStatus['phase'] = 'stopped'
  private startedAt: number | null = null
  private lastError: string | null = null
  private crashCount = 0
  private version: string | null = null
  private restartTimer: NodeJS.Timeout | null = null
  private intentionalStop = false
  private configPath: string | null = null

  get binaryPath(): string {
    return getRuntimePaths().sidecarBinary
  }

  get binaryFound(): boolean {
    try {
      return existsSync(this.binaryPath) && statSync(this.binaryPath).isFile()
    } catch {
      return false
    }
  }

  status(): SidecarStatus {
    return {
      phase: this.phase,
      pid: this.child?.pid ?? null,
      startedAt: this.startedAt,
      binaryPath: this.binaryPath,
      binaryFound: this.binaryFound,
      version: this.version,
      lastError: this.lastError,
      crashCount: this.crashCount,
    }
  }

  private setPhase(phase: SidecarStatus['phase'], lastError: string | null = null): void {
    this.phase = phase
    if (lastError !== null) this.lastError = lastError
    this.emit('status', this.status())
  }

  /**
   * 启动 sidecar。configPath 必须是已通过校验并原子落盘的文件。
   */
  start(configPath: string): SidecarStatus {
    if (this.phase === 'running' || this.phase === 'starting') {
      logger.warn('sidecar', '已处于运行状态，忽略重复启动请求')
      return this.status()
    }
    if (!this.binaryFound) {
      this.lastError = `未找到 sing-box 二进制: ${this.binaryPath}`
      this.setPhase('crashed', this.lastError)
      logger.error('sidecar', this.lastError)
      return this.status()
    }
    if (!existsSync(configPath)) {
      this.lastError = `配置文件不存在: ${configPath}`
      this.setPhase('crashed', this.lastError)
      logger.error('sidecar', this.lastError)
      return this.status()
    }

    this.configPath = configPath
    this.intentionalStop = false
    this.setPhase('starting')

    const paths = getRuntimePaths()
    this.logStream = createWriteStream(paths.sidecarLogFile, { flags: 'a', encoding: 'utf8' })
    this.logStream.on('error', () => {
      // 日志写入失败不影响主进程
    })

    let child: ChildProcessByStdio<null, Readable, Readable>
    try {
      child = spawn(this.binaryPath, ['run', '-c', configPath], {
        cwd: paths.root,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          // 强制子进程的临时目录也留在 runtime 内，避免污染系统盘
          TMPDIR: paths.root,
        },
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.lastError = `spawn 失败: ${message}`
      this.setPhase('crashed', this.lastError)
      logger.error('sidecar', this.lastError)
      return this.status()
    }

    this.child = child
    this.startedAt = Date.now()
    logger.info('sidecar', `已拉起 sing-box (pid=${child.pid}) 配置=${configPath}`)

    const relay = (chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      this.logStream?.write(text)
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim()
        if (line.length > 0) this.emit('line', line)
      }
    }
    child.stdout.on('data', relay)
    child.stderr.on('data', relay)

    child.once('spawn', () => {
      this.setPhase('running')
    })

    child.once('error', (err) => {
      this.lastError = `子进程错误: ${err.message}`
      logger.error('sidecar', this.lastError)
    })

    child.once('exit', (code, signal) => {
      this.child = null
      this.startedAt = null
      this.logStream?.end()
      this.logStream = null

      if (this.intentionalStop) {
        logger.info('sidecar', `sing-box 已停止 (code=${code ?? '-'}, signal=${signal ?? '-'})`)
        this.setPhase('stopped')
        return
      }

      this.crashCount += 1
      const reason = `sing-box 异常退出 (code=${code ?? '-'}, signal=${signal ?? '-'})`
      logger.error('sidecar', reason)

      if (this.crashCount <= MAX_AUTO_RESTARTS && this.configPath) {
        const delay = RESTART_BACKOFF_MS[Math.min(this.crashCount - 1, RESTART_BACKOFF_MS.length - 1)] ?? 3000
        logger.warn('sidecar', `${delay}ms 后尝试自动重启（第 ${this.crashCount}/${MAX_AUTO_RESTARTS} 次）`)
        this.setPhase('stopped', reason)
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null
          if (this.configPath) this.start(this.configPath)
        }, delay)
      } else {
        this.setPhase('crashed', `${reason}；已超过自动重启上限`)
      }
    })

    return this.status()
  }

  stop(): SidecarStatus {
    this.intentionalStop = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    if (!this.child) {
      this.setPhase('stopped')
      return this.status()
    }

    this.setPhase('stopping')
    const child = this.child
    const pid = child.pid
    logger.info('sidecar', `正在停止 sing-box (pid=${pid})`)

    // Windows 下 SIGTERM 语义有限，先礼后兵
    child.kill('SIGTERM')
    const killTimer = setTimeout(() => {
      if (this.child?.pid === pid) {
        logger.warn('sidecar', `优雅退出超时，强制结束 pid=${pid}`)
        child.kill('SIGKILL')
      }
    }, 3000)
    if (typeof killTimer.unref === 'function') killTimer.unref()

    return this.status()
  }

  restart(configPath: string): SidecarStatus {
    this.crashCount = 0
    this.stop()
    // 等待退出事件后再拉起，避免端口尚未释放
    const attempt = (retries: number): void => {
      if (this.child && retries > 0) {
        setTimeout(() => attempt(retries - 1), 250)
        return
      }
      this.start(configPath)
    }
    setTimeout(() => attempt(12), 250)
    return this.status()
  }

  resetCrashCount(): void {
    this.crashCount = 0
  }

  /** TCP 连通性探测：验证 mixed 入站确实在监听 */
  ping(host: string, port: number, timeoutMs = 1500): Promise<{ reachable: boolean; latencyMs: number | null; detail: string }> {
    return new Promise((resolve) => {
      const started = Date.now()
      const socket = connect({ host, port })
      let settled = false
      const finish = (reachable: boolean, detail: string): void => {
        if (settled) return
        settled = true
        socket.removeAllListeners()
        socket.destroy()
        resolve({ reachable, latencyMs: reachable ? Date.now() - started : null, detail })
      }
      socket.setTimeout(timeoutMs)
      socket.once('connect', () => finish(true, `TCP ${host}:${port} 可连通`))
      socket.once('timeout', () => finish(false, `连接 ${host}:${port} 超时`))
      socket.once('error', (err: NodeJS.ErrnoException) => finish(false, err.code ?? err.message))
    })
  }

  /** 供退出流程使用：同步清理定时器，不做优雅等待 */
  dispose(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
    this.intentionalStop = true
    if (this.child) {
      try {
        this.child.kill('SIGKILL')
      } catch {
        // 忽略
      }
      this.child = null
    }
    this.logStream?.end()
    this.logStream = null
    this.phase = 'stopped'
  }

  /**
   * 等到本次启动/重启真正进入 running。
   * startedAt 必须不早于 notBefore，避免重启过程中把旧进程当成新进程。
   */
  waitForRunning(notBefore: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    return new Promise((resolve) => {
      const timer = setInterval(() => {
        const startedAt = this.startedAt ?? 0
        const fresh = this.phase === 'running' && startedAt >= notBefore
        const dead = this.phase === 'crashed' || this.phase === 'unavailable'
        if (fresh || dead || Date.now() >= deadline) {
          clearInterval(timer)
          resolve(fresh)
        }
      }, 120)
      if (typeof timer.unref === 'function') timer.unref()
    })
  }
}

export const sidecar = new SidecarManager()
