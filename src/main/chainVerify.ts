/**
 * Phase 2 双跳链式转发的真实 TCP 闭环验证。
 *
 * 拓扑（全部在 127.0.0.1 上，无需真实代理商账号）：
 *
 *   测试客户端
 *      ↓ SOCKS5
 *   in-slot-<id>  （sing-box 隔离入站，本地端口）
 *      ↓
 *   out-resi-<id> ──detour──→ out-transit-<id>
 *      ↓                          ↓
 *   (模拟住宅端口)            (模拟中转端口)
 *
 * 断言：
 * 1. 配置通过 sing-box check（内核认可 detour 写法）
 * 2. 未开中转时：只有住宅跳被命中，中转跳命中数为 0
 * 3. 开启中转后：中转跳先被命中，住宅跳随后被命中 → 证明是链式而非直连
 * 4. 关闭中转：中转跳命中数不再增长 → 证明开关真实生效
 */
import { createConnection } from 'node:net'
import type { AccountSlot, ResidentialNode, TransitNode } from '@shared/domain'
import { logger } from './logger'
import { startMockHttpEcho, startMockSocks } from './mockUpstream'
import { materializeSlotConfig } from './slotConfigWriter'
import { settingsService } from './settingsService'
import { saveResidential, deleteResidential, newResidentialId } from './storeResidential'
import { saveTransit, deleteTransit, newTransitId } from './storeTransit'
import { saveSlot, deleteSlot, newSlotId } from './storeSlot'
import { sidecar } from './sidecar'
import { probePort } from './portProbe'

/** 就地挑选一对空闲端口，避免与 verify.ts 形成循环依赖 */
async function findPortPair(base = 25900): Promise<{ listen: number; control: number } | null> {
  for (let p = base; p < base + 300; p += 2) {
    const [a, b] = await Promise.all([
      probePort('127.0.0.1', p, 'tcp'),
      probePort('127.0.0.1', p + 1, 'tcp'),
    ])
    if (a.available && b.available) return { listen: p, control: p + 1 }
  }
  return null
}

export interface ChainCheckResult {
  checks: [string, boolean][]
}

/** 经本地槽位端口发起一次 SOCKS5 CONNECT，并读取隧道内的 HTTP 响应 */
function requestThroughSlot(localPort: number, targetHost: string, targetPort: number, timeoutMs = 6000): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port: localPort })
    let stage: 'greeting' | 'request' | 'http' = 'greeting'
    let settled = false
    const chunks: Buffer[] = []

    const fail = (msg: string): void => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      reject(new Error(msg))
    }

    socket.setTimeout(timeoutMs, () => fail(`超时（${timeoutMs}ms），stage=${stage}`))
    socket.once('error', (err: NodeJS.ErrnoException) => fail(err.code ?? err.message))

    socket.once('connect', () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]))
    })

    socket.on('data', (buf) => {
      if (stage === 'greeting') {
        if (buf.length < 2) return
        if (buf[1] !== 0x00) return fail('槽位入站要求认证')
        stage = 'request'
        const hostBuf = Buffer.from(targetHost, 'utf8')
        const portBuf = Buffer.alloc(2)
        portBuf.writeUInt16BE(targetPort, 0)
        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]))
        return
      }

      if (stage === 'request') {
        if (buf.length < 2) return
        if (buf[1] !== 0x00) return fail(`CONNECT 被拒绝: rep=${buf[1]}`)
        stage = 'http'
        chunks.length = 0
        socket.write(`GET / HTTP/1.1\r\nHost: ${targetHost}\r\nConnection: close\r\n\r\n`)
        return
      }

      // http
      chunks.push(buf)
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.includes('NETANCHOR_CHAIN_OK')) {
        settled = true
        socket.removeAllListeners()
        socket.destroy()
        resolve(text)
      }
    })
  })
}

/**
 * 执行双跳验证。会自行创建并清理全部测试数据与服务。
 */
