<script setup lang="ts">
import { computed, reactive, watch } from 'vue'
import { Archive, Download, FolderOpen, Save, ShieldCheck, Trash, Upload } from '@lucide/vue'
import HudPanel from '../components/HudPanel.vue'
import type { AppSettings, BackupFileInfo, LogLevel, RuntimePaths } from '@shared/domain'
import { LOG_LEVELS } from '@shared/domain'

const props = defineProps<{
  settings: AppSettings | null
  paths: RuntimePaths | null
  saving: boolean
  /** Phase 4：配置备份 */
  backups: BackupFileInfo[]
}>()

const emit = defineEmits<{
  save: [patch: Partial<AppSettings>]
  openRuntime: []
  exportBackup: []
  restoreBackup: []
  importBackup: [fileName: string]
  deleteBackup: [fileName: string]
}>()

/** 确认删除的备份文件名，二次点击才真正删除 */
const pendingDelete = reactive<{ name: string | null }>({ name: null })

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function requestDelete(fileName: string): void {
  if (pendingDelete.name === fileName) {
    emit('deleteBackup', fileName)
    pendingDelete.name = null
    return
  }
  pendingDelete.name = fileName
}

const form = reactive({
  listenAddress: '127.0.0.1',
  listenPort: '',
  controlPort: '',
  allowLan: false,
  logLevel: 'info' as LogLevel,
  autoStart: false,
  bitbrowserPort: '',
})

watch(
  () => props.settings,
  (next) => {
    if (!next) return
    form.listenAddress = next.listenAddress
    form.listenPort = String(next.listenPort)
    form.controlPort = String(next.controlPort)
    form.allowLan = next.allowLan
    form.logLevel = next.logLevel
    form.autoStart = next.autoStart
    form.bitbrowserPort = String(next.bitbrowserPort)
  },
  { immediate: true },
)

const portConflict = computed(
  () => form.listenPort !== '' && form.listenPort === form.controlPort,
)

const dirty = computed(() => {
  const s = props.settings
  if (!s) return false
  return (
    s.listenAddress !== form.listenAddress ||
    String(s.listenPort) !== form.listenPort ||
    String(s.controlPort) !== form.controlPort ||
    s.allowLan !== form.allowLan ||
    s.logLevel !== form.logLevel ||
    s.autoStart !== form.autoStart ||
    String(s.bitbrowserPort) !== form.bitbrowserPort
  )
})

const LAN_PRESETS = [
  { label: '仅本机', value: '127.0.0.1', lan: false },
  { label: '全部网卡', value: '0.0.0.0', lan: true },
  { label: 'IPv6 本机', value: '::1', lan: false },
]

function submit(): void {
  emit('save', {
    listenAddress: form.listenAddress,
    listenPort: form.listenPort === '' ? 0 : Number(form.listenPort),
    controlPort: form.controlPort === '' ? 0 : Number(form.controlPort),
    allowLan: form.allowLan,
    logLevel: form.logLevel,
    autoStart: form.autoStart,
    bitbrowserPort: form.bitbrowserPort === '' ? 0 : Number(form.bitbrowserPort),
  })
}
</script>

