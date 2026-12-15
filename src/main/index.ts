import { app, BrowserWindow, dialog, nativeTheme, shell } from 'electron'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appVersion, ensureRuntimeDirs, getRuntimePaths, redirectUserData } from './paths'
import { logBus, logger } from './logger'
import { closeDatabase, openDatabase } from './store'
import { sidecar } from './sidecar'
import { ensureFreshControlPort, settingsService } from './settingsService'
import { profileService } from './profileService'
import { scheduleEnabledHealthRefresh } from './healthRefresh'
import { prepareRuntimeConfig } from './slotReconcile'
import { disposeRuntime, registerIpcHandlers } from './ipc'
import { registerPhase23Handlers } from './ipcPhase23'
import { registerPhase4Handlers } from './ipcPhase4'
import { runE2eCheck, runLiveCheck, runSmokeCheck, seedDemoData } from './verify'

// 主进程以 ESM 构建，需自行推导 currentDir
const currentDir = dirname(fileURLToPath(import.meta.url))

const isDev = !app.isPackaged
// 任务栏分组要在创建窗口前绑定到安装包 appId，否则 Windows 继续用 Electron 默认图标
if (app.isPackaged) app.setAppUserModelId('com.qingsys.netanchor')
// 验证类参数仅开发态有意义：打包后传入这些参数不得影响生产行为
// （否则用户可用 --smoke 等参数绕过单实例锁与路径隔离）
const isSmokeRun = isDev && process.argv.includes('--smoke')
const isE2eRun = isDev && process.argv.includes('--e2e')
const isLiveRun = isDev && process.argv.includes('--live')
// 演示与截图属于开发工具，仅开发态可用，打包后一律忽略
const isSeedRun = isDev && process.argv.includes('--seed')
const shotArg = isDev ? process.argv.find((a) => a.startsWith('--shot')) : undefined
const shotPath = shotArg ? resolve(process.cwd(), shotArg.split('=')[1] ?? 'runtime/screenshot.png') : null

/**
 * 验证类运行必须使用独立的 runtime 子目录。
 * 它们会写数据库、改配置、拉起 sidecar，
 * 若与用户正在使用的实例共用目录，会污染数据并争抢 Chromium profile。
 */
const isVerificationRun =
  isSmokeRun || isE2eRun || isLiveRun || isSeedRun || shotPath !== null
if (isVerificationRun) process.env.NETANCHOR_VERIFY = '1'

let mainWindow: BrowserWindow | null = null

/**
 * 路径隔离红线的前置动作：在任何 Chromium 子系统初始化前
 * 把 userData/sessionData/crashDumps 全部改指向 ./runtime。
 * 必须紧跟在 app 可用之后、ready 之前执行。
 *
 * 开发态给每个进程分配独立 profile 子目录：
 * 放开单实例锁后可能同时存在多个开发实例，共用同一 profile
 * 会让 Chromium 磁盘缓存互锁并崩掉渲染进程（窗口纯白、按钮全无响应）。
 * 数据库仍共用同一份，因为它自身有 WAL 并发保护。
 */
redirectUserData(isDev && !isVerificationRun ? `dev-${process.pid}` : undefined)

/**
 * 单实例锁：保护 sidecar、代理端口与 Chromium profile 的独占性。
 *
 * 开发态刻意不参与锁：
 * 上一轮残留的 Electron 会一直占着锁，导致新的 `npm run dev` 被它劫持，
 * 窗口聚焦到旧实例上而旧实例的 dev server 早已退出 —— 表现就是界面卡死。
 * 开发态的 profile 冲突改由「每进程独立 userData 子目录」规避（见上方）。
 *
 * 生产态（app.isPackaged === true）必须严格加锁：
 * 双击多开会抢占代理端口与 sidecar。
 * 注意 isSmokeRun/isE2eRun/isLiveRun 等已验证态参数本身即要求 isDev，
 * 因此打包后无法用这些参数绕过锁。
 */
const gotLock = isDev ? true : app.requestSingleInstanceLock()

/**
 * 未取得锁说明已有实例在运行。静默 quit 会让窗口「一闪就关闭」，
 * 用户会误判为崩溃且无从排查，因此必须给出可见提示。
 */
