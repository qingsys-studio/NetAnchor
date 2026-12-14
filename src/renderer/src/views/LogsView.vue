<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { Eraser, Terminal } from '@lucide/vue'
import HudPanel from '../components/HudPanel.vue'
import type { LogLine } from '@shared/domain'

const props = defineProps<{ logs: LogLine[] }>()
const emit = defineEmits<{ clear: []; openRuntime: [] }>()

const scroller = ref<HTMLElement | null>(null)
const autoScroll = ref(true)
const filter = ref('')

const LEVEL_TONE: Record<string, string> = {
  trace: 'text-slate-600',
  debug: 'text-slate-500',
  info: 'text-cyan-400/90',
  warn: 'text-amber-400',
  error: 'text-rose-400',
  fatal: 'text-rose-300',
  stream: 'text-slate-400',
}

const filtered = computed(() => {
  const term = filter.value.trim().toLowerCase()
  if (term.length === 0) return props.logs
  return props.logs.filter(
    (l) =>
      l.message.toLowerCase().includes(term) ||
      l.scope.toLowerCase().includes(term) ||
      l.level.toLowerCase().includes(term),
  )
})

const counts = computed(() => {
  const acc: Record<string, number> = {}
  for (const l of props.logs) acc[l.level] = (acc[l.level] ?? 0) + 1
  return acc
})

function timeOf(ts: number): string {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`
}

watch(
  () => props.logs.length,
  async () => {
    if (!autoScroll.value) return
    await nextTick()
    const el = scroller.value
    if (el) el.scrollTop = el.scrollHeight
  },
)

function onScroll(): void {
  const el = scroller.value
  if (!el) return
  // 距底部 24px 内视为跟随
  autoScroll.value = el.scrollHeight - el.scrollTop - el.clientHeight < 24
}
</script>

<template>
  <HudPanel title="控制台" :subtitle="`${logs.length} 条 · ${filtered.length} 条可见`" dense class="h-full">
    <template #actions>
      <input
        v-model="filter"
        class="hud-input hud-mono mr-1 h-6 w-[140px] py-0 text-[11px]"
        placeholder="过滤…"
      />
      <button class="hud-btn h-6 px-2" @click="emit('clear')"><Eraser :size="11" /> 清空</button>
    </template>

    <div class="flex h-full flex-col">
      <!-- 级别统计 -->
      <div class="flex shrink-0 items-center gap-3 border-b border-[#151c27] px-3.5 py-1.5">
        <span v-for="(n, lv) in counts" :key="lv" class="hud-mono flex items-center gap-1 text-[10px]">
          <span class="uppercase" :class="LEVEL_TONE[lv] ?? 'text-slate-500'">{{ lv }}</span>
          <span class="text-slate-600">{{ n }}</span>
        </span>
        <button
          class="hud-mono ml-auto text-[10px]"
          :class="autoScroll ? 'text-cyan-400' : 'text-slate-600'"
          @click="autoScroll = !autoScroll"
        >
          {{ autoScroll ? '▼ 跟随中' : '⏸ 已暂停' }}
        </button>
      </div>

      <!-- 日志流 -->
      <div ref="scroller" class="hud-mono min-h-0 flex-1 overflow-auto bg-[#060a0f] px-3 py-2 text-[11px] leading-[1.55]" @scroll="onScroll">
        <div v-if="filtered.length === 0" class="flex h-full flex-col items-center justify-center gap-2 text-slate-700">
          <Terminal :size="20" :stroke-width="1.2" />
          <span class="text-[11px]">暂无日志输出</span>
        </div>
        <div
          v-for="(line, idx) in filtered"
          :key="`${line.ts}-${idx}`"
          class="flex gap-2 whitespace-pre-wrap break-all py-[1px] hover:bg-white/[0.03]"
        >
          <span class="shrink-0 text-slate-700">{{ timeOf(line.ts) }}</span>
          <span class="w-[52px] shrink-0 uppercase" :class="LEVEL_TONE[line.level] ?? 'text-slate-500'">{{ line.level }}</span>
          <span class="w-[76px] shrink-0 truncate text-slate-600">{{ line.scope }}</span>
          <span class="min-w-0 flex-1 text-slate-300">{{ line.message }}</span>
        </div>
      </div>
    </div>
  </HudPanel>
</template>