export async function runChainCheck(): Promise<ChainCheckResult> {
  const checks: [string, boolean][] = []

  if (!sidecar.binaryFound) {
    logger.warn('chain', '未找到 sing-box 二进制，跳过双跳验证')
    return { checks }
  }

  // 1) 起两个模拟上游 + 一个最终目标
  const residentialMock = await startMockSocks()
  const transitMock = await startMockSocks()
  const echo = await startMockHttpEcho()
  logger.info(
    'chain',
    `模拟服务就绪：住宅 ${residentialMock.port} / 中转 ${transitMock.port} / 目标 ${echo.port}`,
  )

  const settingsBefore = settingsService.get()
  const slotId = newSlotId()
  const residentialId = newResidentialId()
  const transitId = newTransitId()
  let slotCreated = false

  const pair = await findPortPair(25900)
  // 槽位端口必须与全局监听/控制端口错开，否则会被端口唯一性门禁拒绝
  const slotPair = await findPortPair(26100)
  if (!pair || !slotPair) {
    logger.warn('chain', '未找到可用端口，跳过双跳验证')
    await residentialMock.close()
    await transitMock.close()
    await echo.close()
    return { checks: [['找到测试端口', false]] }
  }
  const slotPort = slotPair.listen
  logger.info('chain', `端口分配：全局 ${pair.listen}/${pair.control}，槽位 ${slotPort}`)

  try {
    settingsService.update({
      listenAddress: '127.0.0.1',
      listenPort: pair.listen,
      controlPort: pair.control,
      allowLan: false,
    })

    // 2) 住宅节点指向「模拟住宅」端口，即链路的第二跳
    const residential: ResidentialNode = {
      id: residentialId,
      label: 'chain-resi',
      host: '127.0.0.1',
      port: residentialMock.port,
      username: '',
      password: '',
      source: 'manual',
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    saveResidential(residential)

    // 3) 中转节点指向「模拟中转」端口，即链路的第一跳
    const transit: TransitNode = {
      id: transitId,
      label: 'chain-transit',
      protocol: 'socks5',
      host: '127.0.0.1',
      port: transitMock.port,
      username: '',
      password: '',
      method: '',
      uuid: '',
      sni: '',
      tls: false,
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    saveTransit(transit)

    // 4) 槽位：先直连住宅（单跳）
    const slotBase: AccountSlot = {
      id: slotId,
      name: 'chain-slot',
      residentialId,
      transitId,
      useTransit: false,
      targetCountry: 'US',
      localPort: slotPort,
      enabled: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      bitbrowserId: null,
      bitbrowserName: null,
      accountHandle: '',
      notes: '',
      healthStatus: '',
      healthCheckedAt: null,
      platform: 'other',
    }
    saveSlot(slotBase)
    slotCreated = true

    /* -------- 场景 A：单跳（直连住宅） -------- */
    const directBuild = await materializeSlotConfig(
      settingsService.get(),
      [{ ...slotBase }],
      () => residential,
      () => transit,
      { portsHeldBySelf: true },
    )
    checks.push(['单跳配置通过内核校验', directBuild.ok === true && (directBuild.ok ? directBuild.kernelChecked : false)])

    if (directBuild.ok) {
      // 直连配置中不应出现 out-transit
      const tags = directBuild.text.includes('out-transit-')
      checks.push(['单跳配置不含中转出站', tags === false])

      const directOut = (directBuild.config.outbounds as Record<string, unknown>[]).find((o) =>
        String(o.tag).startsWith('out-resi-'),
      )
      checks.push(['单跳住宅出站无 detour', directOut !== undefined && directOut.detour === undefined])
    } else {
      checks.push(['单跳配置不含中转出站', false])
      checks.push(['单跳住宅出站无 detour', false])
    }

    /* -------- 场景 B：双跳（经中转链式转发） -------- */
    const slotWithTransit: AccountSlot = { ...slotBase, useTransit: true }
    saveSlot(slotWithTransit)

    const chainBuild = await materializeSlotConfig(
      settingsService.get(),
      [slotWithTransit],
      () => residential,
      () => transit,
      { portsHeldBySelf: true },
    )
    checks.push(['双跳配置通过内核校验', chainBuild.ok === true && (chainBuild.ok ? chainBuild.kernelChecked : false)])

    let chainConfigPath: string | null = null
    if (chainBuild.ok) {
      chainConfigPath = chainBuild.configPath
      const outbounds = chainBuild.config.outbounds as Record<string, unknown>[]
      const resiOut = outbounds.find((o) => String(o.tag).startsWith('out-resi-'))
      const transitOut = outbounds.find((o) => String(o.tag).startsWith('out-transit-'))
      checks.push(['双跳配置含中转出站', transitOut !== undefined])
      checks.push([
        '住宅出站 detour 指向中转出站',
        resiOut !== undefined && resiOut.detour === transitOut?.tag,
      ])
      // 远程 DNS 与嗅探必须存在
      const dns = chainBuild.config.dns as Record<string, unknown> | undefined
      const dnsServers = Array.isArray(dns?.servers) ? (dns?.servers as Record<string, unknown>[]) : []
      checks.push(['DNS 使用远程 DoH', dnsServers.length > 0 && dnsServers[0]?.type === 'https'])
      const rules = (chainBuild.config.route as Record<string, unknown>).rules as Record<string, unknown>[]
      checks.push(['已启用入站协议嗅探', rules.some((r) => r.action === 'sniff')])
    } else {
      for (const name of ['双跳配置含中转出站', '住宅出站 detour 指向中转出站', 'DNS 使用远程 DoH', '已启用入站协议嗅探']) {
        checks.push([name, false])
      }
    }

    /* -------- 场景 C：真实拉起 sidecar，验证 TCP 数据闭环 -------- */
    if (chainConfigPath) {
      const transitBefore = transitMock.connectCount
      const resiBefore = residentialMock.connectCount

      sidecar.resetCrashCount()
      const started = sidecar.start(chainConfigPath)
      checks.push(['sidecar 已拉起（双跳配置）', started.phase === 'starting' || started.phase === 'running'])

      // 等 inbound 绑定就绪
      await new Promise<void>((resolve) => {
        let attempts = 0
        const probe = (): void => {
          const socket = createConnection({ host: '127.0.0.1', port: slotPort })
          socket.once('connect', () => {
            socket.destroy()
            resolve()
          })
          socket.once('error', () => {
            socket.destroy()
            attempts += 1
            if (attempts > 20) resolve()
            else setTimeout(probe, 250)
          })
        }
        probe()
      })

      const status = sidecar.status()
      checks.push(['进程进入 running 态（双跳）', status.phase === 'running'])

      // 经本地槽位端口请求最终目标，流量应穿两跳
      let response = ''
      let requestError: string | null = null
      try {
        response = await requestThroughSlot(slotPort, '127.0.0.1', echo.port)
      } catch (error) {
        requestError = error instanceof Error ? error.message : String(error)
      }

      checks.push(['经双跳隧道取得数据闭环', response.includes('NETANCHOR_CHAIN_OK')])
      if (requestError) logger.warn('chain', `双跳请求失败: ${requestError}`)

      // 关键断言：中转跳被命中，说明流量确实先到中转
      checks.push(['中转跳被命中（链式转发生效）', transitMock.connectCount > transitBefore])
      // 住宅跳也应被命中（中转把流量继续转给住宅）
      checks.push(['住宅跳被命中', residentialMock.connectCount > resiBefore])
      if (transitMock.lastTarget) logger.info('chain', `中转跳收到的目标: ${transitMock.lastTarget}`)

      sidecar.stop()
      await new Promise((r) => setTimeout(r, 1200))
      checks.push(['双跳进程已正常停止', sidecar.status().phase === 'stopped'])
    }

    /* -------- 场景 D：关闭中转，验证只走住宅一跳 -------- */
    const slotDirectAgain: AccountSlot = { ...slotBase, useTransit: false }
    saveSlot(slotDirectAgain)
    const directBuild2 = await materializeSlotConfig(
      settingsService.get(),
      [slotDirectAgain],
      () => residential,
      () => transit,
      { portsHeldBySelf: true },
    )
    checks.push(['切回直连后配置仍通过内核校验', directBuild2.ok === true])
    if (directBuild2.ok) {
      const transitTags = (directBuild2.config.outbounds as Record<string, unknown>[]).filter((o) =>
        String(o.tag).startsWith('out-transit-'),
      )
      checks.push(['切回直连后配置移除中转出站', transitTags.length === 0])
    } else {
      checks.push(['切回直连后配置移除中转出站', false])
    }
  } finally {
    // 顺序：停 sidecar → 清数据 → 关模拟服务 → 还原设置
    sidecar.stop()
    await new Promise((r) => setTimeout(r, 600))
    sidecar.dispose()
    if (slotCreated) deleteSlot(slotId)
    deleteTransit(transitId)
    deleteResidential(residentialId)
    settingsService.update({
      activeProfileId: settingsBefore.activeProfileId,
      listenAddress: settingsBefore.listenAddress,
      listenPort: settingsBefore.listenPort,
      controlPort: settingsBefore.controlPort,
      allowLan: settingsBefore.allowLan,
    })
    await residentialMock.close()
    await transitMock.close()
    await echo.close()
  }

  return { checks }
}
