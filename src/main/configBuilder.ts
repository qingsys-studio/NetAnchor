import type { AppSettings, Profile } from '@shared/domain'
import type { FieldError } from '@shared/validate'
import { isHost, validateListenAddress } from '@shared/validate'

export interface BuiltConfig {
  config: Record<string, unknown>
  outboundTags: string[]
  inboundTags: string[]
  /** 生效的出站 tag（路由 final） */
  finalOutbound: string
  warnings: string[]
}

export const MIXED_INBOUND_TAG = 'mixed-in'

/** 生成的 outbound tag 前缀，避免与用户输入的 tag 冲突 */
export function outboundTag(profile: Profile): string {
  return `out-${profile.id.slice(0, 8)}`
}

/**
 * 参数合法性校验（生成配置前的硬门禁）。
 * 端口冲突、必填字段、地址格式都在这里拦下。
 */
export function validateBeforeBuild(settings: AppSettings, active: Profile | null): FieldError[] {
  const errors: FieldError[] = []

  const listenErr = validateListenAddress(settings.listenAddress)
  if (listenErr) errors.push({ path: 'settings.listenAddress', code: 'invalid_host', message: listenErr })

  if (!Number.isInteger(settings.listenPort) || settings.listenPort < 1 || settings.listenPort > 65535) {
    errors.push({ path: 'settings.listenPort', code: 'out_of_range', message: '监听端口必须在 1-65535 之间' })
  }
  if (!Number.isInteger(settings.controlPort) || settings.controlPort < 1 || settings.controlPort > 65535) {
    errors.push({ path: 'settings.controlPort', code: 'out_of_range', message: '控制端口必须在 1-65535 之间' })
  }
  // 端口冲突：mixed inbound 与控制面板不能共用端口
  if (settings.listenPort === settings.controlPort) {
    errors.push({
      path: 'settings.controlPort',
      code: 'port_conflict',
      message: `控制端口与监听端口 (${settings.listenPort}) 冲突`,
    })
  }
  // 监听 0.0.0.0 但未允许 LAN，属于危险组合
  if (settings.listenAddress === '0.0.0.0' && !settings.allowLan) {
    errors.push({
      path: 'settings.listenAddress',
      code: 'unsafe_exposure',
      message: '监听 0.0.0.0 必须同时开启「允许局域网接入」',
    })
  }

  if (!active) {
    errors.push({ path: 'settings.activeProfileId', code: 'missing', message: '尚未选择激活的配置档案' })
    return errors
  }
  if (!active.enabled) {
    errors.push({ path: 'profile.enabled', code: 'disabled', message: `档案「${active.name}」已被禁用` })
  }
  if (active.type !== 'direct') {
    if (active.server.trim().length === 0) {
      errors.push({ path: 'profile.server', code: 'required', message: '服务器地址不能为空' })
    } else if (!isHost(active.server)) {
      errors.push({ path: 'profile.server', code: 'invalid_host', message: '服务器地址格式非法' })
    }
    if (!Number.isInteger(active.serverPort) || active.serverPort < 1 || active.serverPort > 65535) {
      errors.push({ path: 'profile.serverPort', code: 'out_of_range', message: '服务器端口必须在 1-65535 之间' })
    }
    if (active.serverPort === settings.listenPort) {
      errors.push({
        path: 'profile.serverPort',
        code: 'port_conflict',
        message: `远端端口与本地监听端口 (${settings.listenPort}) 相同，请检查是否填错`,
      })
    }
  }
  return errors
}

function tlsBlock(profile: Profile): Record<string, unknown> | null {
  if (profile.type === 'direct' || profile.type === 'socks' || profile.type === 'http') return null
  const needsTls =
    profile.type === 'trojan' || profile.type === 'hysteria2' || ('tls' in profile && profile.tls === true)
  if (!needsTls) return null

  const tls: Record<string, unknown> = {
    enabled: true,
    server_name: profile.sni.trim().length > 0 ? profile.sni : profile.server,
  }
  if (profile.skipCertVerify) {
    tls.insecure = true
  }
  if (profile.type === 'hysteria2') {
    tls.alpn = ['h3']
  }
  return tls
}

