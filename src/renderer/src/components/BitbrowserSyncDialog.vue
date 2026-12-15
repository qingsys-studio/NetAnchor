<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Check, Loader2, RefreshCw, X } from '@lucide/vue'
import {
  SLOT_PLATFORM_LABELS,
  SLOT_PORT_RANGE_START,
  type BitBrowserProfile,
  type ResidentialNodeView,
  type SlotPlatform,
  type TransitNodeView,
} from '@shared/domain'
import type { BitbrowserImportPayload } from '@shared/ipc'
import { inferCountryCode } from '@shared/countryHint'

const props = defineProps<{
  profiles: BitBrowserProfile[]
  residential: ResidentialNodeView[]
  transit: TransitNodeView[]
  loading: boolean
  offline: boolean
  busy: boolean
}>()

const emit = defineEmits<{
  close: []
  refresh: []
  submit: [payload: BitbrowserImportPayload]
}>()

const selected = ref<Set<string>>(new Set())
const platformOf = ref<Record<string, SlotPlatform>>({})
const handleOf = ref<Record<string, string>>({})
const residentialId = ref('')
const transitId = ref('')
const useTransit = ref(true)
const targetCountry = ref('')

const PLATFORMS: SlotPlatform[] = ['x', 'facebook', 'tiktok', 'ecommerce', 'other']

const allSelected = computed(
  () => props.profiles.length > 0 && props.profiles.every((profile) => selected.value.has(profile.id)),
)

const canSubmit = computed(
  () =>
    selected.value.size > 0 &&
    residentialId.value.length > 0 &&
    (!useTransit.value || transitId.value.length > 0) &&
    !props.busy,
)

function firstTransit(): TransitNodeView | null {
  return props.transit.find((node) => node.enabled) ?? props.transit[0] ?? null
}

function applyNodeDefaults(): void {
  const node = props.residential.find((item) => item.id === residentialId.value)
  if (node) {
    targetCountry.value = inferCountryCode({ label: node.label, username: node.username })
  }
  const transit = firstTransit()
  if (transit) {
    transitId.value = transit.id
    useTransit.value = true
  } else {
    transitId.value = ''
    useTransit.value = false
  }
}

