<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import {
  Activity,
  Database,
  FolderOpen,
  Play,
  Power,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Wifi,
  Zap,
} from '@lucide/vue'
import HudPanel from '../components/HudPanel.vue'
import MetricTile from '../components/MetricTile.vue'
import StatusPill from '../components/StatusPill.vue'
import type { AppSettings, HealthSnapshot, ProfileView, SidecarStatus } from '@shared/domain'
import type { DiagnosticsReport, OpsMetrics } from '@shared/ipc'

const props = defineProps<{
  settings: AppSettings | null
  status: SidecarStatus | null
  profiles: ProfileView[]
  health: HealthSnapshot | null
  ping: { reachable: boolean; latencyMs: number | null; detail: string } | null
  busy: boolean
  /** Phase 4：运营指标 */
  ops: OpsMetrics | null
}>()

const emit = defineEmits<{
  start: []
  stop: []
  restart: []
  refresh: []
  ping: []
  openRuntime: []
  activate: [id: string]
}>()

const diagnostics = ref<DiagnosticsReport | null>(null)
const probing = ref(false)

const activeProfile = computed(() =>
  props.profiles.find((p) => p.id === props.settings?.activeProfileId) ?? null,
)

const phase = computed(() => props.status?.phase ?? 'stopped')
const canStart = computed(() => phase.value === 'stopped' || phase.value === 'crashed')
const canStop = computed(() => phase.value === 'running' || phase.value === 'starting')

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

const formatTime = (ts: number | null): string => {
  if (!ts) return '—'
  const d = new Date(ts)
  return d.toLocaleString('zh-CN', { hour12: false })
}

const uptime = computed(() => {
  const started = props.status?.startedAt
  if (!started || phase.value !== 'running') return '—'
  const secs = Math.floor((Date.now() - started) / 1000)
  const m = Math.floor(secs / 60)
  const s = secs % 60
  return m > 0 ? `${m}m ${s}s` : `${s}s`
})

async function runDiagnostics(): Promise<void> {
  probing.value = true
  try {
    const result = await window.netanchor.diagnostics()
    if (result.ok) diagnostics.value = result.data
  } finally {
    probing.value = false
  }
}

onMounted(runDiagnostics)
</script>

