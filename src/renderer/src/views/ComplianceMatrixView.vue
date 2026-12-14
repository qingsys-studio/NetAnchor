<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  Activity,
  ArrowRightLeft,
  CircleDot,
  Globe,
  MonitorPlay,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash,
  Zap,
} from '@lucide/vue'
import HudPanel from '../components/HudPanel.vue'
import BitbrowserSyncDialog from '../components/BitbrowserSyncDialog.vue'
import {
  ASN_KIND_LABELS,
  SLOT_PLATFORM_LABELS,
  type BitBrowserProfile,
  type ComplianceCheck,
  type ResidentialNodeView,
  type TransitNodeView,
  type TransitProtocol,
} from '@shared/domain'
import type { LaunchBlock } from '../stores/phase4'
import type { SlotMatrixRow } from '@shared/ipc'

const props = defineProps<{
  rows: SlotMatrixRow[]
  residential: ResidentialNodeView[]
  transit: TransitNodeView[]
  checking: Record<string, boolean>
  busy: boolean
  /** Phase 4 */
  bitbrowserOnline: boolean
  sidecarRunning: boolean
  unbound: BitBrowserProfile[]
  loadingProfiles: boolean
  syncing: Record<string, boolean>
  launching: Record<string, boolean>
  launchBlock: LaunchBlock | null
}>()

const emit = defineEmits<{
  save: [draft: Record<string, unknown>]
  remove: [id: string]
  toggleTransit: [id: string, useTransit: boolean]
  check: [id: string]
  applyConfig: []
  probePort: [port: number]
  openSync: []
  closeSync: []
  refreshUnbound: []
  importProfiles: [items: { bitbrowserId: string; name: string; platform: string; accountHandle: string }[]]
  syncProxy: [id: string]
  launch: [id: string, forceWarn: boolean]
  dismissBlock: []
}>()

const editingId = ref<string | null>(null)
const portHint = ref<string>('')
const showSync = ref(false)

/** 行级启动拦截提示的悬浮目标 */
const hoverBlockSlot = ref<string | null>(null)

const blank = () => ({
  name: '',
  residentialId: '' as string,
  transitId: '' as string,
  useTransit: false,
  targetCountry: '',
  localPort: '',
  enabled: true,
})

const form = ref(blank())
const isNew = computed(() => editingId.value === null)

/** 已绑定的住宅节点被占用情况，避免误删 */
const selectedResidential = computed(() => props.residential.find((r) => r.id === form.value.residentialId) ?? null)
const selectedTransit = computed(() => props.transit.find((t) => t.id === form.value.transitId) ?? null)

function reset(): void {
  editingId.value = null
  form.value = blank()
  portHint.value = ''
}

function startEdit(row: SlotMatrixRow): void {
  const slot = row.slot
  editingId.value = slot.id
  form.value = {
    name: slot.name,
    residentialId: slot.residentialId ?? '',
    transitId: slot.transitId ?? '',
    useTransit: slot.useTransit,
    targetCountry: slot.targetCountry,
    localPort: String(slot.localPort),
    enabled: slot.enabled,
  }
  portHint.value = ''
}

function submit(): void {
  emit('save', {
    id: editingId.value ?? undefined,
    name: form.value.name,
    residentialId: form.value.residentialId || null,
    transitId: form.value.transitId || null,
    useTransit: form.value.useTransit,
    targetCountry: form.value.targetCountry,
    localPort: form.value.localPort === '' ? 0 : Number(form.value.localPort),
    enabled: form.value.enabled,
  })
  reset()
}

async function checkPort(): Promise<void> {
  const p = form.value.localPort === '' ? 0 : Number(form.value.localPort)
  if (!Number.isInteger(p) || p < 1) return
  emit('probePort', p)
}

const STATUS_META = {
  PASS: { label: 'PASS', tone: 'text-emerald-300 border-emerald-800 bg-emerald-950/40', icon: ShieldCheck },
  WARN: { label: 'WARN', tone: 'text-amber-300 border-amber-800 bg-amber-950/40', icon: ShieldAlert },
  BLOCK: { label: 'BLOCK', tone: 'text-rose-300 border-rose-800 bg-rose-950/40', icon: ShieldAlert },
} as const

function statusMeta(latest: ComplianceCheck | null) {
  if (!latest) return null
  return STATUS_META[latest.status] ?? null
}

/**
 * 行级启动可用性。
 * 前端禁用只是体验优化，真正的拦截在主进程；这里的判断需与主进程门禁保持一致。
 */
