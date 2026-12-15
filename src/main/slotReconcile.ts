/**
 * 槽位变更后的自动闭环：先原子重写 active_config.json，再按需重启 sidecar，
 * 最后把已绑定槽位的本地 SOCKS 端口下发给比特浏览器。
 * 配置或代理失败不回滚数据库，调用方负责把原因展示出来。
 */
import type { AccountSlot } from '@shared/domain'
import type { SlotConfigApplyResult, SlotReconcileReport } from '@shared/ipc'
import type { FieldError } from '@shared/validate'
import { materializeConfig } from './configWriter'
import { scheduleEnabledHealthRefresh } from './healthRefresh'
import { bitbrowser } from './integrations/bitbrowser'
import { logger } from './logger'
import { profileService } from './profileService'
import { settingsService } from './settingsService'
import { sidecar } from './sidecar'
import { materializeSlotConfig } from './slotConfigWriter'
import { getProfile, listProfiles } from './store'
import { getResidential } from './storeResidential'
import { listSlots } from './storeSlot'
import { getTransit } from './storeTransit'

export async function applyActiveSlotConfig(): Promise<
  { ok: true; data: SlotConfigApplyResult } | { ok: false; errors: FieldError[] }
> {
  const settings = settingsService.get()
  const slots = listSlots()
  const wasRunning = sidecar.status().phase === 'running'

  const outcome = await materializeSlotConfig(settings, slots, getResidential, getTransit, {
    // sidecar 运行中时槽位端口和控制端口被自身持有，跳过占用探测
    portsHeldBySelf: wasRunning,
  })
  if (!outcome.ok) return { ok: false, errors: outcome.errors }

  if (wasRunning) {
    sidecar.resetCrashCount()
    const restartedAt = Date.now()
    sidecar.restart(outcome.configPath)
    scheduleEnabledHealthRefresh(restartedAt)
  }

  const twoHopCount = Object.values(outcome.hopsBySlot).filter((hops) => hops === 2).length
  logger.info('slotConfig', `配置已应用：${Object.keys(outcome.hopsBySlot).length} 槽位，${twoHopCount} 双跳`)

  return {
    ok: true,
    data: {
      slotCount: Object.keys(outcome.hopsBySlot).length,
      twoHopCount,
      configPath: outcome.configPath,
      configUpdatedAt: outcome.updatedAt,
      kernelChecked: outcome.kernelChecked,
      sidecarRestarted: wasRunning,
      sidecar: sidecar.status(),
      warnings: outcome.warnings,
    },
  }
}

export async function reconcileAfterSlotChange(proxyTargets: AccountSlot[]): Promise<SlotReconcileReport> {
  // 第一次写入槽位时也要有激活档案，避免之后的档案模式启动被门禁拦住
  profileService.ensureBaselineProfile()
  const applied = await applyActiveSlotConfig()
  if (!applied.ok) {
    const message = applied.errors[0]?.message ?? '配置重载失败'
    logger.error('slotReconcile', message)
    return {
      configApplied: false,
      sidecarRestarted: false,
      kernelChecked: false,
      warnings: applied.errors.map((error) => error.message),
      configError: message,
      proxy: [],
    }
  }

  const port = settingsService.get().bitbrowserPort
  const proxy: SlotReconcileReport['proxy'] = []
  for (const slot of proxyTargets) {
    if (!slot.bitbrowserId) continue
    const synced = await bitbrowser.syncSlotProxy(slot, { port })
    proxy.push({ slotId: slot.id, synced: synced.synced, detail: synced.detail })
    if (!synced.synced) logger.warn('slotReconcile', `代理下发失败（${slot.name}）: ${synced.detail}`)
  }

  return {
    configApplied: true,
    sidecarRestarted: applied.data.sidecarRestarted,
    kernelChecked: applied.data.kernelChecked,
    warnings: applied.data.warnings,
    configError: null,
    proxy,
  }
}

/**
 * 有槽位就走槽位隔离配置；没有槽位才退回档案配置。
 * 两种路径都会先补上默认档案，因此不会再出现「尚未选择激活的配置档案」。
 */
export async function prepareRuntimeConfig(
  portsHeldBySelf: boolean,
): Promise<{ ok: true; configPath: string } | { ok: false; errors: FieldError[] }> {
  profileService.ensureBaselineProfile()
  const settings = settingsService.get()
  const slots = listSlots()
  if (slots.length > 0) {
    const outcome = await materializeSlotConfig(settings, slots, getResidential, getTransit, { portsHeldBySelf })
    if (!outcome.ok) return { ok: false, errors: outcome.errors }
    return { ok: true, configPath: outcome.configPath }
  }

  const active = settings.activeProfileId ? getProfile(settings.activeProfileId) : null
  const enabled = listProfiles().filter((profile) => profile.enabled)
  const outcome = await materializeConfig(settings, active, enabled, { portsHeldBySelf })
  if (!outcome.ok) return { ok: false, errors: outcome.errors }
  return { ok: true, configPath: outcome.configPath }
}