if (!gotLock) {
  app.whenReady().then(() => {
    dialog.showMessageBoxSync({
      type: 'info',
      title: 'NetAnchor 已在运行',
      message: 'NetAnchor 已有一个实例在运行。',
      detail:
        '同一时间只允许一个实例，避免代理端口、sidecar 与本地缓存被重复占用。\n\n' +
        '如果界面上看不到已有窗口，说明上次退出留下了残留进程，' +
        '请在任务管理器中结束 electron 与 sing-box 进程后重新启动。',
      buttons: ['知道了'],
    })
    app.exit(0)
  })
}

function resolveWindowIcon(): string | undefined {
  // 打包后 ico 在 resources/icon.ico（extraResources），不在 asar 里的源码目录
  const packaged = join(process.resourcesPath, 'icon.ico')
  if (existsSync(packaged)) return packaged
  const candidates = [join(currentDir, '../../build/icon.ico'), join(process.cwd(), 'build/icon.ico')]
  return candidates.find((p) => existsSync(p))
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 1080,
    minHeight: 720,
    show: false,
    backgroundColor: '#07090e',
    icon: resolveWindowIcon(),
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#07090e', symbolColor: '#8b98ad', height: 38 },
    webPreferences: {
      preload: join(currentDir, '../preload/index.cjs'),
      // 安全红线：绝不开 nodeIntegration，一切能力经 contextBridge 白名单暴露
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      spellcheck: false,
      devTools: isDev,
    },
  })

  // preload 加载失败会让 window.netanchor 为 undefined，所有 IPC 调用都会炸。
  // Electron 默认只在终端打印，容易被日志淹没；这里显式记录到 app.log。
  win.webContents.on('preload-error', (_event, preloadPath, error) => {
    logger.error('app', `preload 加载失败: ${preloadPath} — ${error.message}`)
  })

  // 显示窗口，并保证只执行一次。
  // 不依赖单一事件：ready-to-show 在部分渲染失败场景下不会触发，
  // 窗口会一直隐藏，表现为「npm run dev 卡在 starting electron app...」。
  let shown = false
  const showWindow = (): void => {
    if (shown || win.isDestroyed()) return
    shown = true
    win.show()
    win.focus()
  }

  win.once('ready-to-show', showWindow)
  win.webContents.once('did-finish-load', showWindow)
  // 兜底：即使渲染完全失败，也必须把窗口显示出来，让用户看到错误提示而不是黑屏无响应
  const showFallback = setTimeout(showWindow, 3000)
  if (typeof showFallback.unref === 'function') showFallback.unref()

  // 截图模式：等首轮 IPC 数据回填后抓图，用于验证真实渲染结果
  if (shotPath) {    win.webContents.once('did-finish-load', () => {
      setTimeout(() => {
        void (async () => {
          try {
            const { writeFileSync, mkdirSync } = await import('node:fs')
            const shots: { key: string; label: string }[] = [
              { key: 'overview', label: '总览' },
              { key: 'profiles', label: '配置档案' },
              { key: 'settings', label: '设置' },
              { key: 'logs', label: '控制台' },
            ]
            mkdirSync(dirname(shotPath), { recursive: true })
            for (const shot of shots) {
              // 通过点击左侧导航切换视图，走真实交互路径
              await win.webContents.executeJavaScript(`
                (() => {
                  const btns = Array.from(document.querySelectorAll('aside nav button'));
                  const target = btns.find((b) => b.textContent && b.textContent.includes(${JSON.stringify(shot.label)}));
                  if (target) target.click();
                  return Boolean(target);
                })()
              `)
              await new Promise((r) => setTimeout(r, 600))
              const image = await win.webContents.capturePage()
              const file = shotPath.replace(/\.png$/i, `-${shot.key}.png`)
              writeFileSync(file, image.toPNG())
              console.log(`[shot] saved ${file}`)
            }
          } catch (error) {
            console.error('[shot] failed', error)
          }
          app.exit(0)
        })()
      }, 3000)
    })
  }

  // 所有 window.open / 外链一律走系统浏览器，禁止在应用内开新窗口
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })

  // 阻止导航到任意远端页面（防钓鱼/防远端代码进入渲染进程）
  win.webContents.on('will-navigate', (event, url) => {
    const allowed = isDev ? (process.env.ELECTRON_RENDERER_URL ?? '') : ''
    if (allowed && url.startsWith(allowed)) return
    event.preventDefault()
    logger.warn('app', `已拦截导航请求: ${url}`)
  })

  win.webContents.on('render-process-gone', (_e, details) => {
    logger.error('app', `渲染进程异常退出: ${details.reason} (exitCode=${details.exitCode})`)
    // 渲染进程崩溃后自动重载，避免界面永久白屏
    if (!win.isDestroyed() && details.reason !== 'clean-exit') {
      logger.warn('app', '正在重载渲染进程')
      win.webContents.reload()
    }
  })

  // 加载失败兜底：dev server 未就绪/已退出时不要留白屏，
  // 而是渲染一段可读提示，并自动重试——新的 dev server 起来后窗口能自愈，
  // 避免「界面纯白、点什么都没反应」被误判为卡死或崩溃。
  win.webContents.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL) => {
    if (errorCode === -3) return // ERR_ABORTED：正常的重定向/取消，忽略
    if (validatedURL.startsWith('data:')) return // 兜底页自身不再递归
    logger.error('app', `页面加载失败 [${errorCode}] ${errorDescription} ${validatedURL}`)

    const html = `<!doctype html><meta charset="utf-8"><body style="background:#07090e;color:#c7d2e0;font:13px/1.7 system-ui;padding:48px">
      <h2 style="color:#f87171;margin:0 0 12px">界面加载失败</h2>
      <p style="color:#6d7b91;margin:0 0 6px">错误码 ${errorCode}：${errorDescription}</p>
      <p style="color:#6d7b91;margin:0 0 18px">目标地址：${validatedURL}</p>
      <p style="margin:0 0 6px">正在自动重试… 若 dev server 恢复，本窗口会自动加载。</p>
      <p id="n" style="color:#22d3ee;margin:0 0 18px">已重试 0 次</p>
      <hr style="border:0;border-top:1px solid #1c2432;margin:20px 0">
      <p style="margin:0 0 6px">长时间无法恢复，通常是上次退出留下了残留进程。</p>
      <p style="color:#6d7b91;margin:0">请在任务管理器结束 electron 与 sing-box 进程，然后重新 <code style="color:#22d3ee">npm run dev</code>。</p>
      <script>
        let n = 0
        const target = ${JSON.stringify(validatedURL)}
        setInterval(() => {
          n += 1
          const el = document.getElementById('n')
          if (el) el.textContent = '已重试 ' + n + ' 次'
          if (n > 60) return
          fetch(target, { mode: 'no-cors' }).then(() => { location.href = target }).catch(() => {})
        }, 2000)
      </script>
    </body>`
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
  })

  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(currentDir, '../renderer/index.html'))
  }

  win.on('close', () => {
    // Detach 模式下的 DevTools 是独立窗口，不随主窗口自动销毁。
    // 必须在此刻（窗口尚未销毁）主动关闭，否则它会阻止 window-all-closed，
    // 造成进程永久残留、下次启动被单实例锁踢出。
    if (win.webContents.isDevToolsOpened()) {
      win.webContents.closeDevTools()
    }
  })

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })
  return win
}

