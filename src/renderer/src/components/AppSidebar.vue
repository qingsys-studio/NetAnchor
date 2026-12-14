<script setup lang="ts">
import { computed } from 'vue'
import { Activity, ArrowRightLeft, Layers, ListFilter, Settings, ShieldCheck, Server, Terminal } from '@lucide/vue'
import StatusPill from './StatusPill.vue'
import type { SidecarStatus } from '@shared/domain'

export type ViewKey =
  | 'overview'
  | 'profiles'
  | 'residential'
  | 'transit'
  | 'matrix'
  | 'settings'
  | 'logs'

const props = defineProps<{ active: ViewKey; status: SidecarStatus | null; version: string }>()
const emit = defineEmits<{ navigate: [key: ViewKey] }>()

const ITEMS: { key: ViewKey; label: string; icon: unknown; hint: string; group: string }[] = [
  { key: 'overview', label: '总览', icon: Activity, hint: '运行状态与诊断', group: 'core' },
  { key: 'residential', label: '住宅节点池', icon: Server, hint: '静态住宅 IP 资源', group: 'phase2' },
  { key: 'transit', label: '中转节点', icon: ArrowRightLeft, hint: '跨境加速链路', group: 'phase2' },
  { key: 'matrix', label: '隔离矩阵', icon: Layers, hint: '账号槽位与环境体检', group: 'phase3' },
  { key: 'profiles', label: '配置档案', icon: ListFilter, hint: '出站档案管理', group: 'core' },
  { key: 'settings', label: '设置', icon: Settings, hint: '端口与日志', group: 'core' },
  { key: 'logs', label: '控制台', icon: Terminal, hint: '实时日志流', group: 'core' },
]

const GROUP_LABELS: Record<string, string> = {
  core: '核心',
  phase2: '节点资源',
  phase3: '风控',
}

const grouped = computed(() => {
  const order = ['core', 'phase2', 'phase3']
  const map = new Map<string, typeof ITEMS>()
  for (const item of ITEMS) {
    const list = map.get(item.group) ?? []
    list.push(item)
    map.set(item.group, list)
  }
  return order.filter((g) => map.has(g)).map((g) => ({ group: g, label: GROUP_LABELS[g] ?? g, items: map.get(g) ?? [] }))
})

const isRunning = computed(() => props.status?.phase === 'running')
void ShieldCheck
</script>

<template>
  <aside class="flex w-[196px] shrink-0 flex-col border-r border-[#1c2432] bg-[#090d13]">
    <!-- 品牌区（可拖拽窗口） -->
    <div class="drag-region flex items-center gap-2.5 border-b border-[#1c2432] px-4 py-3.5">
      <div class="relative flex h-7 w-7 items-center justify-center rounded border border-cyan-800/60 bg-cyan-950/40">
        <span class="absolute inset-0 rounded bg-cyan-400/10" />
        <span class="hud-mono relative text-[11px] font-bold text-cyan-300">NA</span>
      </div>
      <div class="min-w-0">
        <div class="truncate text-[13px] font-semibold tracking-wide text-slate-100">NetAnchor</div>
        <div class="hud-mono text-[10px] text-slate-500">v{{ version }}</div>
      </div>
    </div>

    <!-- 导航 -->
    <nav class="no-drag flex-1 space-y-2 overflow-auto p-2">
      <div v-for="section in grouped" :key="section.group">
        <div class="hud-label px-2.5 pb-1 pt-1 text-[8.5px] text-slate-600">{{ section.label }}</div>
        <div class="space-y-0.5">
          <button
            v-for="item in section.items"
            :key="item.key"
            class="group relative flex w-full items-center gap-2.5 rounded px-2.5 py-2 text-left transition"
            :class="
              active === item.key
                ? 'bg-cyan-500/10 text-cyan-200'
                : 'text-slate-400 hover:bg-[#141a24] hover:text-slate-200'
            "
            @click="emit('navigate', item.key)"
          >
            <span
              v-if="active === item.key"
              class="absolute left-0 top-1/2 h-4 w-[2px] -translate-y-1/2 rounded-r bg-cyan-400"
            />
            <component :is="item.icon" :size="14" :stroke-width="1.8" class="shrink-0" />
            <span class="flex-1 truncate text-[12.5px] font-medium">{{ item.label }}</span>
          </button>
        </div>
      </div>
    </nav>

    <!-- 底部状态 -->
    <div class="no-drag border-t border-[#1c2432] p-3">
      <div class="flex items-center justify-between">
        <StatusPill :phase="status?.phase" />
        <span class="hud-mono text-[10px] text-slate-600">{{ isRunning ? `pid ${status?.pid ?? '-'}` : '—' }}</span>
      </div>
      <div v-if="status && !status.binaryFound" class="mt-2 rounded border border-amber-900/70 bg-amber-950/40 px-2 py-1.5">
        <p class="text-[10px] leading-snug text-amber-300/90">未检测到 sing-box 二进制</p>
      </div>
    </div>
  </aside>
</template>