function toggle(id: string): void {
  const next = new Set(selected.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  selected.value = next
  if (!platformOf.value[id]) platformOf.value = { ...platformOf.value, [id]: 'x' }
}

function toggleAll(): void {
  if (allSelected.value) {
    selected.value = new Set()
    return
  }
  const next = new Set(props.profiles.map((profile) => profile.id))
  selected.value = next
  const platforms = { ...platformOf.value }
  for (const profile of props.profiles) if (!platforms[profile.id]) platforms[profile.id] = 'x'
  platformOf.value = platforms
}

function submit(): void {
  if (!canSubmit.value) return
  const items = props.profiles
    .filter((profile) => selected.value.has(profile.id))
    .map((profile) => ({
      bitbrowserId: profile.id,
      name: profile.name,
      platform: platformOf.value[profile.id] ?? 'other',
      accountHandle: handleOf.value[profile.id] ?? '',
    }))
  if (items.length === 0) return
  emit('submit', {
    residentialId: residentialId.value,
    transitId: transitId.value || null,
    useTransit: useTransit.value,
    targetCountry: targetCountry.value.trim().toUpperCase(),
    items,
  })
}

onMounted(() => {
  const first = props.residential[0]
  if (first) residentialId.value = first.id
  applyNodeDefaults()
  emit('refresh')
})
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm">
    <div class="hud-panel flex max-h-[84vh] w-[820px] flex-col overflow-hidden">
      <header class="flex items-center justify-between border-b border-[#1c2432] px-4 py-3">
        <div>
          <h2 class="text-[13.5px] font-semibold text-slate-100">从比特浏览器同步环境</h2>
          <p class="mt-0.5 text-[11px] text-slate-500">
            勾选未绑定的环境，本地端口自 {{ SLOT_PORT_RANGE_START }} 起自动分配
          </p>
        </div>
        <div class="flex items-center gap-1.5">
          <button class="hud-btn h-7 px-2" type="button" :disabled="loading" @click="emit('refresh')">
            <RefreshCw :size="12" :class="loading ? 'animate-spin' : ''" />
          </button>
          <button class="hud-btn h-7 px-2" type="button" @click="emit('close')"><X :size="13" /></button>
        </div>
      </header>

      <div class="grid grid-cols-2 gap-2.5 border-b border-[#1c2432] px-4 py-3">
        <label class="block">
          <span class="text-[11px] text-slate-500">静态住宅节点（必选）</span>
          <select v-model="residentialId" class="hud-input mt-1" @change="applyNodeDefaults">
            <option value="">— 请选择 —</option>
            <option v-for="node in residential" :key="node.id" :value="node.id">
              {{ node.label }}（{{ node.host }}:{{ node.port }}）
            </option>
          </select>
        </label>
        <label class="block">
          <span class="text-[11px] text-slate-500">跨境中转节点（可选）</span>
          <select v-model="transitId" class="hud-input mt-1">
            <option value="">— 不绑定 —</option>
            <option v-for="node in transit" :key="node.id" :value="node.id">
              {{ node.label }}（{{ node.host }}:{{ node.port }}）
            </option>
          </select>
        </label>
        <label class="block">
          <span class="text-[11px] text-slate-500">目标国家</span>
          <input v-model="targetCountry" class="hud-input hud-mono mt-1 uppercase" maxlength="2" placeholder="JP" />
        </label>
        <label class="flex cursor-pointer items-center gap-2 self-end rounded border border-[#1c2432] bg-[#0a0e15] px-2.5 py-2">
          <input v-model="useTransit" type="checkbox" class="h-3.5 w-3.5 accent-cyan-500" />
          <span class="text-[11.5px] text-slate-300">开启中转加速（双跳）</span>
        </label>
        <p v-if="residential.length === 0" class="col-span-2 text-[10.5px] text-amber-300/90">
          请先在「静态住宅节点池」导入节点，否则无法创建槽位
        </p>
      </div>

      <div class="min-h-0 flex-1 overflow-auto">
        <div v-if="loading" class="flex items-center justify-center gap-2 py-16 text-slate-500">
          <Loader2 :size="16" class="animate-spin" />
          <span class="text-[12px]">正在读取环境列表…</span>
        </div>

        <p v-else-if="offline" class="px-6 py-16 text-center text-[12px] leading-relaxed text-amber-300">
          比特浏览器未启动或本地 API 未连接
        </p>

        <div v-else-if="profiles.length === 0" class="flex flex-col items-center justify-center gap-2 py-16">
          <p class="text-[12px] text-slate-500">没有可同步的环境</p>
          <p class="text-[11px] text-slate-600">环境可能已全部绑定到其它槽位</p>
        </div>

        <table v-else class="w-full">
          <thead class="sticky top-0 z-10 bg-[#0b0f16]">
            <tr class="text-left">
              <th class="w-[46px] px-3 py-2">
                <input
                  type="checkbox"
                  class="h-3.5 w-3.5 accent-cyan-500"
                  :checked="allSelected"
                  @change="toggleAll"
                />
              </th>
              <th class="hud-label px-2 py-2 font-semibold">环境名称</th>
              <th class="hud-label px-2 py-2 font-semibold">平台</th>
              <th class="hud-label px-2 py-2 font-semibold">账号标识</th>
              <th class="hud-label px-2 py-2 font-semibold">当前代理</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-[#151c27]">
            <tr
              v-for="profile in profiles"
              :key="profile.id"
              class="cursor-pointer transition hover:bg-[#11161f]"
              :class="selected.has(profile.id) ? 'bg-cyan-500/[0.06]' : ''"
              @click="toggle(profile.id)"
            >
              <td class="px-3 py-2">
                <span
                  class="flex h-3.5 w-3.5 items-center justify-center rounded border"
                  :class="selected.has(profile.id) ? 'border-cyan-500 bg-cyan-500/20' : 'border-[#2a3547]'"
                >
                  <Check v-if="selected.has(profile.id)" :size="10" class="text-cyan-300" />
                </span>
              </td>
              <td class="px-2 py-2">
                <div class="truncate text-[12px] text-slate-200">{{ profile.name }}</div>
                <div class="hud-mono truncate text-[9.5px] text-slate-600">{{ profile.id }}</div>
              </td>
              <td class="px-2 py-2" @click.stop>
                <select
                  v-model="platformOf[profile.id]"
                  class="hud-input h-6 py-0 text-[10.5px]"
                  :disabled="!selected.has(profile.id)"
                >
                  <option v-for="platform in PLATFORMS" :key="platform" :value="platform">
                    {{ SLOT_PLATFORM_LABELS[platform] }}
                  </option>
                </select>
              </td>
              <td class="px-2 py-2" @click.stop>
                <input
                  v-model="handleOf[profile.id]"
                  class="hud-input h-6 py-0 text-[10.5px]"
                  placeholder="@username"
                  :disabled="!selected.has(profile.id)"
                />
              </td>
              <td class="hud-mono px-2 py-2 text-[10px] text-slate-500">
                {{ profile.proxyHost ? `${profile.proxyType ?? ''}${profile.proxyHost}:${profile.proxyPort ?? ''}` : '未设置' }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <footer class="flex items-center justify-between border-t border-[#1c2432] px-4 py-2.5">
        <span class="hud-mono text-[11px] text-slate-500">已选 {{ selected.size }} / {{ profiles.length }}</span>
        <div class="flex items-center gap-2">
          <button class="hud-btn" type="button" @click="emit('close')">取消</button>
          <button class="hud-btn hud-btn-primary" type="button" :disabled="!canSubmit" @click="submit">
            创建 {{ selected.size }} 个槽位
          </button>
        </div>
      </footer>
    </div>
  </div>
</template>
