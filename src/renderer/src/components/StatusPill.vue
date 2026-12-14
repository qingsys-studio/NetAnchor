<script setup lang="ts">
import { computed } from 'vue'
import type { SidecarPhase } from '@shared/domain'

const props = defineProps<{ phase: SidecarPhase | undefined; label?: string }>()

const PHASE_META: Record<SidecarPhase, { text: string; color: string; dot: string }> = {
  stopped: { text: '已停止', color: 'text-slate-400', dot: 'bg-slate-500' },
  starting: { text: '启动中', color: 'text-amber-300', dot: 'bg-amber-400' },
  running: { text: '运行中', color: 'text-emerald-300', dot: 'bg-emerald-400' },
  stopping: { text: '停止中', color: 'text-amber-300', dot: 'bg-amber-400' },
  crashed: { text: '已崩溃', color: 'text-rose-300', dot: 'bg-rose-400' },
  unavailable: { text: '不可用', color: 'text-slate-500', dot: 'bg-slate-600' },
}

const meta = computed(() => PHASE_META[props.phase ?? 'stopped'])
const animated = computed(() => props.phase === 'running' || props.phase === 'starting' || props.phase === 'stopping')
</script>

<template>
  <span class="inline-flex items-center gap-2" :class="meta.color">
    <span class="relative inline-flex h-2 w-2 rounded-full" :class="[meta.dot, animated ? 'hud-live' : '']" />
    <span class="hud-label" :class="meta.color">{{ label ?? meta.text }}</span>
  </span>
</template>