function launchState(row: SlotMatrixRow): { disabled: boolean; reason: string | null } {
  if (!row.slot.bitbrowserId) return { disabled: true, reason: '未绑定比特浏览器环境' }
  if (!props.sidecarRunning) return { disabled: true, reason: 'sing-box Sidecar 未运行，无法建立隔离隧道' }
  const status = row.slot.healthStatus || row.latest?.status || ''
  if (!status) return { disabled: true, reason: '尚未体检，请先点击「一键体检」' }
  if (status === 'BLOCK') return { disabled: true, reason: '体检结果为 BLOCK，已禁用启动' }
  // WARN 允许点击，由主进程返回后二次确认
  return { disabled: false, reason: null }
}

function onLaunch(row: SlotMatrixRow): void {
  const state = launchState(row)
  if (state.disabled) return
  const status = row.slot.healthStatus || row.latest?.status || ''
  // 已是 WARN 且用户确认过，则带 forceWarn
  emit('launch', row.slot.id, status === 'WARN')
}

function toggleSync(): void {
  showSync.value = !showSync.value
  if (showSync.value) emit('openSync')
  else emit('closeSync')
}

function submitImport(items: { bitbrowserId: string; name: string; platform: string; accountHandle: string }[]): void {
  emit('importProfiles', items)
  showSync.value = false
  emit('closeSync')
}

const PROTOCOL_TONE: Record<TransitProtocol, string> = {
  socks5: 'text-sky-300',
  shadowsocks: 'text-violet-300',
  vless: 'text-cyan-300',
}

const stats = computed(() => {
  const acc = { PASS: 0, WARN: 0, BLOCK: 0, unchecked: 0 }
  for (const row of props.rows) {
    if (!row.latest) acc.unchecked += 1
    else acc[row.latest.status] += 1
  }
  return acc
})
</script>

