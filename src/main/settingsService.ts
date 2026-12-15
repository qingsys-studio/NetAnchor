import { DEFAULT_SETTINGS, LOG_LEVELS, type AppSettings, type LogLevel } from '@shared/domain'
import { fail, succeed, validateListenAddress, type FieldError, type ValidationResult } from '@shared/validate'
import { logger } from './logger'
import { probePort } from './portProbe'
import { hasSettingKey, readSettings, writeSettings } from './store'

function coercePort(raw: unknown, path: string, errors: FieldError[]): number {
  const num = typeof raw === 'string' ? Number(raw.trim()) : raw
  if (typeof num !== 'number' || !Number.isFinite(num) || !Number.isInteger(num)) {
    errors.push({ path, code: 'not_integer', message: '端口必须是整数' })
    return 0
  }
  if (num < 1 || num > 65535) {
    errors.push({ path, code: 'out_of_range', message: '端口必须在 1-65535 之间' })
  }
  return num
}

/**
 * 设置读写。只接受白名单字段，未知键一律丢弃（防止渲染进程注入任意 state）。
 */
export const settingsService = {
  get(): AppSettings {
    return readSettings()
  },

  update(patch: Partial<AppSettings>): ValidationResult<AppSettings> {
    const current = readSettings()
    const errors: FieldError[] = []
    const next: AppSettings = { ...current }

    if (patch.listenAddress !== undefined) {
      if (typeof patch.listenAddress !== 'string') {
        errors.push({ path: 'settings.listenAddress', code: 'invalid_type', message: '必须是字符串' })
      } else {
        const addr = patch.listenAddress.trim()
        const msg = validateListenAddress(addr)
        if (msg) errors.push({ path: 'settings.listenAddress', code: 'invalid_host', message: msg })
        next.listenAddress = addr
      }
    }

    if (patch.listenPort !== undefined) {
      next.listenPort = coercePort(patch.listenPort, 'settings.listenPort', errors)
    }
    if (patch.controlPort !== undefined) {
      next.controlPort = coercePort(patch.controlPort, 'settings.controlPort', errors)
    }
    if (patch.bitbrowserPort !== undefined) {
      next.bitbrowserPort = coercePort(patch.bitbrowserPort, 'settings.bitbrowserPort', errors)
    }
    if (patch.allowLan !== undefined) {
      if (typeof patch.allowLan !== 'boolean') {
        errors.push({ path: 'settings.allowLan', code: 'invalid_type', message: '必须是布尔值' })
      } else {
        next.allowLan = patch.allowLan
      }
    }
    if (patch.autoStart !== undefined) {
      if (typeof patch.autoStart !== 'boolean') {
        errors.push({ path: 'settings.autoStart', code: 'invalid_type', message: '必须是布尔值' })
      } else {
        next.autoStart = patch.autoStart
      }
    }
    if (patch.logLevel !== undefined) {
      if (typeof patch.logLevel !== 'string' || !(LOG_LEVELS as readonly string[]).includes(patch.logLevel)) {
        errors.push({ path: 'settings.logLevel', code: 'invalid_enum', message: `取值必须是 ${LOG_LEVELS.join(' / ')} 之一` })
      } else {
        next.logLevel = patch.logLevel as LogLevel
      }
    }
    if (patch.activeProfileId !== undefined) {
      if (patch.activeProfileId !== null && typeof patch.activeProfileId !== 'string') {
        errors.push({ path: 'settings.activeProfileId', code: 'invalid_type', message: '必须是字符串或 null' })
      } else {
        next.activeProfileId = patch.activeProfileId === '' ? null : patch.activeProfileId
      }
    }

    // 跨字段门禁：端口不能相同；0.0.0.0 必须显式允许 LAN
    if (next.listenPort === next.controlPort) {
      errors.push({
        path: 'settings.controlPort',
        code: 'port_conflict',
        message: `控制端口与监听端口 (${next.listenPort}) 冲突`,
      })
    }
    // BitBrowser 端口不能与本地入站/控制端口重叠，否则会互相抢占
    if (next.bitbrowserPort === next.listenPort || next.bitbrowserPort === next.controlPort) {
      errors.push({
        path: 'settings.bitbrowserPort',
        code: 'port_conflict',
        message: `BitBrowser 端口 ${next.bitbrowserPort} 与代理/控制端口冲突`,
      })
    }
    if (next.listenAddress === '0.0.0.0' && !next.allowLan) {
      errors.push({
        path: 'settings.listenAddress',
        code: 'unsafe_exposure',
        message: '监听 0.0.0.0 必须同时开启「允许局域网接入」',
      })
    }

    if (errors.length > 0) return fail(...errors)

    writeSettings(next)
    const warnings: string[] = []
    if (next.listenPort !== current.listenPort || next.controlPort !== current.controlPort) {
      warnings.push('端口已变更，需重启 sidecar 后生效')
    }
    return succeed(next, warnings)
  },

  defaults(): AppSettings {
    return { ...DEFAULT_SETTINGS }
  },
}

/**
 * 只有新建库（还没有 controlPort 这一行）才探测。
 * 已经保存过的端口保持不动，避免把用户改过的 9090 悄悄换掉。
 * 19090-19099 全被占用时仍写入 19090，让后续启动走正常的端口冲突提示。
 */
export async function ensureFreshControlPort(): Promise<void> {
  if (hasSettingKey('controlPort')) return
  let chosen = DEFAULT_SETTINGS.controlPort
  for (let port = 19090; port <= 19099; port++) {
    const probe = await probePort('127.0.0.1', port, 'tcp')
    if (probe.available) {
      chosen = port
      break
    }
  }
  const saved = settingsService.update({ controlPort: chosen })
  if (!saved.ok) {
    logger.error('settings', `默认控制端口写入失败: ${saved.errors[0]?.message ?? '未知原因'}`)
    return
  }
  logger.info('settings', `新数据库控制端口定为 ${chosen}`)
}
