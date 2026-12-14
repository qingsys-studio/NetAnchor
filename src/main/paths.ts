import { app } from 'electron'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { RuntimePaths } from '@shared/domain'

/**
 * 定位项目根目录。
 * 开发态不能用 app.getAppPath()：electron-vite 打包产物在 out/main，
 * 直接执行 out/main/index.js 时 getAppPath() 会指向 out/main 而非工程根。
 * 因此从若干候选目录向上查找 package.json 作为锚点。
 */
function resolveProjectRoot(): string {
  const candidates = [process.cwd(), app.getAppPath()]

  for (const start of candidates) {
    let dir = resolve(start)
    // 最多向上 6 层，避免异常情况下遍历整盘
    for (let depth = 0; depth < 6; depth += 1) {
      const pkg = join(dir, 'package.json')
      if (existsSync(pkg)) {
        try {
          const parsed = JSON.parse(readFileSync(pkg, 'utf8')) as { name?: string }
          if (parsed.name === 'net-anchor') return dir
        } catch {
          // 解析失败继续向上
        }
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }

  // 兜底：退回到 cwd，宁可目录不对也要保证能写出日志
  return resolve(process.cwd())
}

/**
 * 路径隔离红线：所有运行时产物只能落在项目根的 ./runtime 内。
 * 严禁读取/写入 app.getPath('userData')（即 C:\Users\...\AppData）。
 *
 * 验证模式（smoke/e2e/live/seed/shot）使用 runtime/.verify 作为独立根目录：
 * 它们绝不能与正常运行的实例共用数据库、配置与 Chromium profile，
 * 否则会抢锁、污染缓存，甚至把渲染进程搞崩（表现为窗口纯白、按钮全无响应）。
 */
function portableLauncherDir(): string | null {
  const dir = process.env.PORTABLE_EXECUTABLE_DIR?.trim()
  return app.isPackaged && dir ? dir : null
}

function resolveRuntimeRoot(): string {
  // 单文件 exe 会把程序解压到临时目录，进程退出后整目录删除。
  // 数据库必须放在用户双击的那个 exe 旁边，不能跟着临时目录一起被删掉。
  const launcherDir = portableLauncherDir()
  if (launcherDir) return join(launcherDir, 'runtime')
  // 打包后：可执行文件同级 runtime/，仍然不碰系统盘用户目录
  if (app.isPackaged) {
    return join(dirname(app.getPath('exe')), 'runtime')
  }
  const base = join(resolveProjectRoot(), 'runtime')
  return process.env.NETANCHOR_VERIFY === '1' ? join(base, '.verify') : base
}

let cached: RuntimePaths | null = null
export function getRuntimePaths(): RuntimePaths {
  if (cached) return cached

  const root = resolveRuntimeRoot()
  const dbDir = join(root, 'db')
  // Phase 2 起统一使用 runtime/configs/（原 config/ 保留兼容读取）
  const configDir = join(root, 'configs')
  const logDir = join(root, 'logs')
  // 单文件启动时，sing-box 在本次解压目录里，不在用户保存的 runtime 下
  const launcherDir = portableLauncherDir()
  const binDir = launcherDir
    ? join(dirname(app.getPath('exe')), 'runtime', 'bin')
    : process.env.NETANCHOR_VERIFY === '1' && !app.isPackaged
      ? join(resolveProjectRoot(), 'runtime', 'bin')
      : join(root, 'bin')

  cached = {
    root,
    dbDir,
    dbFile: join(dbDir, 'netanchor.db'),
    configDir,
    activeConfigFile: join(configDir, 'active_config.json'),
    logDir,
    appLogFile: join(logDir, 'app.log'),
    sidecarLogFile: join(logDir, 'sing-box.log'),
    binDir,
    sidecarBinary: join(binDir, process.platform === 'win32' ? 'sing-box.exe' : 'sing-box'),
    userDataDir: join(root, 'userdata'),
  }

  return cached
}

/** 启动时确保目录存在（幂等） */
export function ensureRuntimeDirs(): RuntimePaths {
  const paths = getRuntimePaths()
  for (const dir of [paths.root, paths.dbDir, paths.configDir, paths.logDir, paths.binDir, paths.userDataDir]) {
    mkdirSync(dir, { recursive: true })
  }
  return paths
}

/**
 * 把 Electron 的 userData 重定向到 runtime/userdata。
 * 必须在 app ready 之前调用：否则 Chromium 会把 GPU/Dawn/缓存写到
 * C:\Users\<user>\AppData\Roaming\Electron，直接违反路径隔离红线。
 *
 * suffix 用于给自检/截图等验证进程分配独立 profile：
 * 两个进程共用同一 profile 会让 Chromium 磁盘缓存互锁，
 * 直接导致渲染进程崩溃（窗口纯白且所有按钮无响应）。
 */
export function redirectUserData(suffix?: string): string {
  const { userDataDir } = getRuntimePaths()
  const target = suffix ? `${userDataDir}-${suffix}` : userDataDir
  mkdirSync(target, { recursive: true })
  app.setPath('userData', target)
  app.setPath('sessionData', target)
  app.setPath('crashDumps', join(target, 'crash'))
  return target
}

/**
 * 越界防护：任何来自渲染进程的路径参数都必须落在 runtime 根内。
 * 用于 shell.reveal 等间接文件操作。
 */
export function isInsideRuntime(candidate: string): boolean {
  const root = getRuntimePaths().root.toLowerCase().replace(/[\\/]+$/, '')
  const normalized = resolve(candidate).toLowerCase()
  return (
    normalized === root ||
    normalized.startsWith(`${root}\\`) ||
    normalized.startsWith(`${root}/`)
  )
}

/** 应用版本：优先读工程 package.json，避免 app.getVersion() 回落到 Electron 版本 */
export function appVersion(): string {
  if (app.isPackaged) return app.getVersion()
  try {
    const pkg = JSON.parse(readFileSync(join(resolveProjectRoot(), 'package.json'), 'utf8')) as { version?: string }
    return pkg.version ?? '0.0.0'
  } catch {
    return app.getVersion()
  }
}
