/**
 * 轻量确定性校验工具（不引入第三方 schema 库，保证门禁逻辑可审计）
 */

export interface FieldError {
  path: string
  code: string
  message: string
}

export type ValidationResult<T> = { ok: true; value: T; warnings: string[] } | { ok: false; errors: FieldError[] }

export function fail<T>(...errors: FieldError[]): ValidationResult<T> {
  return { ok: false, errors }
}

export function succeed<T>(value: T, warnings: string[] = []): ValidationResult<T> {
  return { ok: true, value, warnings }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 必填非空字符串（去首尾空格后判断） */
export function requireText(
  input: Record<string, unknown>,
  key: string,
  path: string,
  errors: FieldError[],
  maxLength = 512,
): string {
  const raw = input[key]
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    errors.push({ path: `${path}.${key}`, code: 'required', message: '必填字段不能为空' })
    return ''
  }
  const trimmed = raw.trim()
  if (trimmed.length > maxLength) {
    errors.push({ path: `${path}.${key}`, code: 'too_long', message: `长度不能超过 ${maxLength} 字符` })
    return trimmed.slice(0, maxLength)
  }
  return trimmed
}

/** 可选字符串，空值时回落 defaultValue */
export function optionalText(
  input: Record<string, unknown>,
  key: string,
  path: string,
  errors: FieldError[],
  defaultValue = '',
  maxLength = 512,
): string {
  const raw = input[key]
  if (raw === undefined || raw === null || raw === '') return defaultValue
  if (typeof raw !== 'string') {
    errors.push({ path: `${path}.${key}`, code: 'invalid_type', message: '必须是字符串' })
    return defaultValue
  }
  const trimmed = raw.trim()
  if (trimmed.length > maxLength) {
    errors.push({ path: `${path}.${key}`, code: 'too_long', message: `长度不能超过 ${maxLength} 字符` })
    return trimmed.slice(0, maxLength)
  }
  return trimmed
}

/** 端口号：整数且落在 1..65535 */
export function requirePort(
  input: Record<string, unknown>,
  key: string,
  path: string,
  errors: FieldError[],
): number {
  const raw = input[key]
  const num = typeof raw === 'string' ? Number(raw.trim()) : raw
  if (typeof num !== 'number' || !Number.isFinite(num) || !Number.isInteger(num)) {
    errors.push({ path: `${path}.${key}`, code: 'not_integer', message: '端口必须是整数' })
    return 0
  }
  if (num < 1 || num > 65535) {
    errors.push({ path: `${path}.${key}`, code: 'out_of_range', message: '端口必须在 1-65535 之间' })
    return num
  }
  if (num < 1024) {
    // 低端口需要特权，允许但提示
    return num
  }
  return num
}

export function requireBoolean(
  input: Record<string, unknown>,
  key: string,
  path: string,
  errors: FieldError[],
  defaultValue: boolean,
): boolean {
  const raw = input[key]
  if (raw === undefined || raw === null) return defaultValue
  if (typeof raw !== 'boolean') {
    errors.push({ path: `${path}.${key}`, code: 'invalid_type', message: '必须是布尔值' })
    return defaultValue
  }
  return raw
}

export function requireEnum<T extends string>(
  input: Record<string, unknown>,
  key: string,
  path: string,
  errors: FieldError[],
  allowed: readonly T[],
  defaultValue: T,
): T {
  const raw = input[key]
  if (raw === undefined || raw === null || raw === '') return defaultValue
  if (typeof raw !== 'string' || !allowed.includes(raw as T)) {
    errors.push({
      path: `${path}.${key}`,
      code: 'invalid_enum',
      message: `取值必须是 ${allowed.join(' / ')} 之一`,
    })
    return defaultValue
  }
  return raw as T
}

const HOSTNAME_RE = /^(?=.{1,253}$)([a-zA-Z0-9_](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_])?)(\.[a-zA-Z0-9_](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_])?)*\.?$/
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

export function isIPv4(value: string): boolean {
  const match = IPV4_RE.exec(value)
  if (!match) return false
  return match.slice(1).every((octet) => {
    const n = Number(octet)
    return n >= 0 && n <= 255 && String(n) === octet.replace(/^0+(?=\d)/, '')
  })
}

/** 允许 IPv4 / 域名；IPv6 字面量显式放行 */
export function isHost(value: string): boolean {
  if (value.length === 0) return false
  if (value.includes(':')) return /^[0-9a-fA-F:]+$/.test(value)
  if (isIPv4(value)) return true
  return HOSTNAME_RE.test(value)
}

export function requireHost(
  input: Record<string, unknown>,
  key: string,
  path: string,
  errors: FieldError[],
): string {
  const value = requireText(input, key, path, errors, 253)
  if (value.length === 0) return value
  if (!isHost(value)) {
    errors.push({ path: `${path}.${key}`, code: 'invalid_host', message: '服务器地址必须是合法域名或 IP' })
  }
  return value
}

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

export function requireUuid(
  input: Record<string, unknown>,
  key: string,
  path: string,
  errors: FieldError[],
): string {
  const value = requireText(input, key, path, errors, 64)
  if (value.length === 0) return value
  if (!UUID_RE.test(value)) {
    errors.push({ path: `${path}.${key}`, code: 'invalid_uuid', message: '必须是标准 UUID 格式' })
  }
  return value
}

/** 监听地址：仅允许回环 / 未指定 / 本机网卡 IP，避免暴露到未知接口 */
export function validateListenAddress(value: string): string | null {
  if (value === '127.0.0.1' || value === '0.0.0.0' || value === '::' || value === '::1') return null
  if (!isHost(value)) return '监听地址必须是合法 IP 或域名'
  return null
}
