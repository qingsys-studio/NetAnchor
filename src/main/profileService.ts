import type { Profile, ProfileView } from '@shared/domain'
import { logger } from './logger'
import { settingsService } from './settingsService'
import type { ProfileDraft } from '@shared/ipc'
import {
  OUTBOUND_TYPES,
  type OutboundType,
} from '@shared/domain'
import {
  fail,
  requireBoolean,
  requireEnum,
  requireHost,
  requirePort,
  requireText,
  requireUuid,
  optionalText,
  succeed,
  type FieldError,
  type ValidationResult,
} from '@shared/validate'
import {
  deleteProfile as dbDelete,
  getProfile,
  getProfileByName,
  listProfileViews,
  newProfileId,
  saveProfile,
} from './store'
import { toProfileView } from '@shared/profileView'

const SHADOWSOCKS_METHODS = [
  'aes-128-gcm',
  'aes-192-gcm',
  'aes-256-gcm',
  'chacha20-ietf-poly1305',
  'xchacha20-ietf-poly1305',
  '2022-blake3-aes-128-gcm',
  '2022-blake3-aes-256-gcm',
] as const

const VMESS_SECURITY = ['auto', 'none', 'aes-128-gcm', 'chacha20-poly1305'] as const
const VLESS_FLOWS = ['', 'xtls-rprx-vision'] as const