/**
 * 开发态父进程守护。
 *
 * Windows 上终端被强制关闭 / Ctrl+C 时，electron-vite 派生的 Electron 子进程
 * 可能不会收到信号而变成孤儿进程：它继续占着单实例锁与 Chromium profile，
 * 下一次 `npm run dev` 就会被它拦下，表现为「窗口纯白、点什么都没反应」。
 * 这里定期检查父进程是否还活着，父进程一旦消失就自行退出，从根上杜绝孤儿。
 */
function watchDevParent(): void {
  // 仅在真正的 dev server 会话中启用（electron-vite 派生 Electron 的场景），
  // 避免用户手动运行构建产物时因启动它的终端退出而被误杀。
  if (!isDev || !process.env.ELECTRON_RENDERER_URL) return
  const parentPid = process.ppid
  if (!parentPid || parentPid <= 0) return
  const timer = setInterval(() => {
    let alive = true
    try {
      process.kill(parentPid, 0)
    } catch (error) {
      // EPERM 表示进程存在但无信号权限，仍算存活；
      // 只有 ESRCH（找不到进程）才是父进程真的没了。
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ESRCH') alive = false
    }
    if (!alive) {
      logger.warn('app', '检测到父进程已退出，开发态子进程随之退出')
      clearInterval(timer)
      disposeRuntime()
      closeDatabase()
      app.exit(0)
    }
  }, 2000)
  // 该定时器不应阻止进程退出
  if (typeof timer.unref === 'function') timer.unref()
}

