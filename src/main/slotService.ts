/**
 * 账号槽位服务：CRUD + 端口唯一性 + 中转开关。
 */
import type { AccountSlot, AccountSlotView } from '@shared/domain'
import { SLOT_PORT_RANGE_START } from '@shared/domain'
import {
  fail,
  requireBoolean,
  requirePort,
  requireText,
  optionalText,
  succeed,
  type FieldError,
  type ValidationResult,
} from '@shared/validate'
import { logger } from './logger'
import { probePort } from './portProbe'
import { getResidential } from './storeResidential'
import { getTransit } from './storeTransit'
import {
  deleteSlot,
  findSlotByBitbrowserId,
  getSlot,
  getSlotByName,
  listSlotViews,
  newSlotId,
  residentialReferencedBy,
  saveSlot,
  slotPortTaken,
  slotToView,
  usedLocalPorts,
} from './storeSlot'

export interface SlotDraft {
  id?: string
  name: string
  residentialId: string | null
  transitId: string | null
  useTransit: boolean
  targetCountry: string
  localPort: number
  enabled: boolean
  /** Phase 4 台账字段，均可选 */
  bitbrowserId?: string | null
  bitbrowserName?: string | null
  accountHandle?: string
  notes?: string
  platform?: string
}

const COUNTRY_RE = /^[A-Za-z]{2}$/

