import { EventEmitter } from 'node:events'
import { appendFileSync, existsSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import type { LogLevel, LogLine } from '@shared/domain'
import { getRuntimePaths } from './paths'

const MAX_BUFFER = 2000
/** 超过 8MB 时滚动，避免日志无限增长 */
const MAX_FILE_BYTES = 8 * 1024 * 1024

/**
 * 主进程日志总线：内存环形缓冲 + 追加写 ./runtime/logs/app.log。
 * 同时作为渲染进程日志流的唯一来源。
 */
class LogBus extends EventEmitter {
  private buffer: LogLine[] = []
  private ready = false

  init(): void {
    if (this.ready) return
    const { appLogFile } = getRuntimePaths()
    // 首次启动/超大文件直接重建，保证启动开销可预期
    if (!existsSync(appLogFile)) {
      writeFileSync(appLogFile, '', 'utf8')
    } else if (statSync(appLogFile).size > MAX_FILE_BYTES) {
      truncateSync(appLogFile, 0)
    }
    for (const line of this.readTailFromFile(300)) {
      this.buffer.push(line)
    }
    this.ready = true
  }

  log(level: LogLevel, scope: string, message: string): LogLine {
    const line: LogLine = { ts: Date.now(), level, scope, message }
    this.buffer.push(line)
    if (this.buffer.length > MAX_BUFFER) {
      this.buffer.splice(0, this.buffer.length - MAX_BUFFER)
    }
    this.write(line)
    this.emit('line', line)
    return line
  }

  tail(limit: number): LogLine[] {
    const size = Math.max(1, Math.min(limit, MAX_BUFFER))
    return this.buffer.slice(-size)
  }

  clear(): number {
    const cleared = this.buffer.length
    this.buffer = []
    const { appLogFile } = getRuntimePaths()
    try {
      writeFileSync(appLogFile, '', 'utf8')
    } catch {
      // 清理失败不应阻断主流程
    }
    return cleared
  }

  private write(line: LogLine): void {
    if (!this.ready) return
    const text = `${new Date(line.ts).toISOString()} [${line.level.toUpperCase()}] [${line.scope}] ${line.message}\n`
    try {
      appendFileSync(getRuntimePaths().appLogFile, text, 'utf8')
    } catch {
      // 磁盘异常时降级为仅内存
    }
  }

  private readTailFromFile(limit: number): LogLine[] {
    try {
      const raw = readFileSync(getRuntimePaths().appLogFile, 'utf8')
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(-limit)
      const parsed: LogLine[] = []
      for (const l of lines) {
        const match = /^(\S+) \[(\w+)\] \[([^\]]+)\] (.*)$/.exec(l)
        if (!match) continue
        parsed.push({
          ts: Date.parse(match[1] as string) || Date.now(),
          level: (match[2] as string).toLowerCase() as LogLevel,
          scope: match[3] as string,
          message: match[4] as string,
        })
      }
      return parsed
    } catch {
      return []
    }
  }
}

export const logBus = new LogBus()

export const logger = {
  info: (scope: string, msg: string): LogLine => logBus.log('info', scope, msg),
  warn: (scope: string, msg: string): LogLine => logBus.log('warn', scope, msg),
  error: (scope: string, msg: string): LogLine => logBus.log('error', scope, msg),
  debug: (scope: string, msg: string): LogLine => logBus.log('debug', scope, msg),
}