<template>
  <div class="flex h-full flex-col gap-3">
    <!-- 汇总条 -->
    <div class="grid shrink-0 grid-cols-4 gap-2.5">
      <div class="hud-panel flex items-center gap-2.5 px-3 py-2">
        <ShieldCheck :size="15" class="text-emerald-400" />
        <div>
          <div class="hud-label text-[9px]">PASS 可用</div>
          <div class="hud-mono text-[15px] text-emerald-300">{{ stats.PASS }}</div>
        </div>
      </div>
      <div class="hud-panel flex items-center gap-2.5 px-3 py-2">
        <ShieldAlert :size="15" class="text-amber-400" />
        <div>
          <div class="hud-label text-[9px]">WARN 建议优化</div>
          <div class="hud-mono text-[15px] text-amber-300">{{ stats.WARN }}</div>
        </div>
      </div>
      <div class="hud-panel flex items-center gap-2.5 px-3 py-2">
        <ShieldAlert :size="15" class="text-rose-400" />
        <div>
          <div class="hud-label text-[9px]">BLOCK 阻断</div>
          <div class="hud-mono text-[15px] text-rose-300">{{ stats.BLOCK }}</div>
        </div>
      </div>
      <div class="hud-panel flex items-center gap-2.5 px-3 py-2">
        <CircleDot :size="15" class="text-slate-500" />
        <div>
          <div class="hud-label text-[9px]">未体检</div>
          <div class="hud-mono text-[15px] text-slate-400">{{ stats.unchecked }}</div>
        </div>
      </div>
    </div>

    <div class="grid min-h-0 flex-1 grid-cols-[1fr_336px] gap-3">
      <!-- 矩阵表 -->
      <HudPanel title="账号隔离矩阵" :subtitle="`${rows.length} 个槽位 · 全部经 socks5h 隧道探测`" dense>
        <template #actions>
          <button class="hud-btn h-6 px-2 text-[11px]" :disabled="busy" @click="emit('applyConfig')">
            <RefreshCw :size="11" /> 应用配置
          </button>
          <button
            class="hud-btn hud-btn-primary h-6 px-2 text-[11px]"
            :class="bitbrowserOnline ? '' : 'opacity-70'"
            :disabled="busy"
            @click="toggleSync"
          >
            <MonitorPlay :size="11" /> 从比特浏览器同步
            <span
              class="ml-1 h-1.5 w-1.5 rounded-full"
              :class="bitbrowserOnline ? 'bg-emerald-400' : 'bg-rose-400'"
            />
          </button>
        </template>

        <div class="h-full overflow-auto">
          <table v-if="rows.length > 0" class="w-full">
            <thead class="sticky top-0 z-10 bg-[#0b0f16]">
              <tr class="text-left">
                <th class="hud-label px-3 py-1.5 font-semibold">账号槽位</th>
                <th class="hud-label px-2 py-1.5 font-semibold">比特环境</th>
                <th class="hud-label px-2 py-1.5 font-semibold">出口 IP</th>
                <th class="hud-label px-2 py-1.5 font-semibold">国家</th>
                <th class="hud-label px-2 py-1.5 font-semibold">ISP / ASN</th>
                <th class="hud-label px-2 py-1.5 font-semibold">延迟</th>
                <th class="hud-label px-2 py-1.5 font-semibold">中转</th>
                <th class="hud-label w-[152px] px-2 py-1.5 text-right font-semibold">操作</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-[#151c27]">
              <tr
                v-for="row in rows"
                :key="row.slot.id"
                class="cursor-pointer transition hover:bg-[#11161f]"
                :class="editingId === row.slot.id ? 'bg-cyan-500/[0.06]' : ''"
                @click="startEdit(row)"
              >
                <td class="px-3 py-2">
                  <div class="flex items-center gap-2">
                    <span
                      v-if="statusMeta(row.latest)"
                      class="h-1.5 w-1.5 shrink-0 rounded-full"
                      :class="
                        row.latest?.status === 'PASS'
                          ? 'bg-emerald-400'
                          : row.latest?.status === 'WARN'
                            ? 'bg-amber-400'
                            : 'bg-rose-400'
                      "
                    />
                    <span v-else class="h-1.5 w-1.5 shrink-0 rounded-full bg-slate-700" />
                    <div class="min-w-0">
                      <div class="flex items-center gap-1.5">
                        <span class="hud-mono shrink-0 rounded border border-[#2a3547] px-1 py-[0.5px] text-[8.5px] uppercase text-slate-500">
                          {{ SLOT_PLATFORM_LABELS[row.slot.platform] }}
                        </span>
                        <span class="truncate text-[12px] text-slate-200">{{ row.slot.name }}</span>
                      </div>
                      <div class="hud-mono truncate text-[10px] text-slate-600">
                        {{ row.slot.accountHandle || '—' }} · 端口 {{ row.slot.localPort }}
                      </div>
                    </div>
                  </div>
                </td>
                <td class="px-2 py-2">
                  <div v-if="row.slot.bitbrowserName" class="min-w-0">
                    <div class="truncate text-[10.5px] text-slate-300">{{ row.slot.bitbrowserName }}</div>
                    <div class="hud-mono truncate text-[9px] text-slate-600">
                      {{ row.slot.bitbrowserId?.slice(0, 12) }}
                    </div>
                  </div>
                  <span v-else class="text-[10px] text-amber-400/80">未绑定</span>
                </td>
                <td class="hud-mono px-2 py-2 text-[11px] text-slate-300">
                  {{ row.latest?.egressIp ?? '—' }}
                </td>
                <td class="px-2 py-2">
                  <div v-if="row.latest?.countryCode" class="flex items-center gap-1">
                    <span
                      class="hud-mono rounded border px-1.5 py-[1px] text-[9.5px]"
                      :class="
                        row.latest.countryMatched
                          ? 'border-emerald-800 text-emerald-300'
                          : 'border-rose-800 text-rose-300'
                      "
                    >
                      {{ row.latest.countryCode }}
                    </span>
                    <span v-if="row.slot.targetCountry" class="text-[9px] text-slate-600">
                      /{{ row.slot.targetCountry }}
                    </span>
                  </div>
                  <span v-else class="hud-mono text-[10.5px] text-slate-600">—</span>
                </td>
                <td class="px-2 py-2">
                  <div v-if="row.latest?.isp" class="min-w-0">
                    <div class="truncate text-[10.5px] text-slate-400">{{ row.latest.isp }}</div>
                    <div class="hud-mono text-[9.5px]" :class="row.latest.asnKind === 'hosting' ? 'text-rose-400' : 'text-emerald-500/80'">
                      {{ ASN_KIND_LABELS[row.latest.asnKind] }}
                    </div>
                  </div>
                  <span v-else class="text-[10.5px] text-slate-600">—</span>
                </td>
                <td class="hud-mono px-2 py-2 text-[11px]">
                  <span
                    v-if="row.latest?.latencyMs !== null && row.latest?.latencyMs !== undefined"
                    :class="row.latest.latencyMs > 220 ? 'text-amber-300' : 'text-emerald-300'"
                  >
                    {{ Math.round(row.latest.latencyMs) }}ms
                  </span>
                  <span v-else class="text-slate-600">—</span>
                </td>
                <td class="px-2 py-2">
                  <button
                    class="no-drag flex items-center gap-1 rounded border px-1.5 py-[2px] text-[9.5px] transition"
                    :class="
                      row.slot.useTransit
                        ? 'border-cyan-800 bg-cyan-950/40 text-cyan-300'
                        : 'border-[#2a3547] text-slate-500 hover:border-slate-600'
                    "
                    :disabled="busy"
                    :title="row.slot.useTransit ? '点击切换为直连' : '点击切换为双跳加速'"
                    @click.stop="emit('toggleTransit', row.slot.id, !row.slot.useTransit)"
                  >
                    <ArrowRightLeft :size="9" />
                    {{ row.slot.useTransit ? '双跳' : '直连' }}
                  </button>
                </td>
                <td class="px-2 py-2 text-right">
                  <div class="flex items-center justify-end gap-1">
                    <button
                      class="no-drag flex items-center gap-1 rounded border border-cyan-900/70 bg-cyan-950/30 px-1.5 py-[2px] text-[9.5px] text-cyan-300 transition hover:bg-cyan-950/60"
                      :disabled="checking[row.slot.id]"
                      title="四维环境体检"
                      @click.stop="emit('check', row.slot.id)"
                    >
                      <Activity :size="9" :class="checking[row.slot.id] ? 'animate-pulse' : ''" />
                      {{ checking[row.slot.id] ? '检测中' : '体检' }}
                    </button>
                    <button
                      class="no-drag flex items-center gap-1 rounded border border-[#2a3547] px-1.5 py-[2px] text-[9.5px] text-slate-400 transition hover:border-slate-500 hover:text-slate-200"
                      :disabled="syncing[row.slot.id] || !row.slot.bitbrowserId"
                      title="把隔离端口写入比特环境代理"
                      @click.stop="emit('syncProxy', row.slot.id)"
                    >
                      <RefreshCw :size="9" :class="syncing[row.slot.id] ? 'animate-spin' : ''" />
                      代理
                    </button>
                    <!-- 启动窗口：BLOCK 或 Sidecar 停止时禁用并悬浮提示 -->
                    <span class="relative" @mouseenter="hoverBlockSlot = row.slot.id" @mouseleave="hoverBlockSlot = null">
                      <button
                        class="no-drag flex items-center gap-1 rounded border px-1.5 py-[2px] text-[9.5px] transition"
                        :class="
                          launchState(row).disabled
                            ? 'cursor-not-allowed border-[#232b38] text-slate-600'
                            : 'border-emerald-900/70 bg-emerald-950/30 text-emerald-300 hover:bg-emerald-950/60'
                        "
                        :disabled="launchState(row).disabled || launching[row.slot.id]"
                        @click.stop="onLaunch(row)"
                      >
                        <MonitorPlay :size="9" />
                        {{ launching[row.slot.id] ? '启动中' : '启动' }}
                      </button>
                      <span
                        v-if="launchState(row).disabled && hoverBlockSlot === row.slot.id"
                        class="absolute bottom-full right-0 z-30 mb-1 w-[210px] rounded border border-rose-900/80 bg-[#120a0e] px-2 py-1.5 text-left text-[10px] leading-snug text-rose-300 shadow-xl"
                      >
                        {{ launchState(row).reason }}
                      </span>
                    </span>
                    <button
                      class="no-drag rounded p-1 transition hover:bg-rose-950/50"
                      title="删除槽位"
                      @click.stop="emit('remove', row.slot.id)"
                    >
                      <Trash :size="10" class="text-rose-500/70 hover:text-rose-400" />
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>

          <div v-else class="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <Zap :size="22" :stroke-width="1.2" class="text-slate-700" />
            <div>
              <p class="text-[12px] text-slate-500">还没有账号槽位</p>
              <p class="mt-1 text-[11px] text-slate-600">
                新建槽位绑定住宅节点后，即可一键体检出口环境
              </p>
            </div>
            <button class="hud-btn hud-btn-primary" @click="reset"><Plus :size="12" /> 创建第一个槽位</button>
          </div>
        </div>
      </HudPanel>

      <!-- 编辑面板 -->
      <HudPanel title="槽位配置" dense>
        <div class="space-y-2.5 p-3.5">
          <div class="flex items-center justify-between">
            <span class="hud-label">{{ isNew ? '新建槽位' : '编辑槽位' }}</span>
            <button class="hud-btn h-6 px-2 text-[10.5px]" @click="reset"><Plus :size="10" /> 新建</button>
          </div>

          <label class="block">
            <span class="text-[11px] text-slate-500">名称 *</span>
            <input v-model="form.name" class="hud-input mt-1" placeholder="如 账号A-美国" />
          </label>

          <label class="block">
            <span class="text-[11px] text-slate-500">静态住宅节点 *</span>
            <select v-model="form.residentialId" class="hud-input mt-1">
              <option value="">— 请选择 —</option>
              <option v-for="r in residential" :key="r.id" :value="r.id">
                {{ r.label }}（{{ r.host }}:{{ r.port }}）
              </option>
            </select>
            <span v-if="residential.length === 0" class="mt-1 block text-[10px] text-amber-400/80">
              请先在「静态住宅节点池」导入节点
            </span>
          </label>

          <label class="block">
            <span class="text-[11px] text-slate-500">跨境中转节点（可选）</span>
            <select v-model="form.transitId" class="hud-input mt-1">
              <option value="">— 不绑定 —</option>
              <option v-for="t in transit" :key="t.id" :value="t.id">
                {{ t.label }}（{{ t.host }}:{{ t.port }}）
              </option>
            </select>
          </label>

          <label class="flex cursor-pointer items-start gap-2 rounded border border-[#1c2432] bg-[#0a0e15] px-2.5 py-2">
            <input v-model="form.useTransit" type="checkbox" class="mt-0.5 h-3.5 w-3.5 accent-cyan-500" />
            <span>
              <span class="block text-[11.5px] text-slate-300">开启中转加速（双跳）</span>
              <span class="mt-0.5 block text-[10px] leading-snug text-slate-600">
                生成 out-resi → detour → out-transit 链式转发
              </span>
            </span>
          </label>

          <div class="grid grid-cols-[1fr_86px] gap-2">
            <label class="block">
              <span class="text-[11px] text-slate-500">目标国家</span>
              <input
                v-model="form.targetCountry"
                class="hud-input hud-mono mt-1 uppercase"
                placeholder="US"
                maxlength="2"
              />
            </label>
            <label class="block">
              <span class="text-[11px] text-slate-500">本地端口 *</span>
              <input v-model="form.localPort" class="hud-input hud-mono mt-1" placeholder="24101" inputmode="numeric" />
            </label>
          </div>

          <button class="hud-btn w-full text-[11px]" @click="checkPort">
            <Globe :size="11" /> 检测端口占用
          </button>
          <p v-if="portHint" class="text-[10.5px] text-slate-500">{{ portHint }}</p>

          <button class="hud-btn hud-btn-primary w-full" :disabled="busy" @click="submit">
            <CircleDot :size="12" /> {{ isNew ? '创建槽位' : '保存修改' }}
          </button>

          <div class="space-y-1 border-t border-[#1c2432] pt-2 text-[10px] leading-relaxed text-slate-600">
            <p v-if="selectedResidential">住宅：{{ selectedResidential.host }}:{{ selectedResidential.port }}</p>
            <p v-if="selectedTransit">
              中转：<span :class="PROTOCOL_TONE[selectedTransit.protocol]">{{ selectedTransit.protocol }}</span>
              {{ selectedTransit.host }}:{{ selectedTransit.port }}
            </p>
            <p>所有体检请求经 socks5h 隧道出网，不走本机直连。</p>
          </div>
        </div>
      </HudPanel>
    </div>

    <!-- Phase 4：从比特浏览器同步环境 -->
    <BitbrowserSyncDialog
      v-if="showSync"
      :profiles="unbound"
      :loading="loadingProfiles"
      :busy="busy"
      @close="toggleSync"
      @refresh="emit('refreshUnbound')"
      @submit="submitImport"
    />

    <!-- Phase 4：WARN 二次确认（主进程门禁返回 health_warn 时弹出） -->
    <div
      v-if="launchBlock && launchBlock.forceable"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm"
    >
      <div class="hud-panel w-[440px] overflow-hidden">
        <div class="flex items-start gap-2.5 border-b border-[#1c2432] px-4 py-3">
          <ShieldAlert :size="15" class="mt-0.5 shrink-0 text-amber-400" />
          <div>
            <h3 class="text-[13px] font-semibold text-amber-200">环境体检为 WARN</h3>
            <p class="mt-1 text-[11.5px] leading-relaxed text-slate-400">{{ launchBlock.message }}</p>
          </div>
        </div>
        <div class="flex justify-end gap-2 px-4 py-2.5">
          <button class="hud-btn" @click="emit('dismissBlock')">取消</button>
          <button
            class="hud-btn hud-btn-primary"
            @click="emit('launch', launchBlock.slotId, true); emit('dismissBlock')"
          >
            仍然启动
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
