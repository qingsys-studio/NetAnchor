/**
 * 槽位配置的原子落盘器。
 *
 * 复用 Phase 1 已验证的落盘纪律：
 *   参数校验 → 端口探测 → 构建 → 结构自检 → 严格解析
 *   → 写 .tmp → sing-box check -c → rename 原子替换
 * 任一步失败，active_config.json 保持原样。
 */
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { AccountSlot, AppSettings, ResidentialNode, TransitNode } from '@shared/domain'
import type { FieldError } from '@shared/validate'
import { checkWithBinary, parseStrictJson } from './configWriter'
import { buildSlotConfig, selfCheckSlotConfig, validateSlots, type SlotBundle } from './slotConfigBuilder'
import { logger } from './logger'
import { getRuntimePaths } from './paths'
import { probePort } from './portProbe'
import type { BuiltConfig } from './configBuilder'

export interface SlotBuildOutcome {
  ok: true
  config: Record<string, unknown>
  text: string
  configPath: string
  updatedAt: number
  hopsBySlot: Record<string, number>
  warnings: string[]
  /** 是否真正执行了内核 check（二进制缺失时为 false） */
  kernelChecked: boolean
}

export interface SlotBuildFailure {
  ok: false
  errors: FieldError[]
  warnings: string[]
}

export interface SlotMaterializeOptions {
  write?: boolean
  /** 槽位正在运行时跳过端口探测（端口被自身持有） */
  portsHeldBySelf?: boolean
  skipPortProbe?: boolean
}

/** 收集启用槽位对应的节点实体，构成编译输入 */
export function collectBundles(
  slots: AccountSlot[],
  resolveResidential: (id: string) => ResidentialNode | null,
  resolveTransit: (id: string) => TransitNode | null,
): SlotBundle[] {
  const bundles: SlotBundle[] = []
  for (const slot of slots) {
    if (!slot.enabled) continue
    const residential = slot.residentialId ? resolveResidential(slot.residentialId) : null
    if (!residential) continue
    const transit = slot.useTransit && slot.transitId ? resolveTransit(slot.transitId) : null
    bundles.push({ slot, residential, transit })
  }
  return bundles
}

