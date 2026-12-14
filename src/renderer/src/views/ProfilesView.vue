<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { CircleCheck, CircleDot, Copy, Plus, Zap } from '@lucide/vue'
import HudPanel from '../components/HudPanel.vue'
import ProfileEditor from '../components/ProfileEditor.vue'
import type { ProfileView } from '@shared/domain'
import type { ProfileDraft } from '@shared/ipc'

const props = defineProps<{
  profiles: ProfileView[]
  activeId: string | null
  busy: boolean
}>()

const emit = defineEmits<{
  save: [draft: ProfileDraft]
  remove: [id: string]
  activate: [id: string]
  toast: [kind: 'ok' | 'error' | 'warn', message: string]
}>()

const selectedId = ref<string | null>(null)
const creating = ref(false)
const lastCount = ref(props.profiles.length)

/**
 * 默认选中：优先当前激活档案，其次第一条。
 * 避免用户进入页面只看到空面板，需要额外一次点击才能看到内容。
 */
watch(
  [() => props.profiles, () => props.activeId],
  ([list, activeId]) => {
    // 新建保存成功后：自动选中新增项并退出新建态
    if (creating.value && list.length > lastCount.value) {
      const newest = list.reduce((a, b) => (a.createdAt >= b.createdAt ? a : b))
      selectedId.value = newest.id
      creating.value = false
      lastCount.value = list.length
      return
    }
    lastCount.value = list.length
    if (creating.value) return
    if (selectedId.value && list.some((p) => p.id === selectedId.value)) return
    const fallback = list.find((p) => p.id === activeId) ?? list[0] ?? null
    selectedId.value = fallback ? fallback.id : null
  },
  { immediate: true, deep: true },
)

const selected = computed(() =>
  creating.value ? null : (props.profiles.find((p) => p.id === selectedId.value) ?? null),
)

const editorOpen = computed(() => creating.value || selectedId.value !== null)

function select(id: string): void {
  creating.value = false
  selectedId.value = id
}

function openCreate(): void {
  creating.value = true
  selectedId.value = null
}

function closeEditor(): void {
  creating.value = false
  selectedId.value = null
}

function submit(draft: ProfileDraft): void {
  emit('save', draft)
}

/** 删除后关闭编辑器，避免停留在已不存在的档案上 */
function requestRemove(id: string): void {
  creating.value = false
  selectedId.value = null
  lastCount.value = props.profiles.length - 1
  emit('remove', id)
}

const TYPE_TONE: Record<string, string> = {
  direct: 'text-slate-400 border-slate-700',
  socks: 'text-sky-300 border-sky-800',
  http: 'text-sky-300 border-sky-800',
  shadowsocks: 'text-violet-300 border-violet-800',
  vmess: 'text-cyan-300 border-cyan-800',
  vless: 'text-cyan-300 border-cyan-800',
  trojan: 'text-emerald-300 border-emerald-800',
  hysteria2: 'text-amber-300 border-amber-800',
}

async function copyId(id: string): Promise<void> {
  await navigator.clipboard.writeText(id)
  emit('toast', 'ok', '已复制档案 ID')
}
</script>

<template>
  <div class="grid h-full grid-cols-[380px_1fr] gap-3">
    <HudPanel title="配置档案" :subtitle="`共 ${profiles.length} 条`" dense>
      <template #actions>
        <button class="hud-btn hud-btn-primary" @click="openCreate"><Plus :size="12" /> 新建</button>
      </template>

      <ul class="divide-y divide-[#151c27]">
        <li
          v-for="p in profiles"
          :key="p.id"
          class="group relative cursor-pointer px-3.5 py-2.5 transition"
          :class="
            p.id === selectedId
              ? 'bg-cyan-500/[0.07]'
              : 'hover:bg-[#11161f]'
          "
          @click="select(p.id)"
        >
          <span
            v-if="p.id === selectedId"
            class="absolute left-0 top-0 h-full w-[2px] bg-cyan-400"
          />
          <div class="flex items-center gap-2">
            <span
              class="hud-mono shrink-0 rounded border px-1.5 py-[1px] text-[9.5px] uppercase tracking-wider"
              :class="TYPE_TONE[p.type] ?? 'text-slate-400 border-slate-700'"
            >
              {{ p.type }}
            </span>
            <span class="min-w-0 flex-1 truncate text-[12.5px] font-medium" :class="p.enabled ? 'text-slate-200' : 'text-slate-500 line-through'">
              {{ p.name }}
            </span>
            <span
              v-if="p.id === activeId"
              class="flex shrink-0 items-center gap-1 rounded border border-emerald-800 bg-emerald-950/50 px-1.5 py-[1px]"
            >
              <CircleCheck :size="9" class="text-emerald-400" />
              <span class="hud-label text-[8.5px] text-emerald-400">ACTIVE</span>
            </span>
            <CircleDot v-else-if="p.enabled" :size="10" class="shrink-0 text-cyan-700" />
          </div>
          <div class="mt-1 flex items-center justify-between">
            <span class="hud-mono truncate text-[10.5px] text-slate-600">
              {{ p.type === 'direct' ? 'DIRECT' : `${p.server}:${p.serverPort}` }}
            </span>
            <button
              class="no-drag shrink-0 opacity-0 transition group-hover:opacity-100"
              title="复制 ID"
              @click.stop="copyId(p.id)"
            >
              <Copy :size="10" class="text-slate-600 hover:text-cyan-400" />
            </button>
          </div>
        </li>
        <li v-if="profiles.length === 0" class="px-3.5 py-10 text-center">
          <p class="text-[12px] text-slate-500">还没有配置档案</p>
          <button class="hud-btn hud-btn-primary mt-3" @click="openCreate">
            <Plus :size="12" /> 创建第一个档案
          </button>
        </li>
      </ul>

      <template #footer>
        <div class="flex items-center justify-between">
          <span class="hud-label">凭据由主进程保管</span>
          <button
            v-if="selected && selected.id !== activeId"
            class="hud-btn hud-btn-primary"
            :disabled="busy"
            @click="emit('activate', selected.id)"
          >
            <Zap :size="12" /> 激活
          </button>
          <span v-else-if="selected" class="hud-label text-emerald-500">当前激活</span>
        </div>
      </template>
    </HudPanel>

    <HudPanel :title="editorOpen ? '' : '出站详情'" dense class="min-h-0">
      <ProfileEditor
        v-if="editorOpen"
        :profile="selected"
        :saving="busy"
        @submit="submit"
        @cancel="closeEditor"
        @remove="requestRemove"
      />
      <div v-else class="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <div class="hud-mono text-[11px] tracking-[0.2em] text-slate-700">NO SELECTION</div>
        <p class="max-w-[300px] text-[11.5px] leading-relaxed text-slate-600">
          从左侧选择一个配置档案进行编辑，或新建档案。凭据类字段由主进程保管，不会回传到界面。
        </p>
      </div>
    </HudPanel>
  </div>
</template>
