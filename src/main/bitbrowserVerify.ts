/**
 * Phase 4 验证：BitBrowser 适配器与风控硬互锁门禁。
 *
 * 覆盖：
 * 1. 未绑定环境时拒绝启动
 * 2. Sidecar 未运行时拒绝启动
 * 3. 未体检时拒绝启动
 * 4. BLOCK 状态硬拦截（核心断言）
 * 5. WARN 状态需 forceWarn 二次确认
 * 6. PASS 状态放行，且向模拟服务发送正确的 127.0.0.1:<local_port> 载荷
 */
import type { AccountSlot, ComplianceStatus } from '@shared/domain'
import { bitbrowser } from './integrations/bitbrowser'
import { checkHealthGate, checkLaunchGate } from './ipcPhase4'
import { logger } from './logger'
import { startMockBitbrowser } from './mockBitbrowser'
import { settingsService } from './settingsService'
import { sidecar } from './sidecar'
import { newSlotId, saveSlot, deleteSlot, updateSlotHealth } from './storeSlot'
import { saveComplianceCheck } from './storeCompliance'
import { newResidentialId, saveResidential, deleteResidential } from './storeResidential'
import { getSlot } from './storeSlot'

function makeSlot(overrides: Partial<AccountSlot>): AccountSlot {
  return {
    id: overrides.id ?? newSlotId(),
    name: 'phase4-slot',
    residentialId: null,
    transitId: null,
    useTransit: false,
    targetCountry: 'US',
    localPort: 21555,
    enabled: true,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    bitbrowserId: 'bb-test-1',
    bitbrowserName: 'BB-Test',
    accountHandle: '@demo',
    notes: '',
    healthStatus: '',
    healthCheckedAt: null,
    platform: 'x',
    ...overrides,
  }
}

/** 写入一条体检记录并回写槽位状态，模拟体检完成 */
let healthSeq = 0
function seedHealth(slotId: string, status: ComplianceStatus, reasons: string[] = []): void {
  // checked_at 必须严格递增：同一毫秒内写入多条会让
  // ORDER BY checked_at DESC 取到旧记录，导致门禁读到过时状态。
  healthSeq += 1
  const checkedAt = Date.now() + healthSeq
  saveComplianceCheck({
    slotId,
    status,
    checkedAt,
    localPort: 21555,
    egressIp: '203.0.113.9',
    countryCode: 'US',
    countryName: 'US',
    asn: 'AS12345',
    asnName: 'Residential ISP',
    asnKind: status === 'BLOCK' ? 'hosting' : 'isp',
    isp: 'Residential ISP',
    expectedCountry: 'US',
    countryMatched: status !== 'BLOCK',
    probeTarget: 'https://www.tiktok.com',
    latencyMs: status === 'WARN' ? 320 : 88,
    packetLoss: 0,
    tunnelReachable: true,
    reasons,
    failedStage: status === 'BLOCK' ? 'ip-intel' : null,
  })
  updateSlotHealth(slotId, status, checkedAt)
}