export async function materializeSlotConfig(
  settings: AppSettings,
  slots: AccountSlot[],
  resolveResidential: (id: string) => ResidentialNode | null,
  resolveTransit: (id: string) => TransitNode | null,
  options: SlotMaterializeOptions = {},
): Promise<SlotBuildOutcome | SlotBuildFailure> {
  const bundles = collectBundles(slots, resolveResidential, resolveTransit)

  // 1) 硬门禁：端口唯一、节点绑定、地址格式
  const errors = validateSlots(settings, bundles)
  if (errors.length > 0) {
    return { ok: false, errors, warnings: [] }
  }

  // 2) 端口实际占用探测（槽位端口 + 控制端口）
  if (!options.portsHeldBySelf && !options.skipPortProbe) {
    const portErrors: FieldError[] = []
    for (const bundle of bundles) {
      const probe = await probePort('127.0.0.1', bundle.slot.localPort, 'tcp')
      if (!probe.available) {
        portErrors.push({
          path: `slot[${bundle.slot.name}].localPort`,
          code: 'port_in_use',
          message: `槽位「${bundle.slot.name}」端口 ${bundle.slot.localPort} 无法绑定：${probe.reason ?? '已被占用'}`,
        })
      }
    }
    const controlProbe = await probePort(
      settings.listenAddress === '0.0.0.0' ? '127.0.0.1' : settings.listenAddress,
      settings.controlPort,
      'tcp',
    )
    if (!controlProbe.available) {
      portErrors.push({
        path: 'settings.controlPort',
        code: 'port_in_use',
        message: `控制端口 ${settings.controlPort} 无法绑定：${controlProbe.reason ?? '已被占用'}`,
      })
    }
    if (portErrors.length > 0) {
      logger.error('slotConfig', `端口探测未通过: ${portErrors.map((e) => e.message).join('; ')}`)
      return { ok: false, errors: portErrors, warnings: [] }
    }
  }

  // 3) 构建 + 静态自检（含 detour 引用完整性）
  const built = buildSlotConfig(settings, bundles)
  const staticErrors = selfCheckSlotConfig(built.config)
  if (staticErrors.length > 0) {
    logger.error('slotConfig', `静态自检失败: ${staticErrors.map((e) => `${e.path}:${e.code}`).join(', ')}`)
    return { ok: false, errors: staticErrors, warnings: built.warnings }
  }

  const text = `${JSON.stringify(built.config, null, 2)}\n`

  // 4) 严格序列化校验
  const { parsed, error: parseError } = parseStrictJson(text)
  if (parseError || parsed === null) {
    return {
      ok: false,
      errors: [{ path: 'config', code: 'invalid_json', message: `序列化结果无法解析: ${parseError ?? '空配置'}` }],
      warnings: built.warnings,
    }
  }

  const paths = getRuntimePaths()
  const shouldWrite = options.write !== false
  if (!shouldWrite) {
    return {
      ok: true,
      config: built.config,
      text,
      configPath: paths.activeConfigFile,
      updatedAt: Date.now(),
      hopsBySlot: built.hopsBySlot,
      warnings: built.warnings,
      kernelChecked: false,
    }
  }

  const tmpFile = `${paths.activeConfigFile}.tmp`
  const warnings = [...built.warnings]

  try {
    writeFileSync(tmpFile, text, 'utf8')

    // 回读校验，防止写入截断
    if (readFileSync(tmpFile, 'utf8') !== text) {
      throw new Error('临时文件写入内容与预期不一致')
    }

    // 5) 内核级校验：sing-box check -c <temp_file>
    const check = await checkWithBinary(text)
    let kernelChecked = false
    if (check.skipped) {
      warnings.push(`内核校验已跳过：${check.detail}`)
      logger.warn('slotConfig', check.detail)
    } else if (!check.ok) {
      logger.error('slotConfig', `sing-box check 未通过: ${check.detail}`)
      rmSync(tmpFile, { force: true })
      return {
        ok: false,
        errors: [{ path: 'config', code: 'kernel_check_failed', message: check.detail }],
        warnings,
      }
    } else {
      kernelChecked = true
      logger.info('slotConfig', 'sing-box check 通过（链式 detour 配置）')
    }

    // 6) 原子替换
    renameSync(tmpFile, paths.activeConfigFile)
    const updatedAt = statSync(paths.activeConfigFile).mtimeMs
    const hopSummary = Object.values(built.hopsBySlot)
    const twoHop = hopSummary.filter((h) => h === 2).length
    logger.info(
      'slotConfig',
      `已原子替换 active_config.json（${bundles.length} 槽位，${twoHop} 个双跳，${text.length} 字节）`,
    )

    return {
      ok: true,
      config: built.config,
      text,
      configPath: paths.activeConfigFile,
      updatedAt,
      hopsBySlot: built.hopsBySlot,
      warnings,
      kernelChecked,
    }
  } catch (err) {
    try {
      rmSync(tmpFile, { force: true })
    } catch {
      // 忽略
    }
    const message = err instanceof Error ? err.message : String(err)
    logger.error('slotConfig', `槽位配置落盘失败: ${message}`)
    return { ok: false, errors: [{ path: 'config', code: 'write_failed', message }], warnings }
  }
}

/** 读取已生效配置并检查其 detour 链完整性 */
export function activeSlotConfigMeta(): { slotCount: number; twoHopCount: number; valid: boolean } {
  const { activeConfigFile } = getRuntimePaths()
  if (!existsSync(activeConfigFile)) return { slotCount: 0, twoHopCount: 0, valid: false }
  try {
    const { parsed } = parseStrictJson(readFileSync(activeConfigFile, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return { slotCount: 0, twoHopCount: 0, valid: false }
    const cfg = parsed as Record<string, unknown>
    const outbounds = Array.isArray(cfg.outbounds) ? (cfg.outbounds as Record<string, unknown>[]) : []
    const inbounds = Array.isArray(cfg.inbounds) ? (cfg.inbounds as Record<string, unknown>[]) : []
    const twoHop = outbounds.filter((o) => typeof o.detour === 'string' && String(o.tag).startsWith('out-resi-')).length
    return {
      slotCount: inbounds.filter((i) => String(i.tag).startsWith('in-slot-')).length,
      twoHopCount: twoHop,
      valid: selfCheckSlotConfig(cfg).length === 0,
    }
  } catch {
    return { slotCount: 0, twoHopCount: 0, valid: false }
  }
}

export type { BuiltConfig }