/**
 * 冷启动装配顺序（顺序不可调换）：
 * 目录 → 日志 → 数据库/迁移 → IPC → （无头分支）→ 窗口 → 可选自动启动 sidecar
 *
 * 无头校验模式（smoke/e2e/live/seed）不创建窗口：
 * 它们只验证主进程链路，创建窗口会尝试加载渲染页并在无 dev server 时报错。
 */
async function bootstrap(): Promise<void> {
  ensureRuntimeDirs()
  logBus.init()
  logger.info('app', `NetAnchor ${appVersion()} 启动（${isDev ? '开发' : '生产'} 模式）`)
  logger.info('app', `runtime 根目录: ${getRuntimePaths().root}`)

  openDatabase()
  await ensureFreshControlPort()
  profileService.ensureBaselineProfile()

  registerIpcHandlers(() => mainWindow)
  registerPhase23Handlers()
  registerPhase4Handlers()
  watchDevParent()

  if (isSmokeRun) {
    await runSmokeCheck()
    return
  }

  if (isE2eRun) {
    await runE2eCheck()
    return
  }

  if (isLiveRun) {
    await runLiveCheck()
    return
  }

  if (isSeedRun) {
    await seedDemoData()
    app.exit(0)
    return
  }

  mainWindow = createWindow()
  nativeTheme.themeSource = 'dark'

  if (shotPath) return

  const settings = settingsService.get()
  if (settings.autoStart) {
    logger.info('app', 'autoStart 已开启，尝试自动拉起 sidecar')
    await autoStartSidecar()
  }
}

/** 自动启动失败不阻塞 UI，只记日志等用户手动介入 */
async function autoStartSidecar(): Promise<void> {
  const prepared = await prepareRuntimeConfig(false)
  if (!prepared.ok) {
    logger.error('app', `自动启动失败（配置未通过校验）: ${prepared.errors[0]?.message ?? '未知原因'}`)
    return
  }
  const startedAt = Date.now()
  const status = sidecar.start(prepared.configPath)
  if (status.phase === 'crashed') {
    logger.error('app', `自动启动失败: ${status.lastError ?? '未知原因'}`)
    return
  }
  scheduleEnabledHealthRefresh(startedAt)
}


if (gotLock) {
  app.whenReady().then(bootstrap).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    logger.error('app', `启动失败: ${message}`)
    dialog.showErrorBox('NetAnchor 启动失败', message)
    app.exit(1)
  })
  app.on('second-instance', () => {
    logger.warn('app', '检测到第二次启动请求')
    if (!mainWindow || mainWindow.isDestroyed()) {
      mainWindow = createWindow()
      return
    }

    // 旧实例可能停留在已失效的 dev server 页面上（白屏）。
    // 重载一次：dev server 已恢复则自动加载成功；
    // 仍未恢复则落到 did-fail-load 的提示页，明确告知如何清理残留进程。
    if (isDev && process.env.ELECTRON_RENDERER_URL) {
      logger.info('app', '开发态收到第二次启动请求，重载渲染页面')
      mainWindow.webContents.reload()
    }

    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      mainWindow = createWindow()
    }
  })

  // 关窗时必须一并关闭 DevTools 等附属窗口，
  // 否则它们会阻止 window-all-closed，导致进程残留、下次启动被单实例锁踢出。
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  // 退出前保证 sidecar 与数据库干净收尾，避免残留进程占端口。
  // 用 try/finally 兜底：清理过程抛异常也必须让退出继续，否则进程会僵死。
  let cleanedUp = false
  app.on('before-quit', (event) => {
    if (cleanedUp) return
    cleanedUp = true
    event.preventDefault()
    try {
      disposeRuntime()
      closeDatabase()
      logger.info('app', '清理完成，退出')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.error('app', `退出清理异常（强制退出）: ${message}`)
    } finally {
      // 兜底强制退出：绝不因清理失败而留下僵尸进程
      app.exit(0)
    }
  })

  process.on('uncaughtException', (error) => {
    logger.error('app', `未捕获异常: ${error.stack ?? error.message}`)
  })
  process.on('unhandledRejection', (reason) => {
    logger.error('app', `未处理的 Promise 拒绝: ${String(reason)}`)
  })
}

export { isDev }
