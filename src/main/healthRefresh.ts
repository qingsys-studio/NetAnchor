/**
 * 出口体检的后台刷新。
 * 只在 sidecar 已经进入本次运行后执行，避免内核没起来时把槽位写成 BLOCK。
 */
import { connect } from 'node:net'
import type { AccountSlot, ComplianceCheck } from '@shared/domain'
import { runComplianceCheck } from './complianceService'
import { logger } from './logger'
import { sidecar } from './sidecar'
import { slotService } from './slotService'
import { getResidential } from './storeResidential'
import { listSlots, updateSlotHealth } from './storeSlot'
import { getTransit } from './storeTransit'

/** 超过这个时间就视为体检过期，启动前要重跑 */
export const HEALTH_FRESH_MS = 10 * 60 * 1000

export function healthIsStale(slot: Pick<AccountSlot, 'healthStatus' | 'healthCheckedAt'>): boolean {
  if (!slot.healthStatus || slot.healthCheckedAt === null) return true
  return Date.now() - slot.healthCheckedAt >= HEALTH_FRESH_MS
}

const jobs = new Map<string, Promise<ComplianceCheck | null>>()

export function refreshSlotHealth(slotId: string): Promise<ComplianceCheck | null> {
  const existing = jobs.get(slotId)
  if (existing) return existing
  const job = runOne(slotId).finally(() => {
    if (jobs.get(slotId) === job) jobs.delete(slotId)
  })
  jobs.set(slotId, job)
  return job
}

async function runOne(slotId: string): Promise<ComplianceCheck | null> {
  const slot = slotService.get(slotId)
  if (!slot) return null
  if (sidecar.status().phase !== 'running') return null
  const residential = slot.residentialId ? getResidential(slot.residentialId) : null
  const transit = slot.transitId ? getTransit(slot.transitId) : null
  const result = await runComplianceCheck({ slot, residential, transit })
  updateSlotHealth(slot.id, result.check.status, result.check.checkedAt)
  return result.check
}

let generation = 0

/** 不阻塞启动/重载。notBefore 用来对齐这次进程的 startedAt。 */
export function scheduleEnabledHealthRefresh(notBefore = Date.now()): void {
  const gen = ++generation
  void (async () => {
    const running = await sidecar.waitForRunning(notBefore, 20000)
    if (!running || gen !== generation) return
    await delay(600)
    if (gen !== generation || sidecar.status().phase !== 'running') return
    const slots = listSlots().filter((slot) => slot.enabled)
    logger.info('health', `后台刷新 ${slots.length} 个已启用槽位的体检状态`)
    for (const slot of slots) {
      if (gen !== generation) return
      // 端口还没听就体检会把槽位写成 BLOCK，下一轮启动会被当成有效拦截
      const up = await waitLocalPort(slot.localPort, 8000)
      if (!up) {
        logger.warn('health', `槽位 ${slot.name} 端口 ${slot.localPort} 未监听，跳过体检`)
        continue
      }
      try {
        await refreshSlotHealth(slot.id)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        logger.error('health', `槽位 ${slot.name} 体检失败: ${message}`)
      }
    }
  })()
}

export function waitLocalPort(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  return (async () => {
    while (Date.now() < deadline) {
      if (await probeOnce(port)) return true
      await delay(200)
    }
    return false
  })()
}

function probeOnce(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    const finish = (ok: boolean): void => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(400)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    if (typeof timer.unref === 'function') timer.unref()
  })
}