<template>
  <div class="grid grid-cols-2 gap-3">
    <HudPanel title="网络入口" subtitle="mixed inbound 监听参数">
      <div class="space-y-3">
        <div>
          <span class="hud-label">监听地址</span>
          <div class="mt-1.5 flex gap-1.5">
            <button
              v-for="preset in LAN_PRESETS"
              :key="preset.value"
              class="hud-btn flex-1"
              :class="form.listenAddress === preset.value ? 'hud-btn-primary' : ''"
              @click="form.listenAddress = preset.value"
            >
              {{ preset.label }}
            </button>
          </div>
          <input v-model="form.listenAddress" class="hud-input hud-mono mt-1.5" placeholder="127.0.0.1" />
        </div>

        <div class="grid grid-cols-2 gap-2.5">
          <label class="block">
            <span class="hud-label">代理端口</span>
            <input v-model="form.listenPort" class="hud-input hud-mono mt-1" inputmode="numeric" />
            <span class="mt-1 block text-[10.5px] text-slate-600">HTTP + SOCKS5 混合入口</span>
          </label>
          <label class="block">
            <span class="hud-label">控制端口</span>
            <input v-model="form.controlPort" class="hud-input hud-mono mt-1" inputmode="numeric" />
            <span class="mt-1 block text-[10.5px] text-slate-600">Clash API / 仪表盘</span>
          </label>
        </div>

        <div
          v-if="portConflict"
          class="rounded border border-rose-900 bg-rose-950/30 px-2.5 py-2 text-[11px] text-rose-300"
        >
          两个端口不能相同，否则 sidecar 无法启动。
        </div>

        <label class="block">
          <span class="hud-label">BitBrowser 端口</span>
          <input v-model="form.bitbrowserPort" class="hud-input hud-mono mt-1" inputmode="numeric" />
          <span class="mt-1 block text-[10.5px] text-slate-600">
            比特浏览器本地 API 端口，默认 54345；同步环境与启动窗口依赖此地址
          </span>
        </label>

        <label class="flex cursor-pointer items-start gap-2 rounded border border-[#1c2432] bg-[#0a0e15] px-2.5 py-2">
          <input v-model="form.allowLan" type="checkbox" class="mt-0.5 h-3.5 w-3.5 accent-cyan-500" />
          <span>
            <span class="block text-[12px] text-slate-300">允许局域网接入</span>
            <span class="mt-0.5 block text-[10.5px] leading-snug text-slate-600">
              监听 0.0.0.0 时必须开启；开启后同网段设备可使用本机代理
            </span>
          </span>
        </label>
      </div>
    </HudPanel>

    <div class="space-y-3">
      <HudPanel title="运行策略" subtitle="启动与日志">
        <div class="space-y-3">
          <label class="flex cursor-pointer items-start gap-2 rounded border border-[#1c2432] bg-[#0a0e15] px-2.5 py-2">
            <input v-model="form.autoStart" type="checkbox" class="mt-0.5 h-3.5 w-3.5 accent-cyan-500" />
            <span>
              <span class="block text-[12px] text-slate-300">开机/启动应用后自动拉起 sidecar</span>
              <span class="mt-0.5 block text-[10.5px] leading-snug text-slate-600">
                需要已选择激活档案且配置校验通过
              </span>
            </span>
          </label>

          <label class="block">
            <span class="hud-label">日志级别</span>
            <select v-model="form.logLevel" class="hud-input mt-1">
              <option v-for="lv in LOG_LEVELS" :key="lv" :value="lv">{{ lv }}</option>
            </select>
          </label>
        </div>
      </HudPanel>

      <HudPanel title="路径隔离" subtitle="全部产物仅落在 ./runtime">
        <div class="space-y-2 text-[11px]">
          <div v-for="item in [
            { k: '数据库', v: paths?.dbFile },
            { k: '生效配置', v: paths?.activeConfigFile },
            { k: '应用日志', v: paths?.appLogFile },
            { k: 'sidecar 日志', v: paths?.sidecarLogFile },
            { k: '二进制目录', v: paths?.binDir },
          ]" :key="item.k" class="flex items-start justify-between gap-3">
            <span class="shrink-0 text-slate-500">{{ item.k }}</span>
            <span class="hud-mono min-w-0 break-all text-right text-[10.5px] text-slate-400">{{ item.v ?? '—' }}</span>
          </div>
        </div>
        <template #footer>
          <div class="flex items-center justify-between">
            <span class="flex items-center gap-1.5 text-[10.5px] text-emerald-500/80">
              <ShieldCheck :size="11" /> 不写入系统用户目录
            </span>
            <button class="hud-btn" @click="emit('openRuntime')">
              <FolderOpen :size="12" /> 打开目录
            </button>
          </div>
        </template>
      </HudPanel>

      <!-- Phase 4：配置备份 -->
      <HudPanel title="配置备份" :subtitle="`${backups.length} 个快照 · 存于 runtime/backups`" dense>
        <template #actions>
          <div class="flex items-center gap-1.5">
            <button class="hud-btn h-6 px-2 text-[11px]" :disabled="saving" @click="emit('restoreBackup')">
              <Upload :size="11" /> 导入备份
            </button>
            <button class="hud-btn h-6 px-2 text-[11px]" :disabled="saving" @click="emit('exportBackup')">
              <Download :size="11" /> 一键导出
            </button>
          </div>
        </template>

        <div class="max-h-[220px] overflow-auto">
          <div v-if="backups.length === 0" class="px-3.5 py-6 text-center">
            <Archive :size="18" :stroke-width="1.2" class="mx-auto text-slate-700" />
            <p class="mt-2 text-[11px] text-slate-600">尚无备份快照</p>
          </div>
          <div
            v-for="b in backups"
            :key="b.fileName"
            class="flex items-center gap-2 border-b border-[#151c27] px-3.5 py-2 last:border-0"
          >
            <div class="min-w-0 flex-1">
              <div class="hud-mono truncate text-[10.5px] text-slate-300">{{ b.fileName }}</div>
              <div class="hud-mono text-[9.5px] text-slate-600">
                {{ formatTime(b.createdAt) }} · {{ formatSize(b.sizeBytes) }}
              </div>
            </div>
            <button
              class="hud-btn h-5 px-1.5 text-[9.5px]"
              title="导入此快照"
              :disabled="saving"
              @click="emit('importBackup', b.fileName)"
            >
              <Upload :size="9" /> 导入
            </button>
            <button
              class="hud-btn h-5 px-1.5 text-[9.5px]"
              :class="pendingDelete.name === b.fileName ? 'hud-btn-danger' : ''"
              :title="pendingDelete.name === b.fileName ? '再次点击确认删除' : '删除'"
              @click="requestDelete(b.fileName)"
            >
              <Trash :size="9" />
            </button>
          </div>
        </div>
        <template #footer>
          <p class="text-[10px] leading-snug text-slate-600">
            一键导出包含设置、住宅节点、中转节点与槽位（含凭据）。导入备份会覆盖这些数据；列表里的「导入」只补充、不删除已有项。
          </p>
        </template>
      </HudPanel>

      <div class="flex justify-end">
        <button class="hud-btn hud-btn-primary" :disabled="saving || !dirty || portConflict" @click="submit">
          <Save :size="12" /> {{ saving ? '保存中…' : '保存设置' }}
        </button>
      </div>
    </div>
  </div>
</template>