<template>
  <div class="space-y-3">
    <!-- 指标条 -->
    <div class="grid grid-cols-5 gap-2.5">
      <MetricTile
        label="Sidecar"
        :value="phase === 'running' ? 'RUNNING' : phase.toUpperCase()"
        :hint="status?.version ?? (status?.binaryFound ? '二进制就绪' : '二进制缺失')"
        :tone="phase === 'running' ? 'ok' : phase === 'crashed' ? 'danger' : 'default'"
      />
      <MetricTile
        label="本地入口"
        :value="settings ? `${settings.listenAddress}:${settings.listenPort}` : '—'"
        hint="mixed (HTTP + SOCKS5)"
        tone="accent"
      />
      <MetricTile
        label="控制面板"
        :value="settings ? `:${settings.controlPort}` : '—'"
        hint="Clash API"
      />
      <MetricTile
        label="档案"
        :value="`${health?.enabledProfileCount ?? 0} / ${health?.profileCount ?? 0}`"
        hint="启用 / 总计"
      />
      <MetricTile
        label="运行时长"
        :value="uptime"
        :hint="`崩溃 ${status?.crashCount ?? 0} 次`"
        :tone="(status?.crashCount ?? 0) > 0 ? 'warn' : 'default'"
      />
    </div>

    <!-- Phase 4：运营核心指标 -->
    <div class="grid grid-cols-4 gap-2.5">
      <MetricTile
        label="活跃隔离端口"
        :value="String(ops?.activePorts ?? 0)"
        :hint="`共 ${ops?.totalSlots ?? 0} 个槽位`"
        tone="accent"
      />
      <MetricTile
        label="合规通过槽位"
        :value="String(ops?.passSlots ?? 0)"
        :hint="`WARN ${ops?.warnSlots ?? 0} · BLOCK ${ops?.blockSlots ?? 0}`"
        :tone="(ops?.blockSlots ?? 0) > 0 ? 'danger' : 'ok'"
      />
      <MetricTile
        label="中转加速中"
        :value="String(ops?.transitSlots ?? 0)"
        hint="双跳链式转发"
        :tone="(ops?.transitSlots ?? 0) > 0 ? 'accent' : 'default'"
      />
      <MetricTile
        label="BitBrowser"
        :value="ops?.bitbrowserOnline ? 'ONLINE' : 'OFFLINE'"
        :hint="ops?.bitbrowserEndpoint ?? '—'"
        :tone="ops?.bitbrowserOnline ? 'ok' : 'danger'"
      />
    </div>

    <div class="grid grid-cols-3 gap-3">
      <!-- 进程控制 -->
      <HudPanel title="进程控制" subtitle="sing-box sidecar 生命周期" class="col-span-2">
        <template #actions>
          <button class="hud-btn" :disabled="busy" @click="emit('refresh')">
            <RefreshCw :size="12" /> 刷新
          </button>
        </template>

        <div class="space-y-3">
          <!-- 当前激活 -->
          <div class="flex items-center justify-between rounded border border-[#1c2432] bg-[#0a0e15] px-3 py-2.5">
            <div class="min-w-0">
              <div class="hud-label">当前激活档案</div>
              <div class="mt-1 flex items-center gap-2">
                <span class="truncate text-[13px] font-medium text-slate-200">
                  {{ activeProfile?.name ?? '未选择' }}
                </span>
                <span
                  v-if="activeProfile"
                  class="hud-mono rounded border border-[#2a3547] px-1.5 py-0.5 text-[10px] text-slate-400"
                >
                  {{ activeProfile.type }}
                </span>
              </div>
            </div>
            <StatusPill :phase="status?.phase" />
          </div>

          <!-- 控制按钮组 -->
          <div class="flex flex-wrap items-center gap-2">
            <button class="hud-btn hud-btn-primary" :disabled="busy || !canStart" @click="emit('start')">
              <Play :size="12" /> 启动
            </button>
            <button class="hud-btn" :disabled="busy || !canStop" @click="emit('stop')">
              <Power :size="12" /> 停止
            </button>
            <button class="hud-btn" :disabled="busy" @click="emit('restart')">
              <RotateCw :size="12" /> 重启
            </button>
            <button class="hud-btn" :disabled="busy" @click="emit('ping')">
              <Wifi :size="12" /> 连通性探测
            </button>
            <button class="hud-btn" @click="emit('openRuntime')">
              <FolderOpen :size="12" /> 打开 runtime
            </button>
          </div>

          <!-- 探测结果 -->
          <Transition name="fade">
            <div
              v-if="ping"
              class="flex items-center gap-2 rounded border px-3 py-2"
              :class="
                ping.reachable
                  ? 'border-emerald-900 bg-emerald-950/30 text-emerald-300'
                  : 'border-rose-900 bg-rose-950/30 text-rose-300'
              "
            >
              <Activity :size="13" class="shrink-0" />
              <span class="hud-mono text-[11.5px]">{{ ping.detail }}</span>
              <span v-if="ping.latencyMs !== null" class="hud-mono ml-auto text-[11px] opacity-70">
                {{ ping.latencyMs }} ms
              </span>
            </div>
          </Transition>

          <!-- 错误 -->
          <div
            v-if="status?.lastError"
            class="rounded border border-rose-900/70 bg-rose-950/25 px-3 py-2 text-[11.5px] leading-relaxed text-rose-300"
          >
            {{ status.lastError }}
          </div>
        </div>
      </HudPanel>

      <!-- 运行环境 -->
      <HudPanel title="运行环境" subtitle="路径隔离校验">
        <div class="space-y-2.5">
          <div>
            <div class="hud-label">Runtime 根目录</div>
            <div class="hud-mono mt-1 break-all rounded border border-[#1c2432] bg-[#080c12] px-2 py-1.5 text-[10.5px] leading-relaxed text-cyan-300/80">
              {{ health?.paths.root ?? '—' }}
            </div>
          </div>
          <div class="flex items-center justify-between text-[11.5px]">
            <span class="flex items-center gap-1.5 text-slate-500"><Database :size="11" /> 数据库</span>
            <span class="hud-mono text-slate-300">{{ formatBytes(health?.dbSizeBytes ?? 0) }}</span>
          </div>
          <div class="flex items-center justify-between text-[11.5px]">
            <span class="flex items-center gap-1.5 text-slate-500"><ShieldCheck :size="11" /> 配置校验</span>
            <span class="hud-mono" :class="health?.configValid ? 'text-emerald-300' : 'text-amber-300'">
              {{ health?.configValid ? 'PASS' : '未生成' }}
            </span>
          </div>
          <div class="flex items-center justify-between text-[11.5px]">
            <span class="flex items-center gap-1.5 text-slate-500"><Zap :size="11" /> sidecar 二进制</span>
            <span class="hud-mono" :class="status?.binaryFound ? 'text-emerald-300' : 'text-rose-300'">
              {{ status?.binaryFound ? 'FOUND' : 'MISSING' }}
            </span>
          </div>
          <div class="border-t border-[#1c2432] pt-2 text-[10.5px] leading-relaxed text-slate-600">
            配置更新时间<br />
            <span class="hud-mono text-slate-500">{{ formatTime(health?.configUpdatedAt ?? null) }}</span>
          </div>
        </div>
      </HudPanel>
    </div>

    <!-- 端口诊断 -->
    <HudPanel title="端口与诊断" subtitle="生成配置前的占用检查">
      <template #actions>
        <button class="hud-btn" :disabled="probing" @click="runDiagnostics">
          <RefreshCw :size="12" :class="probing ? 'animate-spin' : ''" /> 重新探测
        </button>
      </template>

      <div class="grid grid-cols-2 gap-2.5">
        <div
          v-for="probe in diagnostics?.portProbes ?? []"
          :key="`${probe.protocol}-${probe.port}`"
          class="flex items-center justify-between rounded border border-[#1c2432] bg-[#0a0e15] px-3 py-2"
        >
          <div class="flex items-center gap-2.5">
            <span
              class="h-1.5 w-1.5 rounded-full"
              :class="probe.heldBySelf || probe.available ? 'bg-emerald-400' : 'bg-rose-400'"
            />
            <span class="hud-mono text-[11.5px] text-slate-300">
              {{ probe.protocol.toUpperCase() }} {{ probe.host }}:{{ probe.port }}
            </span>
          </div>
          <span
            class="hud-mono text-right text-[10.5px]"
            :class="probe.heldBySelf ? 'text-emerald-300' : probe.available ? 'text-slate-500' : 'text-rose-300'"
          >
            {{ probe.heldBySelf ? '内核运行中（当前进程占用）' : probe.available ? 'AVAILABLE' : (probe.reason ?? 'OCCUPIED') }}
          </span>
        </div>
        <div v-if="!diagnostics" class="col-span-2 py-4 text-center text-[11.5px] text-slate-600">
          正在探测…
        </div>
      </div>
    </HudPanel>
  </div>
</template>