function buildOutbound(profile: Profile): Record<string, unknown> {
  const tag = outboundTag(profile)

  switch (profile.type) {
    case 'direct':
      return { type: 'direct', tag }
    case 'socks':
      return {
        type: 'socks',
        tag,
        server: profile.server,
        server_port: profile.serverPort,
        version: '5',
        ...(profile.username ? { username: profile.username } : {}),
        ...(profile.password ? { password: profile.password } : {}),
      }
    case 'http':
      return {
        type: 'http',
        tag,
        server: profile.server,
        server_port: profile.serverPort,
        ...(profile.username ? { username: profile.username } : {}),
        ...(profile.password ? { password: profile.password } : {}),
        ...(profile.sni ? { tls: { enabled: true, server_name: profile.sni, ...(profile.skipCertVerify ? { insecure: true } : {}) } } : {}),
      }
    case 'shadowsocks':
      return {
        type: 'shadowsocks',
        tag,
        server: profile.server,
        server_port: profile.serverPort,
        method: profile.method,
        password: profile.password,
      }
    case 'vmess': {
      const tls = tlsBlock(profile)
      return {
        type: 'vmess',
        tag,
        server: profile.server,
        server_port: profile.serverPort,
        uuid: profile.uuid,
        security: profile.security,
        alter_id: profile.alterId,
        ...(tls ? { tls } : {}),
      }
    }
    case 'vless': {
      const tls = tlsBlock(profile)
      return {
        type: 'vless',
        tag,
        server: profile.server,
        server_port: profile.serverPort,
        uuid: profile.uuid,
        ...(profile.flow ? { flow: profile.flow } : {}),
        ...(tls ? { tls } : {}),
      }
    }
    case 'trojan': {
      const tls = tlsBlock(profile)
      return {
        type: 'trojan',
        tag,
        server: profile.server,
        server_port: profile.serverPort,
        password: profile.password,
        ...(tls ? { tls } : {}),
      }
    }
    case 'hysteria2': {
      const tls = tlsBlock(profile)
      return {
        type: 'hysteria2',
        tag,
        server: profile.server,
        server_port: profile.serverPort,
        password: profile.password,
        ...(profile.obfsPassword ? { obfs: { type: 'salamander', password: profile.obfsPassword } } : {}),
        ...(tls ? { tls } : {}),
      }
    }
    default: {
      const exhaustive: never = profile
      throw new Error(`不支持的出站类型: ${String(exhaustive)}`)
    }
  }
}

/**
 * 构建 sing-box 配置对象。
 * 已启用的档案全部写入 outbounds，激活项作为 route.final；
 * 未启用档案不参与生成。
 */
