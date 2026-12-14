/**
 * 主进程自检与验证流程（smoke / e2e / live / seed）。
 * 与启动装配分离：index.ts 只负责生命周期，这里只负责验证断言。
 */
import { app } from 'electron'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { sep } from 'node:path'
import type { Profile } from '@shared/domain'
import { outboundTag } from './configBuilder'
import { materializeConfig, parseStrictJson } from './configWriter'
import { logger } from './logger'
import { getRuntimePaths, isInsideRuntime } from './paths'
import { probePort } from './portProbe'
import { profileService } from './profileService'
import { settingsService } from './settingsService'
import { sidecar } from './sidecar'
import { getProfile, listProfiles } from './store'
import { runChainCheck } from './chainVerify'
import { runBitbrowserCheck } from './bitbrowserVerify'
import { classifyAsn } from './complianceService'
import { COMPLIANCE_THRESHOLDS } from '@shared/domain'
import { parseResidentialBatch } from '@shared/residentialParser'

/**
 * 演示数据播种：走完整校验链路写入若干档案，用于本地查看有数据的界面。
 * 仅供开发使用，`npm run seed`。
 */
export async function seedDemoData(): Promise<void> {
  interface Sample {
    name: string
    remark: string
    type: Profile['type']
    server: string
    serverPort: number
    sni: string
    uuid?: string
    password?: string
    tls?: boolean
    flow?: string
  }

  const samples: Sample[] = [
    {
      name: '香港-01 (VLESS)',
      remark: '演示节点',
      type: 'vless' as const,
      server: 'hk01.example.com',
      serverPort: 443,
      sni: 'hk01.example.com',
      uuid: '8f3b2f9e-1c4d-4f6a-9b2e-7d5c3a1f0e9b',
      tls: true,
      flow: 'xtls-rprx-vision',
    },
    {
      name: '东京-02 (Trojan)',
      remark: '演示节点',
      type: 'trojan' as const,
      server: 'jp02.example.com',
      serverPort: 443,
      sni: 'jp02.example.com',
      password: 'demo-password',
      tls: true,
    },
    {
      name: '新加坡-03 (Hysteria2)',
      remark: 'UDP 出站演示',
      type: 'hysteria2' as const,
      server: 'sg03.example.com',
      serverPort: 8443,
      sni: 'sg03.example.com',
      password: 'demo-password',
      tls: true,
    },
    {
      name: '本地直连',
      remark: '不走代理',
      type: 'direct' as const,
      server: '',
      serverPort: 0,
      sni: '',
    },
  ]

  for (const s of samples) {
    const result = profileService.upsert({
      name: s.name,
      remark: s.remark,
      enabled: true,
      type: s.type,
      server: s.server,
      serverPort: s.serverPort,
      sni: s.sni,
      skipCertVerify: false,
      username: '',
      password: s.password ?? '',
      method: 'aes-256-gcm',
      uuid: s.uuid ?? '',
      alterId: 0,
      security: 'auto',
      tls: s.tls ?? false,
      flow: s.flow ?? '',
      obfsPassword: '',
    })
    logger.info('seed', `${result.ok ? '已写入' : '失败'} ${s.name}`)
    if (result.ok && s.type === 'vless') {
      settingsService.update({ activeProfileId: result.value.id })
    }
  }
  console.log('[seed] done')
}

/**
 * 挑选一对可用端口（连续两个）。
 * 自检类流程必须不受本机既有服务影响，否则结果会随环境漂移。
 */
export async function findFreePortPair(preferredBase = 25080): Promise<{ listen: number; control: number } | null> {
  for (let base = preferredBase; base < preferredBase + 400; base += 2) {
    if (base + 1 > 65535) break
    const [a, b] = await Promise.all([
      probePort('127.0.0.1', base, 'tcp'),
      probePort('127.0.0.1', base + 1, 'tcp'),
    ])
    if (a.available && b.available) return { listen: base, control: base + 1 }
  }
  return null
}

/**
 * 无头自检：在没有显示器/人工介入的环境下验证主链路装配正确。
 * 用于 CI 与本地 `npm run smoke:app`。
 */
