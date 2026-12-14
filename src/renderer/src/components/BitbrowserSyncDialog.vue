<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Check, Loader2, RefreshCw, X } from '@lucide/vue'
import { SLOT_PLATFORM_LABELS, SLOT_PORT_RANGE_START, type BitBrowserProfile, type SlotPlatform } from '@shared/domain'

const props = defineProps<{
  profiles: BitBrowserProfile[]
  loading: boolean
  busy: boolean
}>()

const emit = defineEmits<{
  close: []
  refresh: []
  submit: [items: { bitbrowserId: string; name: string; platform: string; accountHandle: string }[]]
}>()

const selected = ref<Set<string>>(new Set())
const platformOf = ref<Record<string, SlotPlatform>>({})
const handleOf = ref<Record<string, string>>({})

const PLATFORMS: SlotPlatform[] = ['x', 'facebook', 'tiktok', 'ecommerce', 'other']

const allSelected = computed(
  () => props.profiles.length > 0 && props.profiles.every((p) => selected.value.has(p.id)),
)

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
  const next = new Set(props.profiles.map((p) => p.id))
  selected.value = next
  const platforms = { ...platformOf.value }
  for (const p of props.profiles) if (!platforms[p.id]) platforms[p.id] = 'x'
  platformOf.value = platforms
}

function submit(): void {
  const items = props.profiles
    .filter((p) => selected.value.has(p.id))
    .map((p) => ({
      bitbrowserId: p.id,
      name: p.name,
      platform: platformOf.value[p.id] ?? 'other',
      accountHandle: handleOf.value[p.id] ?? '',
    }))
  if (items.length === 0) return
  emit('submit', items)
}

onMounted(() => emit('refresh'))
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm">
    <div class="hud-panel flex max-h-[84vh] w-[760px] flex-col overflow-hidden">
      <header class="flex items-center justify-between border-b border-[#1c2432] px-4 py-3">
        <div>
          <h2 class="text-[13.5px] font-semibold text-slate-100">从比特浏览器同步环境</h2>
          <p class="mt-0.5 text-[11px] text-slate-500">
            勾选未绑定的环境，本地端口自 {{ SLOT_PORT_RANGE_START }} 起自动分配
          </p>
        </div>
        <div class="flex items-center gap-1.5">
          <button class="hud-btn h-7 px-2" :disabled="loading" @click="emit('refresh')">
            <RefreshCw :size="12" :class="loading ? 'animate-spin' : ''" />
          </button>
          <button class="hud-btn h-7 px-2" @click="emit('close')"><X :size="13" /></button>
        </div>
      </header>

      <div class="min-h-0 flex-1 overflow-auto">
        <div v-if="loading" class="flex items-center justify-center gap-2 py-16 text-slate-500">
          <Loader2 :size="16" class="animate-spin" />
          <span class="text-[12px]">正在读取环境列表…</span>
        </div>

        <div v-else-if="profiles.length === 0" class="flex flex-col items-center justify-center gap-2 py-16">
          <p class="text-[12px] text-slate-500">没有可同步的环境</p>
          <p class="text-[11px] text-slate-600">请确认比特浏览器已启动，且环境未被其它槽位绑定</p>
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
              v-for="p in profiles"
              :key="p.id"
              class="cursor-pointer transition hover:bg-[#11161f]"
              :class="selected.has(p.id) ? 'bg-cyan-500/[0.06]' : ''"
              @click="toggle(p.id)"
            >
              <td class="px-3 py-2">
                <span
                  class="flex h-3.5 w-3.5 items-center justify-center rounded border"
                  :class="selected.has(p.id) ? 'border-cyan-500 bg-cyan-500/20' : 'border-[#2a3547]'"
                >
                  <Check v-if="selected.has(p.id)" :size="10" class="text-cyan-300" />
                </span>
              </td>
              <td class="px-2 py-2">
                <div class="truncate text-[12px] text-slate-200">{{ p.name }}</div>
                <div class="hud-mono truncate text-[9.5px] text-slate-600">{{ p.id }}</div>
              </td>
              <td class="px-2 py-2" @click.stop>
                <select
                  v-model="platformOf[p.id]"
                  class="hud-input h-6 py-0 text-[10.5px]"
                  :disabled="!selected.has(p.id)"
                >
                  <option v-for="pl in PLATFORMS" :key="pl" :value="pl">{{ SLOT_PLATFORM_LABELS[pl] }}</option>
                </select>
              </td>
              <td class="px-2 py-2" @click.stop>
                <input
                  v-model="handleOf[p.id]"
                  class="hud-input h-6 py-0 text-[10.5px]"
                  placeholder="@username"
                  :disabled="!selected.has(p.id)"
                />
              </td>
              <td class="hud-mono px-2 py-2 text-[10px] text-slate-500">
                {{ p.proxyHost ? `${p.proxyType ?? ''}${p.proxyHost}:${p.proxyPort ?? ''}` : '未设置' }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <footer class="flex items-center justify-between border-t border-[#1c2432] px-4 py-2.5">
        <span class="hud-mono text-[11px] text-slate-500">已选 {{ selected.size }} / {{ profiles.length }}</span>
        <div class="flex items-center gap-2">
          <button class="hud-btn" @click="emit('close')">取消</button>
          <button class="hud-btn hud-btn-primary" :disabled="busy || selected.size === 0" @click="submit">
            创建 {{ selected.size }} 个槽位
          </button>
        </div>
      </footer>
    </div>
  </div>
</template>
