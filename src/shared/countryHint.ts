/**
 * 从住宅节点的标签或用户名里猜两位国家码。
 * 节点表没有国家列，代理商账号里常见 `country-jp` / `cc-us`，标签也常以 `JP-001` 开头。
 */

const COUNTRY_TOKEN = /(?:^|[^a-z])(?:country|cc)[_-]([a-z]{2})(?![a-z])/i
const LABEL_PREFIX = /^([a-z]{2})(?:[_-]|$)/i

export function inferCountryCode(source: { label?: string; username?: string }): string {
  const username = source.username ?? ''
  const fromUser = COUNTRY_TOKEN.exec(username)
  const userCode = fromUser?.[1]
  if (userCode) return userCode.toUpperCase()

  const label = (source.label ?? '').trim()
  const fromLabel = COUNTRY_TOKEN.exec(label)
  const labelCode = fromLabel?.[1]
  if (labelCode) return labelCode.toUpperCase()

  const prefix = LABEL_PREFIX.exec(label)
  const prefixCode = prefix?.[1]
  if (prefixCode) return prefixCode.toUpperCase()
  return ''
}
