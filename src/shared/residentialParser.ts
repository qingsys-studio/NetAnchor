/**
 * 静态住宅节点批量导入解析器。
 *
 * 支持三类代理商导出格式（IPRoyal / Decodo / Webshare 常见形态）：
 *   1. host:port:username:password
 *   2. socks5://username:password@host:port
 *   3. http://username:password@host:port
 *
 * 设计原则：
 * - 纯函数、零 IO，便于单测与主进程复用；
 * - 逐行解析，任一行失败不影响其它行（行级错误回传，不整体拒绝）；
 * - 端口严格校验 1-65535；
 * - 去重以 `host:port:username` 为键（同主机同端口不同账号视为不同节点）。
 */
import type { ResidentialSource } from './domain'
import { isHost } from './validate'

export interface ParsedResidentialEntry {
  host: string
  port: number
  username: string
  password: string
  source: ResidentialSource
  /** 原始行，便于错误定位与回溯 */
  raw: string
}

export interface ParseLineError {
  line: number
  raw: string
  reason: string
}

export interface ParseResult {
  entries: ParsedResidentialEntry[]
  errors: ParseLineError[]
  /** 解析成功但在导入时被判定为重复的行数 */
  duplicates: number
  totalLines: number
}

const SCHEME_RE = /^(socks5h?|https?):\/\//i
const COLON_FORM_RE = /^([^:\s]+):(\d{1,5}):([^:\s]*):(.+)$/
const URL_FORM_RE = /^(socks5h?|https?):\/\/(?:([^:@/\s]*)(?::([^@/\s]*))?@)?([^:/\s]+):(\d{1,5})\/?$/i

/** 归一化去空白、去 BOM、去行内注释 */
function normalizeLine(raw: string): string {
  return raw.replace(/^\uFEFF/, '').trim()
}

function parsePort(text: string): number | null {
  const port = Number(text)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return port
}

export interface ParseOptions {
  /** 用户选定的代理商来源；manual 表示让解析器按格式推断 */
  sourceHint?: ResidentialSource
  /** 与已有节点比对用的去重键集合 */
  existingKeys?: Set<string>
}

export function dedupeKey(host: string, port: number, username: string): string {
  return `${host.toLowerCase()}:${port}:${username.toLowerCase()}`
}

/**
 * 解析单行。返回 null 表示该行无法识别（调用方负责收集错误）。
 */
function parseOneLine(
  line: string,
  source: ResidentialSource,
): { entry: ParsedResidentialEntry } | { error: string } {
  // 形态 2/3：scheme://user:pass@host:port
  if (SCHEME_RE.test(line)) {
    const match = URL_FORM_RE.exec(line)
    if (!match) {
      return { error: 'URL 格式不完整，期望 scheme://user:pass@host:port' }
    }
    const scheme = match[1] ?? ''
    const username = decodeURIComponent(match[2] ?? '')
    const password = decodeURIComponent(match[3] ?? '')
    const host = match[4] ?? ''
    const port = parsePort(match[5] ?? '')

    if (!isHost(host)) return { error: `主机地址非法: ${host}` }
    if (port === null) return { error: `端口非法（须为 1-65535）: ${match[5] ?? ''}` }
    if (username.length === 0) return { error: '缺少用户名' }
    if (password.length === 0) return { error: '缺少密码' }

    // socks5h 与 socks5 都按 socks5 处理（h 仅表示远端解析，节点本身无差异）
    const normalizedScheme = scheme.toLowerCase().replace(/h$/, '')
    if (normalizedScheme !== 'socks5' && normalizedScheme !== 'http' && normalizedScheme !== 'https') {
      return { error: `不支持的协议: ${scheme}` }
    }

    return {
      entry: { host, port, username, password, source, raw: line },
    }
  }

  // 形态 1：host:port:user:pass
  const match = COLON_FORM_RE.exec(line)
  if (match) {
    const host = match[1] ?? ''
    const port = parsePort(match[2] ?? '')
    const username = match[3] ?? ''
    const password = match[4] ?? ''

    if (!isHost(host)) return { error: `主机地址非法: ${host}` }
    if (port === null) return { error: `端口非法（须为 1-65535）: ${match[2] ?? ''}` }
    if (username.length === 0) return { error: '缺少用户名' }
    if (password.length === 0) return { error: '缺少密码' }

    return { entry: { host, port, username, password, source, raw: line } }
  }

  return { error: '无法识别的格式（支持 host:port:user:pass 或 scheme://user:pass@host:port）' }
}

/**
 * 批量解析。空行与以 # 开头的注释行会被跳过且不计入错误。
 */
export function parseResidentialBatch(text: string, options: ParseOptions = {}): ParseResult {
  const sourceHint = options.sourceHint ?? 'manual'
  const existing = options.existingKeys ?? new Set<string>()
  const seen = new Set<string>(existing)

  const entries: ParsedResidentialEntry[] = []
  const errors: ParseLineError[] = []
  let duplicates = 0
  let totalLines = 0

  const lines = text.split(/\r?\n/)

  for (let i = 0; i < lines.length; i += 1) {
    const normalized = normalizeLine(lines[i] ?? '')
    if (normalized.length === 0 || normalized.startsWith('#')) continue
    totalLines += 1

    const parsed = parseOneLine(normalized, sourceHint)
    if ('error' in parsed) {
      errors.push({ line: i + 1, raw: normalized, reason: parsed.error })
      continue
    }

    const key = dedupeKey(parsed.entry.host, parsed.entry.port, parsed.entry.username)
    if (seen.has(key)) {
      duplicates += 1
      continue
    }
    seen.add(key)
    entries.push(parsed.entry)
  }

  return { entries, errors, duplicates, totalLines }
}

/**
 * 从代理商名称推断来源，用于自动打标。
 * 仅在用户未显式选择来源时调用。
 */
export function inferSource(text: string): ResidentialSource {
  const lower = text.toLowerCase()
  if (lower.includes('iproyal')) return 'iproyal'
  if (lower.includes('decodo') || lower.includes('smartproxy')) return 'decodo'
  if (lower.includes('webshare')) return 'webshare'
  return 'manual'
}