export async function runBitbrowserCheck(): Promise<[string, boolean][]> {
  const checks: [string, boolean][] = []
  const mock = await startMockBitbrowser([
    { id: 'bb-test-1', name: 'BB-Test' },
    { id: 'bb-test-2', name: 'BB-Test-2' },
  ])
  logger.info('phase4', `模拟 BitBrowser 就绪：127.0.0.1:${mock.port}`)

  const settingsBefore = settingsService.get()
  const residId = newResidentialId()
  const slotIds: string[] = []

  try {
    saveResidential({
      id: residId,
      label: 'p4-resi',
      host: '127.0.0.1',
      port: 1,
      username: '',
      password: '',
      source: 'manual',
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })

    // ---- 1) 适配器：连接与列表 ----
    const status = await bitbrowser.testConnection({ port: mock.port })
    checks.push(['适配器探测连接成功', status.online === true])
    const profiles = await bitbrowser.fetchProfiles({ port: mock.port })
    checks.push(['适配器拉到 2 个环境', (profiles.data?.length ?? 0) === 2])

    // ---- 2) Sidecar 未运行 → 拒绝 ----
    const s1 = makeSlot({ residentialId: residId, bitbrowserId: 'bb-test-1', localPort: 21555 })
    saveSlot(s1)
    slotIds.push(s1.id)
    const gateDown = checkLaunchGate(s1.id, false)
    checks.push(['Sidecar 未运行时拒绝启动', gateDown.blocked === true && gateDown.code === 'sidecar_down'])

    // ---- 3) 未绑定环境 → 拒绝 ----
    // localPort 有唯一约束，两个槽位必须用不同端口
    const s2 = makeSlot({ residentialId: residId, bitbrowserId: null, name: 'unbound', localPort: 21556 })
    saveSlot(s2)
    slotIds.push(s2.id)
    const gateUnbound = checkHealthGate(s2.id, false)
    checks.push(['未绑定环境时拒绝启动', gateUnbound.blocked === true && gateUnbound.code === 'not_bound'])

    // ---- 4) 模拟代理同步载荷正确性 ----
    const synced = await bitbrowser.syncSlotProxy(s1, { port: mock.port })
    checks.push(['同步代理调用成功', synced.synced === true])
    const payload = mock.lastProxyUpdate
    checks.push([
      '代理载荷为 socks5 127.0.0.1:<local_port>',
      payload?.proxyType === 'socks5' && payload?.host === '127.0.0.1' && String(payload?.port) === String(s1.localPort),
    ])
    checks.push([
      '代理账密已清空',
      payload?.proxyUserName === '' && payload?.proxyPassword === '',
    ])
    const ids = payload?.ids
    checks.push([
      '代理载荷使用 ids 数组',
      Array.isArray(ids) && ids.length === 1 && ids[0] === s1.bitbrowserId,
    ])

    // ---- 5) 启动窗口载荷正确性 ----
    const launched = await bitbrowser.launchProfile(s1, { port: mock.port })
    checks.push(['调用启动窗口成功', launched.ok === true && mock.openCount === 1])
    checks.push(['启动载荷携带正确环境 id', mock.lastOpen?.id === 'bb-test-1'])

    const closed = await bitbrowser.closeProfile(s1, { port: mock.port })
    checks.push(['调用关闭窗口成功', closed.ok === true && mock.closeCount === 1])

    // ---- 6) 体检状态门禁（与 sidecar 运行态解耦，可独立验证）----
    // 未体检：拒绝
    const gateNoHealth = checkHealthGate(s1.id, false)
    checks.push(['未体检时拒绝启动', gateNoHealth.blocked === true && gateNoHealth.code === 'health_missing'])

    // BLOCK：硬拦截，即便 forceWarn 也不放行
    seedHealth(s1.id, 'BLOCK', ['出口为机房 IP'])
    checks.push(['BLOCK 状态已回写槽位', getSlot(s1.id)?.healthStatus === 'BLOCK'])
    const gateBlock = checkHealthGate(s1.id, false)
    checks.push(['BLOCK 状态硬拦截', gateBlock.blocked === true && gateBlock.code === 'health_block'])
    const gateBlockForced = checkHealthGate(s1.id, true)
    checks.push(['BLOCK 状态即使强制也不放行', gateBlockForced.blocked === true])

    // WARN：需 forceWarn 二次确认
    seedHealth(s1.id, 'WARN', ['平均延迟 320ms 超过阈值'])
    checks.push(['WARN 状态已回写槽位', getSlot(s1.id)?.healthStatus === 'WARN'])
    const gateWarn = checkHealthGate(s1.id, false)
    checks.push([
      'WARN 状态需二次确认',
      gateWarn.blocked === true && gateWarn.code === 'health_warn' && gateWarn.retryableWithForce === true,
    ])
    const gateWarnForced = checkHealthGate(s1.id, true)
    checks.push(['WARN + forceWarn 放行', gateWarnForced.blocked === false])

    // PASS：放行
    seedHealth(s1.id, 'PASS', [])
    checks.push(['PASS 状态已回写槽位', getSlot(s1.id)?.healthStatus === 'PASS'])
    const gatePass = checkHealthGate(s1.id, false)
    checks.push(['PASS 状态放行', gatePass.blocked === false])

    // 完整门禁：sidecar 未运行时，即使 PASS 也必须拒绝
    const gateFull = checkLaunchGate(s1.id, false)
    checks.push(['PASS 但 sidecar 未运行时仍拒绝', gateFull.blocked === true && gateFull.code === 'sidecar_down'])
  } finally {
    for (const id of slotIds) deleteSlot(id)
    deleteResidential(residId)
    settingsService.update({
      activeProfileId: settingsBefore.activeProfileId,
      listenAddress: settingsBefore.listenAddress,
      listenPort: settingsBefore.listenPort,
      controlPort: settingsBefore.controlPort,
      allowLan: settingsBefore.allowLan,
      bitbrowserPort: settingsBefore.bitbrowserPort,
    })
    await mock.close()
    sidecar.dispose()
  }

  return checks
}
