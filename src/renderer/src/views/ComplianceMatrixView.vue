<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  Activity,
  ArrowRightLeft,
  CircleDot,
  Loader2,
  MonitorPlay,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash,
  Zap,
} from '@lucide/vue'
import HudPanel from '../components/HudPanel.vue'
import BitbrowserSyncDialog from '../components/BitbrowserSyncDialog.vue'
import SlotDrawer, { type SlotForm } from '../components/SlotDrawer.vue'
import {
  ASN_KIND_LABELS,
  SLOT_PLATFORM_LABELS,
  SLOT_PORT_RANGE_START,
  type BitBrowserProfile,
  type ComplianceCheck,
  type ResidentialNodeView,
  type TransitNodeView,
} from '@shared/domain'
import type { BitbrowserImportPayload, SlotMatrixRow } from '@shared/ipc'
import type { LaunchBlock } from '../stores/phase4'
import { inferCountryCode } from '@shared/countryHint'

const props = defineProps<{
  rows: SlotMatrixRow[]
  residential: ResidentialNodeView[]
  transit: TransitNodeView[]
  checking: Record<string, boolean>
  busy: boolean
  bitbrowserOnline: boolean
  bitbrowserOffline: boolean
  sidecarRunning: boolean
  unbound: BitBrowserProfile[]
  loadingProfiles: boolean
  syncing: Record<string, boolean>
  launching: Record<string, boolean>
  launchBlock: LaunchBlock | null
  saveSlot: (draft: Record<string, unknown>) => Promise<boolean>
  removeSlot: (id: string) => Promise<boolean>
  importProfiles: (payload: BitbrowserImportPayload) => Promise<boolean>
  loadBindOptions: () => Promise<'online' | 'offline'>
  probeSlotPort: (port: number) => Promise<{ available: boolean; reason: string | null } | null>
}>()

const emit = defineEmits<{
  toggleTransit: [id: string, useTransit: boolean]
  check: [id: string]
  applyConfig: []
  openSync: []
  closeSync: []
  refreshUnbound: []
  syncProxy: [id: string]
  launch: [id: string, forceWarn: boolean]
  dismissBlock: []
}>()

const editingId = ref<string | null>(null)
const drawerOpen = ref(false)
const portHint = ref('')
const showSync = ref(false)
const bindRow = ref<SlotMatrixRow | null>(null)
const hoverBlockSlot = ref<string | null>(null)

function blankForm(): SlotForm {
  const transit = firstTransit(props.transit)
  return {
    name: '',
    residentialId: '',
    transitId: transit?.id ?? '',
    useTransit: transit !== null,
    targetCountry: '',
    localPort: String(suggestPort(props.rows)),
    enabled: true,
    bitbrowserId: '',
    bitbrowserName: '',
  }
}

const form = ref<SlotForm>(blankForm())
const isNew = computed(() => editingId.value === null)

const drawerProfiles = computed(() => {
  const list = [...props.unbound]
  const id = form.value.bitbrowserId
  if (id && !list.some((item) => item.id === id)) {
    list.unshift({
      id,
      name: form.value.bitbrowserName || id,
      remark: '',
      proxyHost: null,
      proxyPort: null,
      proxyType: null,
    })
  }
  return list
})

function firstTransit(list: TransitNodeView[]): TransitNodeView | null {
  return list.find((node) => node.enabled) ?? list[0] ?? null
}

function suggestPort(rows: SlotMatrixRow[]): number {
  const taken = new Set(rows.map((row) => row.slot.localPort))
  let port = SLOT_PORT_RANGE_START
  while (taken.has(port) && port < 65535) port += 1
  return port
}

function closeDrawer(): void {
  drawerOpen.value = false
  editingId.value = null
  portHint.value = ''
}

function openCreate(): void {
  editingId.value = null
  form.value = blankForm()
  portHint.value = ''
  drawerOpen.value = true
  void props.loadBindOptions()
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
    bitbrowserId: slot.bitbrowserId ?? '',
    bitbrowserName: slot.bitbrowserName ?? '',
  }
  portHint.value = ''
  drawerOpen.value = true
  void props.loadBindOptions()
}

