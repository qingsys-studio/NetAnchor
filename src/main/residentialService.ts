/**
 * 静态住宅节点服务：批量导入、CRUD、视图转换。
 */
import type { ResidentialNode, ResidentialNodeView, ResidentialSource } from '@shared/domain'
import { RESIDENTIAL_SOURCES } from '@shared/domain'
import { parseResidentialBatch, type ParseResult } from '@shared/residentialParser'
import {
  fail,
  requireBoolean,
  requireEnum,
  requireHost,
  requirePort,
  requireText,
  optionalText,
  succeed,
  type FieldError,
  type ValidationResult,
} from '@shared/validate'
import { logger } from './logger'
import {
  deleteResidential,
  existingResidentialKeys,
  getResidential,
  insertResidentialBatch,
  listResidential,
  newResidentialId,
  residentialToView,
  saveResidential,
} from './storeResidential'

export interface ResidentialDraft {
  id?: string
  label: string
  host: string
  port: number
  username: string
  /** 留空表示沿用已存密码 */
  password: string
  source: ResidentialSource
  enabled: boolean
}

export interface ImportSummary {
  parsed: ParseResult
  inserted: number
  skippedExisting: number
}

export const residentialService = {
  list(): ResidentialNodeView[] {
    return listResidential().map(residentialToView)
  },

  get(id: string): ResidentialNode | null {
    return getResidential(id)
  },

  upsert(draft: ResidentialDraft): ValidationResult<ResidentialNode> {
    const errors: FieldError[] = []
    const input = draft as unknown as Record<string, unknown>

    const label = requireText(input, 'label', 'residential', errors, 96)
    const host = requireHost(input, 'host', 'residential', errors)
    const port = requirePort(input, 'port', 'residential', errors)
    const username = optionalText(input, 'username', 'residential', errors, '', 128)
    const typedPassword = optionalText(input, 'password', 'residential', errors, '', 256)
    const source = requireEnum(input, 'source', 'residential', errors, RESIDENTIAL_SOURCES, 'manual')
    const enabled = requireBoolean(input, 'enabled', 'residential', errors, true)

    const existing = typeof draft.id === 'string' && draft.id.length > 0 ? getResidential(draft.id) : null
    if (typeof draft.id === 'string' && draft.id.length > 0 && !existing) {
      errors.push({ path: 'residential.id', code: 'not_found', message: '要更新的住宅节点不存在' })
    }

    const password = typedPassword || (existing?.password ?? '')
    if (password.length === 0) {
      errors.push({ path: 'residential.password', code: 'required', message: '住宅节点密码不能为空' })
    }

    // 同 host+port+username 视为重复节点
    const clash = listResidential().find(
      (n) => n.id !== existing?.id && n.host.toLowerCase() === host.toLowerCase() && n.port === port && n.username === username,
    )
    if (clash) {
      errors.push({
        path: 'residential.host',
        code: 'duplicate',
        message: `已存在相同节点（${host}:${port} / ${username || '无用户名'}）`,
      })
    }

    if (errors.length > 0) return fail(...errors)

    const now = Date.now()
    const node: ResidentialNode = {
      id: existing?.id ?? newResidentialId(),
      label,
      host,
      port,
      username,
      password,
      source,
      enabled,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    return succeed(saveResidential(node))
  },

  /**
   * 批量导入：解析 → 落库（事务）→ 返回逐行错误。
   * 解析失败的行不会阻断其它行，这是代理商导出格式最常见的现实情况。
   */
  importBatch(text: string, options: { sourceHint?: ResidentialSource; labelPrefix?: string } = {}): ImportSummary {
    const parsed = parseResidentialBatch(text, {
      sourceHint: options.sourceHint ?? 'manual',
      existingKeys: existingResidentialKeys(),
    })

    const prefix = options.labelPrefix?.trim() ?? ''
    const items = parsed.entries.map((entry, index) => ({
      label: prefix
        ? `${prefix}-${String(index + 1).padStart(3, '0')}`
        : `${entry.host}:${entry.port}`,
      host: entry.host,
      port: entry.port,
      username: entry.username,
      password: entry.password,
      source: entry.source,
    }))

    const result = items.length > 0 ? insertResidentialBatch(items) : { inserted: 0, skipped: 0 }
    logger.info(
      'residential',
      `批量导入完成：解析 ${parsed.totalLines} 行，成功 ${result.inserted}，重复 ${parsed.duplicates + result.skipped}，错误 ${parsed.errors.length}`,
    )

    return { parsed, inserted: result.inserted, skippedExisting: parsed.duplicates + result.skipped }
  },

  remove(id: string): boolean {
    return deleteResidential(id)
  },

  /** 导入前预览：不落库，只回传解析结果 */
  preview(text: string, sourceHint: ResidentialSource = 'manual'): ParseResult {
    return parseResidentialBatch(text, { sourceHint, existingKeys: existingResidentialKeys() })
  },
}