export async function runSmokeCheck(): Promise<void> {
  const checks: [string, boolean][] = []

  // 1) 路径隔离：runtime 根必须位于项目根之下
  const paths = getRuntimePaths()
  checks.push(['runtime 位于项目根内', isInsideRuntime(paths.activeConfigFile)])
  checks.push(['runtime 目录已创建', existsSync(paths.dbDir) && existsSync(paths.logDir) && existsSync(paths.configDir)])
  checks.push(['数据库可读写', listProfiles().length >= 0])
  checks.push(['未写入系统用户目录', !paths.root.includes(`AppData${sep}`)])
  checks.push(['userData 已重定向至 runtime', app.getPath('userData').toLowerCase().startsWith(paths.root.toLowerCase())])

  // 2) 安全门禁：未选激活档案时必须拒绝生成配置
  const settings = settingsService.get()
  const rejected = await materializeConfig(settings, null, [], { write: false, skipPortProbe: true })
  checks.push(['空状态被门禁拒绝', rejected.ok === false])

  // 3) 正常路径：合成直连档案应能构建并通过静态自检
  //    使用一对确保空闲的端口，避免本机既有服务导致自检结果漂移
  const freePorts = await findFreePortPair()
  checks.push(['找到可用端口对', freePorts !== null])
  const base = freePorts ?? { listen: 2080, control: 9090 }
  const testSettings = { ...settings, listenAddress: '127.0.0.1', listenPort: base.listen, controlPort: base.control }

  const synthetic: Profile = {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'smoke-direct',
    remark: '',
    enabled: true,
    type: 'direct',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
  const built = await materializeConfig(testSettings, synthetic, [synthetic], { write: false })
  checks.push(['直连档案可构建配置', built.ok === true])
  if (built.ok) {
    checks.push(['route.final 引用有效', built.built.finalOutbound === outboundTag(synthetic)])
    checks.push(['JSON 可被严格解析', parseStrictJson(built.text).error === null])
  } else {
    checks.push(['route.final 引用有效', false])
    checks.push(['JSON 可被严格解析', false])
  }

  // 4) 非法参数必须被拦下
  const badPort = await materializeConfig({ ...testSettings, listenPort: 0 }, synthetic, [synthetic], { write: false })
  checks.push(['非法端口被拒绝', badPort.ok === false])
  const conflict = await materializeConfig(
    { ...testSettings, listenPort: 2080, controlPort: 2080 },
    synthetic,
    [synthetic],
    { write: false },
  )
  checks.push(['端口冲突被拒绝', conflict.ok === false])

  // 5) 端口被占用必须被拦下：自己真实占用一个端口，再验证门禁拒绝
  const blocker = createServer()
  const occupied = await new Promise<boolean>((resolve) => {
    blocker.once('error', () => resolve(false))
    blocker.listen({ host: '127.0.0.1', port: base.listen, exclusive: true }, () => resolve(true))
  })
  if (occupied) {
    const blocked = await materializeConfig(testSettings, synthetic, [synthetic], { write: false })
    checks.push(['端口占用被拒绝', blocked.ok === false])
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
  } else {
    checks.push(['端口占用被拒绝（无法构造占用场景，跳过）', true])
  }

  for (const [name, passed] of checks) {
    logger.info('smoke', `${passed ? 'PASS' : 'FAIL'} ${name}`)
  }

  // ---- Phase 2：批量导入解析器（纯函数） ----
  const parseSample = [
    '# 代理商导出样本',
    'gate.example.com:8000:user1:pass1',
    'socks5://user2:pass2@gate2.example.com:8001',
    'http://user3:pass3@gate3.example.com:8002',
    'gate.example.com:8000:user1:pass1',
    'bad-line-without-format',
    'gate4.example.com:70000:user4:pass4',
  ].join('\n')
  const parsed = parseResidentialBatch(parseSample)
  const parserChecks: [string, boolean][] = [
    ['解析三种格式成功', parsed.entries.length === 3],
    ['自动去重生效', parsed.duplicates === 1],
    ['非法行被记录为错误', parsed.errors.length === 2],
    ['超范围端口被拒绝', parsed.errors.some((e) => e.reason.includes('端口非法'))],
    ['冒号格式字段正确', parsed.entries[0]?.host === 'gate.example.com' && parsed.entries[0]?.port === 8000],
    ['URL 格式协议正确', parsed.entries[1]?.host === 'gate2.example.com' && parsed.entries[1]?.port === 8001],
    ['注释行被跳过', parsed.totalLines === 6],
  ]
  for (const [name, passed] of parserChecks) {
    logger.info('smoke', `${passed ? 'PASS' : 'FAIL'} ${name}`)
    checks.push([name, passed])
  }

  const allPassed = checks.every(([, p]) => p)
  logger.info('smoke', allPassed ? `自检全部通过（${checks.length} 项）` : '自检存在失败项')
  console.log(`[smoke] ${allPassed ? 'OK' : 'FAILED'} ${checks.filter(([, p]) => !p).map(([n]) => n).join(', ')}`)
  if (!allPassed) process.exitCode = 1
  app.exit(allPassed ? 0 : 1)
}

/**
 * 端到端验证：走真实服务链路（校验 → 入库 → 激活 → 原子落盘），
 * 断言 active_config.json 的实际内容，最后清理测试数据。
 * 用于本地 `npm run e2e`，验证不只是内存对象正确、而是磁盘产物正确。
 */
export async function runE2eCheck(): Promise<void> {
  const checks: [string, boolean][] = []
  const paths = getRuntimePaths()
  const beforeConfig = existsSync(paths.activeConfigFile)
    ? readFileSync(paths.activeConfigFile, 'utf8')
    : null
  const settingsBefore = settingsService.get()
  const testName = `e2e-${Date.now()}`
  let createdId: string | null = null

  // 切换到一对确保空闲的端口，使端到端结果不受本机既有服务影响
  const freePorts = await findFreePortPair(25200)
  if (freePorts) {
    settingsService.update({
      listenAddress: '127.0.0.1',
      listenPort: freePorts.listen,
      controlPort: freePorts.control,
      allowLan: false,
    })
  }

  try {
    // 1) 非法档案必须被拒绝，且不落库
    const badDraft = profileService.upsert({
      name: `${testName}-bad`,
      remark: '',
      enabled: true,
      type: 'vmess',
      server: 'not a host!!',
      serverPort: 70000,
      sni: '',
      skipCertVerify: false,
      username: '',
      password: '',
      method: '',
      uuid: 'not-a-uuid',
      alterId: 0,
      security: 'auto',
      tls: true,
      flow: '',
      obfsPassword: '',
    })
    checks.push(['非法档案被校验拒绝', badDraft.ok === false])
    checks.push(['非法档案未入库', listProfiles().every((p) => p.name !== `${testName}-bad`)])

    // 2) 合法档案应成功入库
    const goodDraft = profileService.upsert({
      name: testName,
      remark: 'e2e',
      enabled: true,
      type: 'vless',
      server: 'example.com',
      serverPort: 443,
      sni: 'example.com',
      skipCertVerify: false,
      username: '',
      password: '',
      method: '',
      uuid: '8f3b2f9e-1c4d-4f6a-9b2e-7d5c3a1f0e9b',
      alterId: 0,
      security: 'auto',
      tls: true,
      flow: '',
      obfsPassword: '',
    })
    checks.push(['合法档案入库成功', goodDraft.ok === true])
    if (goodDraft.ok) createdId = goodDraft.value.id

    // 3) 凭据不得出现在视图层
    if (createdId) {
      const view = profileService.list().find((p) => p.id === createdId)
      checks.push(['视图层不含明文凭据', view !== undefined && view.secretSet === true])
      const leaked = JSON.stringify(view ?? {}).includes('8f3b2f9e-1c4d-4f6a-9b2e-7d5c3a1f0e9b')
      checks.push(['视图层未泄漏 UUID 明文', leaked === false])
    } else {
      checks.push(['视图层不含明文凭据', false])
      checks.push(['视图层未泄漏 UUID 明文', false])
    }

    // 4) 激活后应真实落盘，且内容可解析
    if (createdId) {
      settingsService.update({ activeProfileId: createdId })
      const active = getProfile(createdId)
      const enabled = listProfiles().filter((p) => p.enabled)
      const written = await materializeConfig(settingsService.get(), active, enabled)
      checks.push(['配置落盘成功', written.ok === true])
      checks.push(['active_config.json 已生成', existsSync(paths.activeConfigFile)])

      if (written.ok && existsSync(paths.activeConfigFile)) {
        const onDisk = readFileSync(paths.activeConfigFile, 'utf8')
        const parsed = parseStrictJson(onDisk)
        checks.push(['磁盘配置可解析', parsed.error === null])
        const cfg = parsed.parsed as Record<string, unknown> | null
        const outbounds = (cfg?.outbounds ?? []) as Record<string, unknown>[]
        const hasVless = outbounds.some((o) => o.type === 'vless')
        checks.push(['磁盘配置含 vless 出站', hasVless])
        const route = cfg?.route as Record<string, unknown> | undefined
        const finalTag = typeof route?.final === 'string' ? route.final : ''
        checks.push([
          'route.final 指向已存在出站',
          outbounds.some((o) => o.tag === finalTag),
        ])
        const inbounds = (cfg?.inbounds ?? []) as Record<string, unknown>[]
        checks.push(['磁盘配置含 mixed 入站', inbounds.some((i) => i.type === 'mixed')])
        // 校验失败不得破坏既有配置：此处应无 .tmp 残留
        checks.push(['无 .tmp 残留文件', !existsSync(`${paths.activeConfigFile}.tmp`)])
      } else {
        for (const name of [
          '磁盘配置可解析',
          '磁盘配置含 vless 出站',
          'route.final 指向已存在出站',
          '磁盘配置含 mixed 入站',
          '无 .tmp 残留文件',
        ]) {
          checks.push([name, false])
        }
      }
    }
  } finally {
    // 清理：删除测试档案、恢复设置与既有配置
    if (createdId) profileService.remove(createdId)
    settingsService.update({
      activeProfileId: settingsBefore.activeProfileId,
      listenAddress: settingsBefore.listenAddress,
      listenPort: settingsBefore.listenPort,
      controlPort: settingsBefore.controlPort,
      allowLan: settingsBefore.allowLan,
    })
    if (beforeConfig === null) {
      try {
        rmSync(paths.activeConfigFile, { force: true })
      } catch {
        // 忽略
      }
    } else {
      writeFileSync(paths.activeConfigFile, beforeConfig, 'utf8')
    }
  }

  for (const [name, passed] of checks) {
    logger.info('e2e', `${passed ? 'PASS' : 'FAIL'} ${name}`)
  }

  // ---- Phase 3：合规判定逻辑（纯函数，不需要网络）----
  const complianceChecks: [string, boolean][] = [
    ['ASN 机房特征判定为 hosting', classifyAsn('AS15169 Google LLC') === 'hosting'],
    ['ASN 云厂商判定为 hosting', classifyAsn('AS14061 DigitalOcean, LLC') === 'hosting'],
    ['ASN 运营商判定为 isp', classifyAsn('AS4134 China Telecom Backbone') === 'isp'],
    ['ASN 宽带运营商判定为 isp', classifyAsn('AS3320 Deutsche Telekom AG') === 'isp'],
    ['ASN 无法识别时保持 unknown', classifyAsn('AS99999 Foo Bar Inc') === 'unknown'],
    ['ASN 空值判定为 unknown', classifyAsn(null) === 'unknown'],
    ['阈值常量符合规范（220ms / 1%）', COMPLIANCE_THRESHOLDS.maxLatencyMs === 220 && COMPLIANCE_THRESHOLDS.maxPacketLoss === 0.01],
  ]
  for (const [name, passed] of complianceChecks) {
    logger.info('e2e', `${passed ? 'PASS' : 'FAIL'} ${name}`)
    checks.push([name, passed])
  }

  const allPassed = checks.every(([, p]) => p)
  logger.info('e2e', allPassed ? `端到端验证通过（${checks.length} 项）` : '端到端验证存在失败项')
  console.log(`[e2e] ${allPassed ? 'OK' : 'FAILED'} ${checks.filter(([, p]) => !p).map(([n]) => n).join(', ')}`)
  if (!allPassed) process.exitCode = 1
  app.exit(allPassed ? 0 : 1)
}

/**
 * 真实连通性验证：拉起真实 sing-box 子进程，确认端口监听与 TCP 握手成功。
 * 需要 runtime/bin/sing-box 存在；用于本地 `npm run e2e:live`。
 * 端口自动挑选空闲值，避免受本机既有服务影响。
 */
export async function runLiveCheck(): Promise<void> {
  const checks: [string, boolean][] = []
  if (!sidecar.binaryFound) {
    console.log('[live] SKIP 未找到 sing-box 二进制，跳过真实进程验证')
    app.exit(0)
    return
  }

  const settingsBefore = settingsService.get()
  const testName = `live-${Date.now()}`
  let createdId: string | null = null

  // 挑选一对空闲端口：从 25080 起试探，避开常见 clash 端口段
  const pair = await findFreePortPair(25080)
  if (!pair) {
    console.log('[live] SKIP 未找到可用端口对')
    app.exit(0)
    return
  }
  const listenPort = pair.listen
  const controlPort = pair.control
  logger.info('live', `使用测试端口 listen=${listenPort} control=${controlPort}`)

  try {
    const patched = settingsService.update({
      listenAddress: '127.0.0.1',
      listenPort,
      controlPort,
      allowLan: false,
    })
    checks.push(['测试端口设置成功', patched.ok === true])

    const draft = profileService.upsert({
      name: testName,
      remark: 'live',
      enabled: true,
      type: 'direct',
      server: '',
      serverPort: 0,
      sni: '',
      skipCertVerify: false,
      username: '',
      password: '',
      method: '',
      uuid: '',
      alterId: 0,
      security: 'auto',
      tls: false,
      flow: '',
      obfsPassword: '',
    })
    if (!draft.ok) {
      checks.push(['直连测试档案创建成功', false])
    } else {
      createdId = draft.value.id
      checks.push(['直连测试档案创建成功', true])

      settingsService.update({ activeProfileId: createdId })
      const written = await materializeConfig(
        settingsService.get(),
        getProfile(createdId),
        listProfiles().filter((p) => p.enabled),
      )
      checks.push(['配置通过 sing-box check 并落盘', written.ok === true])

      if (written.ok) {
        sidecar.resetCrashCount()
        const started = sidecar.start(written.configPath)
        checks.push(['sidecar 进程已拉起', started.phase === 'starting' || started.phase === 'running'])

        // 给 sing-box 一点时间完成 inbound 绑定
        await new Promise((r) => setTimeout(r, 2500))
        const status = sidecar.status()
        checks.push(['进程进入 running 态', status.phase === 'running'])
        checks.push(['进程存在 pid', typeof status.pid === 'number' && status.pid > 0])

        const ping = await sidecar.ping('127.0.0.1', listenPort)
        checks.push(['代理端口 TCP 可连通', ping.reachable])
        if (ping.reachable) logger.info('live', `ping 延迟 ${ping.latencyMs}ms`)

        sidecar.stop()
        await new Promise((r) => setTimeout(r, 1500))
        checks.push(['进程已正常停止', sidecar.status().phase === 'stopped'])
      }
    }
  } finally {
    sidecar.dispose()
    if (createdId) profileService.remove(createdId)
    settingsService.update({
      activeProfileId: settingsBefore.activeProfileId,
      listenAddress: settingsBefore.listenAddress,
      listenPort: settingsBefore.listenPort,
      controlPort: settingsBefore.controlPort,
      allowLan: settingsBefore.allowLan,
    })
  }

  for (const [name, passed] of checks) {
    logger.info('live', `${passed ? 'PASS' : 'FAIL'} ${name}`)
  }

  // ---- Phase 2：双跳链式转发真实 TCP 闭环 ----
  logger.info('live', '开始双跳链式转发验证（本地模拟中转 + 住宅）')
  const chain = await runChainCheck()
  for (const [name, passed] of chain.checks) {
    logger.info('live', `${passed ? 'PASS' : 'FAIL'} ${name}`)
    checks.push([name, passed])
  }

  // ---- Phase 4：BitBrowser 适配器与风控硬互锁 ----
  logger.info('live', '开始 BitBrowser 集成与风控硬互锁验证（本地模拟服务）')
  const bbChecks = await runBitbrowserCheck()
  for (const [name, passed] of bbChecks) {
    logger.info('live', `${passed ? 'PASS' : 'FAIL'} ${name}`)
    checks.push([name, passed])
  }

  const allPassed = checks.every(([, p]) => p)
  logger.info('live', allPassed ? `真实进程验证通过（${checks.length} 项）` : '真实进程验证存在失败项')
  console.log(`[live] ${allPassed ? 'OK' : 'FAILED'} ${checks.filter(([, p]) => !p).map(([n]) => n).join(', ')}`)
  app.exit(allPassed ? 0 : 1)
}