function onResidentialChange(): void {
  const node = props.residential.find((item) => item.id === form.value.residentialId)
  if (!node) return
  form.value.targetCountry = inferCountryCode({ label: node.label, username: node.username })
  const transit = firstTransit(props.transit)
  if (transit) {
    form.value.transitId = transit.id
    form.value.useTransit = true
  }
}

async function submit(): Promise<void> {
  const ok = await props.saveSlot({
    id: editingId.value ?? undefined,
    name: form.value.name,
    residentialId: form.value.residentialId || null,
    transitId: form.value.transitId || null,
    useTransit: form.value.useTransit,
    targetCountry: form.value.targetCountry,
    localPort: form.value.localPort === '' ? 0 : Number(form.value.localPort),
    enabled: form.value.enabled,
    bitbrowserId: form.value.bitbrowserId || null,
    bitbrowserName: form.value.bitbrowserId ? form.value.bitbrowserName || null : null,
  })
  if (ok) closeDrawer()
}

async function onRemove(id: string): Promise<void> {
  const ok = await props.removeSlot(id)
  if (ok && editingId.value === id) closeDrawer()
}

async function checkPort(): Promise<void> {
  const port = form.value.localPort === '' ? 0 : Number(form.value.localPort)
  if (!Number.isInteger(port) || port < 1) {
    portHint.value = '请先填写 1-65535 的端口'
    return
  }
  const result = await props.probeSlotPort(port)
  if (!result) {
    portHint.value = ''
    return
  }
  portHint.value = result.available ? `端口 ${port} 可用` : `端口 ${port} 不可用：${result.reason ?? '已被占用'}`
}

async function openBind(row: SlotMatrixRow): Promise<void> {
  bindRow.value = row
  await props.loadBindOptions()
}

function closeBind(): void {
  bindRow.value = null
}