/** undefined = 调用方没传，保留原绑定；null / 空串 = 明确解除 */
function normalizeBitbrowserId(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export const slotService = {
  list(): AccountSlotView[] {
    return listSlotViews()
  },

  get(id: string): AccountSlot | null {
    return getSlot(id)
  },

  view(slot: AccountSlot): AccountSlotView {
    return slotToView(slot)
  },

  /**
   * 创建/更新槽位。
   * 关键门禁：
   * - 本地隔离端口不能与其它槽位重复（槽位靠端口隔离）；
   * - 开启中转必须绑定有效的中转节点，否则双跳无法成立；
   * - 目标国家必须是两位国家码。
   */
  upsert(draft: SlotDraft): ValidationResult<AccountSlot> {
    const errors: FieldError[] = []
    const input = draft as unknown as Record<string, unknown>

    const name = requireText(input, 'name', 'slot', errors, 64)
    const localPort = requirePort(input, 'localPort', 'slot', errors)
    const useTransit = requireBoolean(input, 'useTransit', 'slot', errors, false)
    const enabled = requireBoolean(input, 'enabled', 'slot', errors, true)
    const targetCountry = optionalText(input, 'targetCountry', 'slot', errors, '', 2).toUpperCase()

    const existing = typeof draft.id === 'string' && draft.id.length > 0 ? getSlot(draft.id) : null
    if (typeof draft.id === 'string' && draft.id.length > 0 && !existing) {
      errors.push({ path: 'slot.id', code: 'not_found', message: '要更新的账号槽位不存在' })
    }

    if (name.length > 0) {
      const clash = getSlotByName(name)
      if (clash && clash.id !== existing?.id) {
        errors.push({ path: 'slot.name', code: 'duplicate', message: `名称「${name}」已被占用` })
      }
    }

    if (targetCountry.length > 0 && !COUNTRY_RE.test(targetCountry)) {
      errors.push({ path: 'slot.targetCountry', code: 'invalid_country', message: '目标国家必须是两位国家码，如 US / JP' })
    }

    // 空字符串视为解除绑定；undefined 表示这次编辑没带该字段，沿用原值
    const bitbrowserId = normalizeBitbrowserId(draft.bitbrowserId)
    if (bitbrowserId) {
      const owner = findSlotByBitbrowserId(bitbrowserId)
      if (owner && owner.id !== existing?.id) {
        errors.push({
          path: 'slot.bitbrowserId',
          code: 'duplicate',
          message: `该比特环境已被槽位「${owner.name}」绑定`,
        })
      }
    }

    // 本地隔离端口必须唯一
    if (localPort > 0 && slotPortTaken(localPort, existing?.id)) {
      errors.push({
        path: 'slot.localPort',
        code: 'port_conflict',
        message: `本地端口 ${localPort} 已被其它账号槽位占用`,
      })
    }

    // 住宅节点绑定校验
    const residentialId = typeof draft.residentialId === 'string' && draft.residentialId.length > 0 ? draft.residentialId : null
    if (!residentialId) {
      errors.push({ path: 'slot.residentialId', code: 'required', message: '必须绑定一个静态住宅节点' })
    } else if (!getResidential(residentialId)) {
      errors.push({ path: 'slot.residentialId', code: 'not_found', message: '绑定的住宅节点不存在' })
    }

    // 中转绑定校验：只有开启中转时才强制要求
    const transitId = typeof draft.transitId === 'string' && draft.transitId.length > 0 ? draft.transitId : null
    if (useTransit) {
      if (!transitId) {
        errors.push({ path: 'slot.transitId', code: 'required', message: '开启中转时必须绑定中转节点' })
      } else if (!getTransit(transitId)) {
        errors.push({ path: 'slot.transitId', code: 'not_found', message: '绑定的中转节点不存在' })
      }
    }

    if (errors.length > 0) return fail(...errors)

    const now = Date.now()
    const slot: AccountSlot = {
      id: existing?.id ?? newSlotId(),
      name,
      residentialId,
      transitId,
      useTransit,
      targetCountry,
      localPort,
      enabled,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      // Phase 4 台账字段：未提供时沿用已有值，避免编辑时被清空
      bitbrowserId: bitbrowserId !== undefined ? bitbrowserId : (existing?.bitbrowserId ?? null),
      bitbrowserName:
        bitbrowserId === null
          ? null
          : draft.bitbrowserName !== undefined
            ? draft.bitbrowserName
            : (existing?.bitbrowserName ?? null),
      accountHandle: draft.accountHandle ?? existing?.accountHandle ?? '',
      notes: draft.notes ?? existing?.notes ?? '',
      healthStatus: existing?.healthStatus ?? '',
      healthCheckedAt: existing?.healthCheckedAt ?? null,
      platform: (draft.platform ?? existing?.platform ?? 'other') as AccountSlot['platform'],
    }
    const saved = saveSlot(slot)
    logger.info('slot', `已保存账号槽位「${name}」（端口 ${localPort}，中转 ${useTransit ? '开' : '关'}）`)
    return succeed(saved)
  },

  /** 一键切换直连 / 中转加速 */
  setTransit(id: string, useTransit: boolean): ValidationResult<AccountSlot> {
    const slot = getSlot(id)
    if (!slot) return fail({ path: 'slot.id', code: 'not_found', message: '账号槽位不存在' })
    if (useTransit && !slot.transitId) {
      return fail({
        path: 'slot.transitId',
        code: 'required',
        message: '该槽位尚未绑定中转节点，请先在编辑面板选择中转节点',
      })
    }
    return succeed(saveSlot({ ...slot, useTransit, updatedAt: Date.now() }))
  },

  async remove(id: string): Promise<ValidationResult<{ deleted: boolean }>> {
    if (!getSlot(id)) {
      return fail({ path: 'slot.id', code: 'not_found', message: '账号槽位不存在' })
    }
    return succeed({ deleted: deleteSlot(id) })
  },

  /** 住宅节点是否仍被槽位引用，删除前提示用 */
  isResidentialReferenced(id: string): boolean {
    return residentialReferencedBy(id)
  },

  /**
   * 从 21001 起找一个数据库和本机都空闲的端口。
   * 手动新建留空与比特同步共用这一处，避免两套起点。
   */
  async allocateLocalPort(taken?: Set<number>, from = SLOT_PORT_RANGE_START): Promise<number | null> {
    const used = taken ?? usedLocalPorts()
    for (let port = from; port < from + 800; port += 1) {
      if (used.has(port)) continue
      const probe = await probePort('127.0.0.1', port, 'tcp')
      if (!probe.available) continue
      used.add(port)
      return port
    }
    return null
  },

  /** 探测槽位本地端口是否空闲（用于创建前预检） */
  async probeLocalPort(port: number): Promise<{ available: boolean; reason: string | null }> {
    const probe = await probePort('127.0.0.1', port, 'tcp')
    return { available: probe.available, reason: probe.reason }
  },
}