export function buildConfig(settings: AppSettings, active: Profile | null, enabled: Profile[]): BuiltConfig {
  const warnings: string[] = []

  const usable = enabled.filter((p) => p.enabled)
  const ordered: Profile[] = []
  if (active && active.enabled) {
    ordered.push(active)
    for (const p of usable) {
      if (p.id !== active.id) ordered.push(p)
    }
  } else {
    ordered.push(...usable)
  }

  if (ordered.length === 0 && active) {
    ordered.push(active)
  }

  const outbounds = ordered.map(buildOutbound)
  const outboundTags = outbounds.map((o) => String(o.tag))

  // 兜底直连（sing-box 要求存在可用的 direct 出站）
  if (!outbounds.some((o) => o.type === 'direct')) {
    outbounds.push({ type: 'direct', tag: 'direct-fallback' })
    outboundTags.push('direct-fallback')
  }

  const finalOutbound = active ? outboundTag(active) : (outboundTags[0] ?? 'direct-fallback')
  if (!active) {
    warnings.push('未选择激活档案，配置将使用首个可用出站作为默认路由')
  }
  if (ordered.length > 1) {
    warnings.push(`已写入 ${ordered.length} 个出站；路由默认使用「${active?.name ?? ordered[0]?.name ?? '未知'}」`)
    warnings.push('v0.1 仅支持单一默认路由，流量分流规则待后续版本实现')
  }
  if (active?.type === 'hysteria2') {
    warnings.push('Hysteria2 依赖 UDP 出站，请确认本机网络未屏蔽 UDP/443')
  }

  const config: Record<string, unknown> = {
    log: {
      level: settings.logLevel,
      timestamp: true,
    },
    inbounds: [
      {
        type: 'mixed',
        tag: MIXED_INBOUND_TAG,
        listen: settings.listenAddress,
        listen_port: settings.listenPort,
      },
    ],
    outbounds,
    route: {
      rules: [],
      final: finalOutbound,
      auto_detect_interface: true,
    },
    experimental: {
      clash_api: {
        external_controller: `${settings.listenAddress === '0.0.0.0' ? '127.0.0.1' : settings.listenAddress}:${settings.controlPort}`,
        secret: '',
      },
    },
  }

  // dns 段在不同 sing-box 大版本间 schema 不兼容，v0.1 交由二进制默认策略处理
  warnings.push('未自定义 DNS 段：使用 sing-box 默认 DNS，如需防污染请升级到支持 dns 模板的版本')

  return {
    config,
    outboundTags,
    inboundTags: [MIXED_INBOUND_TAG],
    finalOutbound,
    warnings,
  }
}

/**
 * 结构自检：即使不依赖 sing-box 二进制，也要保证产出的 JSON 满足最低契约。
 * 这是「写临时文件校验格式」这一环的静态部分。
 */
export function selfCheck(config: Record<string, unknown>): FieldError[] {
  const errors: FieldError[] = []
  const inbounds = config.inbounds
  if (!Array.isArray(inbounds) || inbounds.length === 0) {
    errors.push({ path: 'config.inbounds', code: 'missing', message: '不存在任何 inbound' })
  }
  const outbounds = config.outbounds
  if (!Array.isArray(outbounds) || outbounds.length === 0) {
    errors.push({ path: 'config.outbounds', code: 'missing', message: '不存在任何 outbound' })
  }

  const tags = new Set<string>()
  if (Array.isArray(outbounds)) {
    for (const [i, ob] of outbounds.entries()) {
      if (typeof ob !== 'object' || ob === null) {
        errors.push({ path: `config.outbounds[${i}]`, code: 'invalid_type', message: '出站必须是对象' })
        continue
      }
      const record = ob as Record<string, unknown>
      const tag = record.tag
      const type = record.type
      if (typeof tag !== 'string' || tag.length === 0) {
        errors.push({ path: `config.outbounds[${i}].tag`, code: 'required', message: '出站 tag 不能为空' })
      } else if (tags.has(tag)) {
        errors.push({ path: `config.outbounds[${i}].tag`, code: 'duplicate', message: `出站 tag 重复: ${tag}` })
      } else {
        tags.add(tag)
      }
      if (typeof type !== 'string' || type.length === 0) {
        errors.push({ path: `config.outbounds[${i}].type`, code: 'required', message: '出站 type 不能为空' })
      }
      if (type !== 'direct' && type !== 'block' && type !== 'dns') {
        const port = record.server_port
        if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
          errors.push({
            path: `config.outbounds[${i}].server_port`,
            code: 'out_of_range',
            message: '远端 port 必须是 1-65535 的整数',
          })
        }
        const server = record.server
        if (typeof server !== 'string' || server.length === 0) {
          errors.push({ path: `config.outbounds[${i}].server`, code: 'required', message: '远端 server 不能为空' })
        }
      }
    }
  }

  const route = config.route as Record<string, unknown> | undefined
  const final = route?.final
  if (typeof final !== 'string' || !tags.has(final)) {
    errors.push({
      path: 'config.route.final',
      code: 'dangling_reference',
      message: `route.final 指向不存在的出站: ${String(final)}`,
    })
  }
  return errors
}