async function confirmBind(profile: BitBrowserProfile): Promise<void> {
  const row = bindRow.value
  if (!row) return
  const slot = row.slot
  const ok = await props.saveSlot({
    id: slot.id,
    name: slot.name,
    residentialId: slot.residentialId,
    transitId: slot.transitId,
    useTransit: slot.useTransit,
    targetCountry: slot.targetCountry,
    localPort: slot.localPort,
    enabled: slot.enabled,
    bitbrowserId: profile.id,
    bitbrowserName: profile.name,
    accountHandle: slot.accountHandle,
    notes: slot.notes,
    platform: slot.platform,
  })
  if (ok) closeBind()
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

function launchState(row: SlotMatrixRow): { disabled: boolean; reason: string | null } {
  if (!row.slot.bitbrowserId) return { disabled: true, reason: '未绑定比特浏览器环境' }
  if (!props.sidecarRunning) return { disabled: true, reason: 'sing-box Sidecar 未运行，无法建立隔离隧道' }
  const status = row.slot.healthStatus || row.latest?.status || ''
  if (!status) return { disabled: true, reason: '尚未体检，请先点击「一键体检」' }
  if (status === 'BLOCK') return { disabled: true, reason: '体检结果为 BLOCK，已禁用启动' }
  return { disabled: false, reason: null }
}

function onLaunch(row: SlotMatrixRow): void {
  const state = launchState(row)
  if (state.disabled) return
  const status = row.slot.healthStatus || row.latest?.status || ''
  emit('launch', row.slot.id, status === 'WARN')
}

function toggleSync(): void {
  showSync.value = !showSync.value
  if (showSync.value) emit('openSync')
  else emit('closeSync')
}

async function submitImport(payload: BitbrowserImportPayload): Promise<void> {
  const ok = await props.importProfiles(payload)
  if (ok) {
    showSync.value = false
    emit('closeSync')
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  if (bindRow.value) {
    closeBind()
    return
  }
  if (showSync.value) {
    toggleSync()
    return
  }
  if (drawerOpen.value) closeDrawer()
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))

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

    <HudPanel class="min-h-0 flex-1" title="账号隔离矩阵" :subtitle="`${rows.length} 个槽位 · 全部经 socks5h 隧道探测`" dense>
      <template #actions>
        <button class="hud-btn h-6 px-2 text-[11px]" type="button" :disabled="busy" @click="emit('applyConfig')">
          <RefreshCw :size="11" /> 应用配置
        </button>
        <button
          class="hud-btn h-6 px-2 text-[11px]"
          type="button"
          :class="bitbrowserOnline ? '' : 'opacity-70'"
          :disabled="busy"
          @click="toggleSync"
        >
          <MonitorPlay :size="11" /> 从比特浏览器同步
          <span class="ml-1 h-1.5 w-1.5 rounded-full" :class="bitbrowserOnline ? 'bg-emerald-400' : 'bg-rose-400'" />
        </button>
        <button class="hud-btn hud-btn-primary h-6 px-2 text-[11px]" type="button" @click="openCreate">
          <Plus :size="11" /> 新建槽位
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
              <th class="hud-label px-2 py-1.5 text-right font-semibold">操作</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-[#151c27]">
            <tr
              v-for="row in rows"
              :key="row.slot.id"
              class="transition hover:bg-[#11161f]"
              :class="drawerOpen && editingId === row.slot.id ? 'bg-cyan-500/[0.06]' : ''"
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
                <div v-if="row.slot.bitbrowserId" class="min-w-0">
                  <div class="truncate text-[10.5px] text-slate-300">
                    {{ row.slot.bitbrowserName || row.slot.bitbrowserId }}
                  </div>
                  <div class="hud-mono truncate text-[9px] text-slate-600">
                    {{ row.slot.bitbrowserId.slice(0, 12) }}
                  </div>
                </div>
                <button
                  v-else
                  class="rounded border border-amber-900/70 bg-amber-950/30 px-1.5 py-[1px] text-[10px] text-amber-300 transition hover:bg-amber-950/60"
                  type="button"
                  @click="openBind(row)"
                >
                  未绑定
                </button>
              </td>
              <td class="hud-mono px-2 py-2 text-[11px] text-slate-300">
                {{ row.latest?.egressIp ?? '—' }}
              </td>
              <td class="px-2 py-2">
                <div v-if="row.latest?.countryCode" class="flex items-center gap-1">
                  <span
                    class="hud-mono rounded border px-1.5 py-[1px] text-[9.5px]"
                    :class="row.latest.countryMatched ? 'border-emerald-800 text-emerald-300' : 'border-rose-800 text-rose-300'"
                  >
                    {{ row.latest.countryCode }}
                  </span>
                  <span v-if="row.slot.targetCountry" class="text-[9px] text-slate-600">/{{ row.slot.targetCountry }}</span>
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
                  class="flex items-center gap-1 rounded border px-1.5 py-[2px] text-[9.5px] transition"
                  type="button"
                  :class="
                    row.slot.useTransit
                      ? 'border-cyan-800 bg-cyan-950/40 text-cyan-300'
                      : 'border-[#2a3547] text-slate-500 hover:border-slate-600'
                  "
                  :disabled="busy"
                  :title="row.slot.useTransit ? '点击切换为直连' : '点击切换为双跳加速'"
                  @click="emit('toggleTransit', row.slot.id, !row.slot.useTransit)"
                >
                  <ArrowRightLeft :size="9" />
                  {{ row.slot.useTransit ? '双跳' : '直连' }}
                </button>
              </td>
              <td class="px-2 py-2 text-right">
                <div class="flex items-center justify-end gap-1">
                  <button
                    class="rounded p-1 text-slate-500 transition hover:bg-[#151c27] hover:text-cyan-300"
                    type="button"
                    title="编辑槽位"
                    @click="startEdit(row)"
                  >
                    <Pencil :size="11" />
                  </button>
                  <button
                    class="flex items-center gap-1 rounded border border-cyan-900/70 bg-cyan-950/30 px-1.5 py-[2px] text-[9.5px] text-cyan-300 transition hover:bg-cyan-950/60"
                    type="button"
                    :disabled="checking[row.slot.id]"
                    title="四维环境体检"
                    @click="emit('check', row.slot.id)"
                  >
                    <Activity :size="9" :class="checking[row.slot.id] ? 'animate-pulse' : ''" />
                    {{ checking[row.slot.id] ? '检测中' : '体检' }}
                  </button>
                  <button
                    class="flex items-center gap-1 rounded border border-[#2a3547] px-1.5 py-[2px] text-[9.5px] text-slate-400 transition hover:border-slate-500 hover:text-slate-200"
                    type="button"
                    :disabled="syncing[row.slot.id] || !row.slot.bitbrowserId"
                    title="把隔离端口写入比特环境代理"
                    @click="emit('syncProxy', row.slot.id)"
                  >
                    <RefreshCw :size="9" :class="syncing[row.slot.id] ? 'animate-spin' : ''" />
                    代理
                  </button>
                  <span class="relative" @mouseenter="hoverBlockSlot = row.slot.id" @mouseleave="hoverBlockSlot = null">
                    <button
                      class="flex items-center gap-1 rounded border px-1.5 py-[2px] text-[9.5px] transition"
                      type="button"
                      :class="
                        launchState(row).disabled
                          ? 'cursor-not-allowed border-[#232b38] text-slate-600'
                          : 'border-emerald-900/70 bg-emerald-950/30 text-emerald-300 hover:bg-emerald-950/60'
                      "
                      :disabled="launchState(row).disabled || launching[row.slot.id]"
                      @click="onLaunch(row)"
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
                    class="rounded p-1 transition hover:bg-rose-950/50"
                    type="button"
                    title="删除槽位"
                    @click="onRemove(row.slot.id)"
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
            <p class="mt-1 text-[11px] text-slate-600">新建槽位绑定住宅节点后，即可一键体检出口环境</p>
          </div>
          <button class="hud-btn hud-btn-primary" type="button" @click="openCreate"><Plus :size="12" /> 创建第一个槽位</button>
        </div>
      </div>
    </HudPanel>

    <SlotDrawer
      v-model="form"
      :open="drawerOpen"
      :is-new="isNew"
      :residential="residential"
      :transit="transit"
      :profiles="drawerProfiles"
      :profiles-loading="loadingProfiles"
      :profiles-offline="bitbrowserOffline"
      :busy="busy"
      :port-hint="portHint"
      @close="closeDrawer"
      @save="submit"
      @probe-port="checkPort"
      @residential-change="onResidentialChange"
    />

    <BitbrowserSyncDialog
      v-if="showSync"
      :profiles="unbound"
      :residential="residential"
      :transit="transit"
      :loading="loadingProfiles"
      :busy="busy"
      @close="toggleSync"
      @refresh="emit('refreshUnbound')"
      @submit="submitImport"
    />

    <div
      v-if="bindRow"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm"
      @click.self="closeBind"
    >
      <div class="hud-panel flex max-h-[70vh] w-[420px] flex-col overflow-hidden">
        <header class="border-b border-[#1c2432] px-4 py-3">
          <h3 class="text-[13px] font-semibold text-slate-100">绑定比特环境</h3>
          <p class="mt-0.5 text-[11px] text-slate-500">为「{{ bindRow.slot.name }}」选择一个尚未占用的环境</p>
        </header>
        <div class="min-h-0 flex-1 overflow-auto">
          <div v-if="loadingProfiles" class="flex items-center justify-center gap-2 py-10 text-slate-500">
            <Loader2 :size="15" class="animate-spin" />
            <span class="text-[12px]">正在读取环境列表…</span>
          </div>
          <p v-else-if="bitbrowserOffline" class="px-4 py-8 text-center text-[12px] leading-relaxed text-amber-300">
            比特浏览器未启动或本地 API 未连接
          </p>
          <p v-else-if="unbound.length === 0" class="px-4 py-8 text-center text-[12px] text-slate-500">
            没有可绑定的环境
          </p>
          <ul v-else class="divide-y divide-[#151c27]">
            <li v-for="profile in unbound" :key="profile.id">
              <button
                class="flex w-full flex-col items-start px-4 py-2.5 text-left transition hover:bg-[#11161f]"
                type="button"
                :disabled="busy"
                @click="confirmBind(profile)"
              >
                <span class="truncate text-[12px] text-slate-200">{{ profile.name }}</span>
                <span class="hud-mono truncate text-[10px] text-slate-600">{{ profile.id }}</span>
              </button>
            </li>
          </ul>
        </div>
        <footer class="flex justify-end border-t border-[#1c2432] px-4 py-2.5">
          <button class="hud-btn" type="button" @click="closeBind">取消</button>
        </footer>
      </div>
    </div>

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
          <button class="hud-btn" type="button" @click="emit('dismissBlock')">取消</button>
          <button
            class="hud-btn hud-btn-primary"
            type="button"
            @click="emit('launch', launchBlock.slotId, true); emit('dismissBlock')"
          >
            仍然启动
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
