/**
 * 清理运行时产物与残留进程。
 * 用于开发时把环境恢复到「首次启动」状态。
 *
 * 用法：
 *   npm run clean:runtime        # 清数据库/配置/日志/缓存（保留 sing-box 二进制）
 *   node scripts/clean-runtime.mjs --all   # 连验证目录一起清
 */
import { existsSync, rmSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const runtimeRoot = join(projectRoot, 'runtime')
const cleanAll = process.argv.includes('--all')

// 二进制是手动放置的只读依赖，默认保留
const KEEP = new Set(['bin'])

if (!existsSync(runtimeRoot)) {
  console.log('[clean] runtime 目录不存在，无需清理')
  process.exit(0)
}

const entries = readdirSync(runtimeRoot, { withFileTypes: true })
let removed = 0

for (const entry of entries) {
  if (KEEP.has(entry.name)) {
    console.log(`[clean] 保留 ${entry.name}/`)
    continue
  }
  if (!cleanAll && entry.name === '.verify') {
    console.log('[clean] 跳过 .verify/（用 --all 一并清理）')
    continue
  }
  const target = join(runtimeRoot, entry.name)
  try {
    rmSync(target, { recursive: true, force: true })
    console.log(`[clean] 已删除 ${entry.name}`)
    removed += 1
  } catch (error) {
    console.warn(`[clean] 删除 ${entry.name} 失败: ${error.message}`)
  }
}

console.log(`[clean] 完成，清理 ${removed} 项`)
console.log('[clean] 提示：若应用仍在运行，请先关闭窗口或执行 npm run clean:procs')
