import { execFile } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import type { ConfigPreview, Profile } from '@shared/domain'
import type { FieldError } from '@shared/validate'
import { buildConfig, selfCheck, validateBeforeBuild, type BuiltConfig } from './configBuilder'
import { logger } from './logger'
import { getRuntimePaths } from './paths'
import { probeAppPorts } from './portProbe'

const execFileAsync = promisify(execFile)

export interface BuildOutcome {
  ok: true
  built: BuiltConfig
  text: string
  configPath: string
  updatedAt: number
  warnings: string[]
}

export interface BuildFailure {
  ok: false
  errors: FieldError[]
  warnings: string[]
}

function toText(config: Record<string, unknown>): string {
  return `${JSON.stringify(config, null, 2)}\n`
}

/**
 * 严格 JSON 解析校验：拒绝尾随逗号、注释、NaN 等非标内容。
 * 任何写盘动作之前必须先过这一关。
 */
export function parseStrictJson(text: string): { parsed: unknown | null; error: string | null } {
  try {
    return { parsed: JSON.parse(text), error: null }
  } catch (err) {
    return { parsed: null, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * 用本地 sing-box 二进制做真实 schema 校验。
 * 二进制缺失时不算失败（降级为静态自检），但要记录告警。
 */
export async function checkWithBinary(configText: string): Promise<{ ok: boolean; detail: string; skipped: boolean }> {
  const { sidecarBinary, configDir } = getRuntimePaths()
  if (!existsSync(sidecarBinary)) {
    return { ok: true, detail: '未找到 sing-box 二进制，跳过二进制校验', skipped: true }
  }

  // 校验用的临时文件同样只落在 runtime 内
  const probeFile = join(configDir, `.probe-${randomUUID()}.json`)
  try {
    writeFileSync(probeFile, configText, 'utf8')
    const { stdout, stderr } = await execFileAsync(sidecarBinary, ['check', '-c', probeFile], {
      timeout: 10_000,
      windowsHide: true,
    })
    return { ok: true, detail: (stdout || stderr || 'sing-box check 通过').trim(), skipped: false }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; killed?: boolean }
    const detail = (e.stderr || e.stdout || e.message || 'sing-box check 失败').trim()
    return { ok: false, detail: e.killed ? 'sing-box check 超时（10s）' : detail, skipped: false }
  } finally {
    try {
      rmSync(probeFile, { force: true })
    } catch {
      // 清理失败不阻断
    }
  }
}

export interface MaterializeOptions {
  write?: boolean
  /**
   * sidecar 自身已持有监听端口（重启场景）。
   * 为 true 时跳过代理/控制端的占用探测，否则会把自身占用误判为冲突。
   */
  portsHeldBySelf?: boolean
  /** 纯预览场景不做端口占用探测，避免因环境问题挡住配置查看 */
  skipPortProbe?: boolean
}

/**
 * 原子落盘流程（安全门禁核心）：
 *   1. 参数校验 → 2. 端口实际占用探测 → 3. 构建对象 → 4. 静态自检
 *   5. 序列化并严格解析 → 6. 写 .tmp → 7. 二进制 check → 8. rename 原子替换
 * 任一步失败，active_config.json 保持原样。
 */
export async function materializeConfig(
  settings: Parameters<typeof buildConfig>[0],
  active: Profile | null,
  enabled: Profile[],
  options: MaterializeOptions = {},
): Promise<BuildOutcome | BuildFailure> {
  const errors = validateBeforeBuild(settings, active)
  if (errors.length > 0) {
    return { ok: false, errors, warnings: [] }
  }

  // 端口实际占用探测：值冲突之外，还要拦下被其它进程占掉的端口，
  // 否则 sing-box 会在启动瞬间 FATAL 退出（比报错更难排查）。
  const portErrors: FieldError[] = []
  if (!options.portsHeldBySelf && !options.skipPortProbe) {
    const probeHost = settings.listenAddress === '0.0.0.0' ? '0.0.0.0' : settings.listenAddress
    const probes = await probeAppPorts(probeHost, settings.listenPort, settings.controlPort)
    for (const probe of probes) {
      if (probe.available) continue
      portErrors.push({
        path: probe.port === settings.listenPort ? 'settings.listenPort' : 'settings.controlPort',
        code: 'port_in_use',
        message: `端口 ${probe.port} 无法绑定：${probe.reason ?? '已被占用'}`,
      })
    }
  }
  if (portErrors.length > 0) {
    logger.error('config', `端口探测未通过: ${portErrors.map((e) => e.message).join('; ')}`)
    return { ok: false, errors: portErrors, warnings: [] }
  }

  const built = buildConfig(settings, active, enabled)
  const staticErrors = selfCheck(built.config)
  if (staticErrors.length > 0) {
    logger.error('config', `静态自检失败: ${staticErrors.map((e) => `${e.path}:${e.code}`).join(', ')}`)
    return { ok: false, errors: staticErrors, warnings: built.warnings }
  }

  // 注意：options.write 默认应为"落盘"，只有显式 false 才跳过写盘
  const shouldWrite = options.write !== false

  const text = toText(built.config)
  const { parsed, error: parseError } = parseStrictJson(text)
  if (parseError) {
    return {
      ok: false,
      errors: [{ path: 'config', code: 'invalid_json', message: `序列化结果无法被解析: ${parseError}` }],
      warnings: built.warnings,
    }
  }
  if (parsed === null) {
    return {
      ok: false,
      errors: [{ path: 'config', code: 'empty_config', message: '生成的配置为空' }],
      warnings: built.warnings,
    }
  }

  if (!shouldWrite) {
    return { ok: true, built, text, configPath: getRuntimePaths().activeConfigFile, updatedAt: Date.now(), warnings: built.warnings }
  }

  const paths = getRuntimePaths()
  const tmpFile = `${paths.activeConfigFile}.tmp`
  const warnings = [...built.warnings]

  try {
    writeFileSync(tmpFile, text, 'utf8')

    // 落盘后重新读取，确认磁盘内容与内存一致（防写入截断）
    const onDisk = readFileSync(tmpFile, 'utf8')
    if (onDisk !== text) {
      throw new Error('临时文件写入内容与预期不一致')
    }

    const check = await checkWithBinary(text)
    if (check.skipped) {
      warnings.push(`二进制校验已跳过：${check.detail}`)
      logger.warn('config', check.detail)
    } else if (!check.ok) {
      logger.error('config', `sing-box 校验未通过: ${check.detail}`)
      rmSync(tmpFile, { force: true })
      return {
        ok: false,
        errors: [{ path: 'config', code: 'binary_check_failed', message: check.detail }],
        warnings,
      }
    } else {
      logger.info('config', 'sing-box check 通过')
    }

    // 原子替换：同盘 rename，天然原子
    renameSync(tmpFile, paths.activeConfigFile)
    const updatedAt = statSync(paths.activeConfigFile).mtimeMs
    logger.info('config', `已原子替换 active_config.json（${text.length} 字节）`)

    return { ok: true, built, text, configPath: paths.activeConfigFile, updatedAt, warnings }
  } catch (err) {
    try {
      rmSync(tmpFile, { force: true })
    } catch {
      // 忽略
    }
    const message = err instanceof Error ? err.message : String(err)
    logger.error('config', `配置落盘失败: ${message}`)
    return {
      ok: false,
      errors: [{ path: 'config', code: 'write_failed', message }],
      warnings,
    }
  }
}

/** 读取已生效配置文件的元信息（供健康面板展示） */
export function activeConfigMeta(): { valid: boolean; updatedAt: number | null } {
  const { activeConfigFile } = getRuntimePaths()
  if (!existsSync(activeConfigFile)) return { valid: false, updatedAt: null }
  try {
    const text = readFileSync(activeConfigFile, 'utf8')
    const { parsed } = parseStrictJson(text)
    if (parsed === null || typeof parsed !== 'object') return { valid: false, updatedAt: statSync(activeConfigFile).mtimeMs }
    const errors = selfCheck(parsed as Record<string, unknown>)
    return { valid: errors.length === 0, updatedAt: statSync(activeConfigFile).mtimeMs }
  } catch {
    return { valid: false, updatedAt: null }
  }
}

export function toPreview(built: BuiltConfig, text: string, warnings: string[]): ConfigPreview {
  return {
    json: text,
    outboundTags: built.outboundTags,
    inboundTags: built.inboundTags,
    warnings,
    generatedAt: Date.now(),
  }
}