export const profileService = {
  list(): ProfileView[] {
    return listProfileViews().sort((a, b) => a.createdAt - b.createdAt)
  },

  get(id: string): Profile | null {
    return getProfile(id)
  },

  upsert(draft: ProfileDraft): ValidationResult<Profile> {
    const errors: FieldError[] = []
    const input = draft as unknown as Record<string, unknown>

    const type = requireEnum(input, 'type', 'profile', errors, OUTBOUND_TYPES, 'direct')
    const name = requireText(input, 'name', 'profile', errors, 64)
    const remark = optionalText(input, 'remark', 'profile', errors, '', 200)
    const enabled = requireBoolean(input, 'enabled', 'profile', errors, true)
    const existing = typeof draft.id === 'string' && draft.id.length > 0 ? getProfile(draft.id) : null

    if (typeof draft.id === 'string' && draft.id.length > 0 && !existing) {
      errors.push({ path: 'profile.id', code: 'not_found', message: '要更新的档案不存在' })
    }
    if (name.length > 0) {
      const clash = getProfileByName(name)
      if (clash && clash.id !== existing?.id) {
        errors.push({ path: 'profile.name', code: 'duplicate', message: `名称「${name}」已被占用` })
      }
    }

    const id = existing?.id ?? newProfileId()
    const now = Date.now()
    const common = {
      id,
      name,
      remark,
      enabled,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }

    let profile: Profile

    if (type === 'direct') {
      profile = { ...common, type: 'direct' }
    } else {
      const server = requireHost(input, 'server', 'profile', errors)
      const serverPort = requirePort(input, 'serverPort', 'profile', errors)
      const sni = optionalText(input, 'sni', 'profile', errors, '', 253)
      const skipCertVerify = requireBoolean(input, 'skipCertVerify', 'profile', errors, false)
      const remote = { server, serverPort, sni, skipCertVerify }

      // 凭据字段：草稿留空表示沿用已存值
      const keepSecret = (): string => {
        if (!existing || existing.type === 'direct') return ''
        const prev = existing
        if (prev.type === 'vmess' || prev.type === 'vless') return prev.uuid
        return prev.password
      }

      switch (type) {
        case 'socks': {
          const username = optionalText(input, 'username', 'profile', errors, '', 128)
          const typed = optionalText(input, 'password', 'profile', errors, '', 256)
          profile = { ...common, ...remote, type: 'socks', version: '5', username, password: typed || keepSecret() }
          break
        }
        case 'http': {
          const username = optionalText(input, 'username', 'profile', errors, '', 128)
          const typed = optionalText(input, 'password', 'profile', errors, '', 256)
          profile = { ...common, ...remote, type: 'http', username, password: typed || keepSecret() }
          break
        }
        case 'shadowsocks': {
          const method = requireEnum(input, 'method', 'profile', errors, SHADOWSOCKS_METHODS, 'aes-256-gcm') as string
          const typed = optionalText(input, 'password', 'profile', errors, '', 256)
          const password = typed || keepSecret()
          if (password.length === 0) {
            errors.push({ path: 'profile.password', code: 'required', message: 'Shadowsocks 密码不能为空' })
          }
          profile = { ...common, ...remote, type: 'shadowsocks', method, password }
          break
        }
        case 'vmess': {
          const typed = optionalText(input, 'uuid', 'profile', errors, '', 64)
          const uuid = typed || keepSecret()
          if (uuid.length === 0) {
            errors.push({ path: 'profile.uuid', code: 'required', message: 'VMess UUID 不能为空' })
          } else {
            requireUuid({ uuid }, 'uuid', 'profile', errors)
          }
          const alterIdRaw = input.alterId
          const alterId = typeof alterIdRaw === 'number' ? alterIdRaw : Number(alterIdRaw ?? 0)
          if (!Number.isInteger(alterId) || alterId < 0 || alterId > 65535) {
            errors.push({ path: 'profile.alterId', code: 'out_of_range', message: 'alterId 必须是 0-65535 的整数' })
          }
          const security = requireEnum(input, 'security', 'profile', errors, VMESS_SECURITY, 'auto')
          const tls = requireBoolean(input, 'tls', 'profile', errors, false)
          profile = { ...common, ...remote, type: 'vmess', uuid, alterId, security, tls }
          break
        }
        case 'vless': {
          const typed = optionalText(input, 'uuid', 'profile', errors, '', 64)
          const uuid = typed || keepSecret()
          if (uuid.length === 0) {
            errors.push({ path: 'profile.uuid', code: 'required', message: 'VLESS UUID 不能为空' })
          } else {
            requireUuid({ uuid }, 'uuid', 'profile', errors)
          }
          const flow = requireEnum(input, 'flow', 'profile', errors, VLESS_FLOWS, '')
          const tls = requireBoolean(input, 'tls', 'profile', errors, true)
          if (flow === 'xtls-rprx-vision' && !tls) {
            errors.push({ path: 'profile.flow', code: 'invalid_combo', message: 'xtls-rprx-vision 必须启用 TLS' })
          }
          profile = { ...common, ...remote, type: 'vless', uuid, flow, tls }
          break
        }
        case 'trojan': {
          const typed = optionalText(input, 'password', 'profile', errors, '', 256)
          const password = typed || keepSecret()
          if (password.length === 0) {
            errors.push({ path: 'profile.password', code: 'required', message: 'Trojan 密码不能为空' })
          }
          profile = { ...common, ...remote, type: 'trojan', password }
          break
        }
        case 'hysteria2': {
          const typed = optionalText(input, 'password', 'profile', errors, '', 256)
          const password = typed || keepSecret()
          if (password.length === 0) {
            errors.push({ path: 'profile.password', code: 'required', message: 'Hysteria2 密码不能为空' })
          }
          const obfs = optionalText(input, 'obfsPassword', 'profile', errors, '', 256)
          profile = { ...common, ...remote, type: 'hysteria2', password, obfsPassword: obfs }
          break
        }
        default: {
          errors.push({ path: 'profile.type', code: 'invalid_enum', message: `不支持的出站类型: ${type}` })
          return fail(...errors)
        }
      }
    }

    if (errors.length > 0) return fail(...errors)

    const warnings: string[] = []
    if (profile.type === 'http' && profile.password.length > 0 && profile.username.length === 0) {
      warnings.push('HTTP 出站配置了密码但未填用户名，部分服务器可能拒绝')
    }
    if (profile.type !== 'direct' && profile.skipCertVerify) {
      warnings.push('已关闭证书校验，存在中间人风险，仅建议本地调试使用')
    }

    try {
      const saved = saveProfile(profile)
      return succeed(saved.profile, warnings)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return fail({ path: 'db', code: 'write_failed', message: `写入数据库失败: ${message}` })
    }
  },

  remove(id: string): boolean {
    return dbDelete(id)
  },

  view(profile: Profile): ProfileView {
    return toProfileView(profile)
  },

  /**
   * 没有任何有效激活档案时，静默建一条直连档案并激活。
   * 这样总览启动和槽位启动都不会再卡在「尚未选择激活的配置档案」。
   */
  ensureBaselineProfile(): void {
    const BASELINE_NAME = '默认隔离基准'
    const settings = settingsService.get()
    if (settings.activeProfileId && getProfile(settings.activeProfileId)) return

    const named = getProfileByName(BASELINE_NAME)
    if (named) {
      settingsService.update({ activeProfileId: named.id })
      return
    }

    const now = Date.now()
    const profile: Profile = {
      id: newProfileId(),
      name: BASELINE_NAME,
      remark: '系统自动创建，供槽位隔离启动使用',
      enabled: true,
      type: 'direct',
      createdAt: now,
      updatedAt: now,
    }
    try {
      saveProfile(profile)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error('profile', `默认隔离基准档案创建失败: ${message}`)
      return
    }
    settingsService.update({ activeProfileId: profile.id })
    logger.info('profile', '已创建并激活默认隔离基准档案')
  },

  typeLabel(type: OutboundType): string {
    return type
  },
}
