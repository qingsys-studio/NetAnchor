<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AppSidebar, { type ViewKey } from './components/AppSidebar.vue'
import StatusPill from './components/StatusPill.vue'
import ToastStack from './components/ToastStack.vue'
import OverviewView from './views/OverviewView.vue'
import ProfilesView from './views/ProfilesView.vue'
import SettingsView from './views/SettingsView.vue'
import LogsView from './views/LogsView.vue'
import ResidentialView from './views/ResidentialView.vue'
import TransitView from './views/TransitView.vue'
import ComplianceMatrixView from './views/ComplianceMatrixView.vue'
import { ShieldExclamationPoint } from '@lucide/vue'
import { useNetAnchor } from './stores/app'
import { usePhase23 } from './stores/phase23'
import { usePhase4 } from './stores/phase4'
import type { BitbrowserImportPayload, ProfileDraft } from '@shared/ipc'
import type { AppSettings, ResidentialSource } from '@shared/domain'

const app = useNetAnchor()
const { state } = app
const phase23 = usePhase23()
const p23 = phase23.state
const phase4 = usePhase4()
const p4 = phase4.state

const residentialView = ref<InstanceType<typeof ResidentialView> | null>(null)

const view = ref<ViewKey>('overview')
const savingProfile = ref(false)
const savingSettings = computed(() => state.busy)

/** 错误横幅的「前往 X」跳转 */
function goTo(target: ViewKey): void {
  view.value = target
  app.clearActionError()
}

async function onMatrixLaunch(id: string, force: boolean): Promise<void> {
  await phase4.launch(id, force)
  // 启动链路里可能刚写完体检结果，矩阵要重新读一次
  await phase23.refreshMatrix()
}

watch(
  () => state.status?.phase,
  (phase, previous) => {
    if (phase !== 'running' || previous === 'running') return
    // 内核起来后主进程会在后台逐个体检，过几秒再刷，让矩阵跟上
    window.setTimeout(() => void phase23.refreshMatrix(), 2500)
    window.setTimeout(() => void phase23.refreshMatrix(), 8000)
  },
)

const TITLES: Record<ViewKey, { title: string; desc: string }> = {
  overview: { title: '总览', desc: 'sidecar 运行态、端口可用性与路径隔离校验' },
  profiles: { title: '配置档案', desc: '出站节点定义与激活切换' },
  residential: { title: '静态住宅节点池', desc: '批量导入代理商住宅 IP，供账号槽位绑定' },
  transit: { title: '跨境中转节点', desc: '中转服务器录入与握手延迟测试' },
  matrix: { title: '账号隔离矩阵', desc: '槽位出口环境体检与直连/中转切换' },
  settings: { title: '设置', desc: '监听端口、启动策略与运行时路径' },
  logs: { title: '控制台', desc: '主进程与 sing-box 实时日志流' },
}

/** 切换视图时按需加载该页数据，避免首屏拉全部 */
function navigate(next: ViewKey): void {
  view.value = next
  if (next === 'residential' || next === 'transit' || next === 'matrix') {
    void phase23.refreshAll()
  }
}

const busy = computed(() => state.busy || savingProfile.value)

async function saveProfile(draft: ProfileDraft): Promise<void> {
  savingProfile.value = true
  try {
    const result = await window.netanchor.profiles.upsert(draft)
    if (result.ok) {
      app.notify('ok', `档案「${result.data.name}」已保存`)
      await app.refreshProfiles()
    } else {
      const detail = result.error.details.map((d) => `${d.path}: ${d.message}`).join('；')
      app.notify('error', detail || result.error.message)
    }
  } finally {
    savingProfile.value = false
  }
}

async function removeProfile(id: string): Promise<void> {
  const result = await window.netanchor.profiles.remove(id)
  if (result.ok && result.data.deleted) {
    app.notify('warn', '档案已删除')
    await Promise.all([app.refreshProfiles(), app.refreshHealth()])
  } else if (!result.ok) {
    app.notify('error', result.error.message)
  }
}

async function saveSettings(patch: Partial<AppSettings>): Promise<void> {
  await app.saveSettings(patch)
}

function notifyToast(kind: 'ok' | 'error' | 'warn', message: string): void {
  app.notify(kind, message)
}

/* ---------------- Phase 2/3 事件处理 ---------------- */

async function saveResidential(draft: Record<string, unknown>): Promise<void> {
  await phase23.saveResidential(draft)
}

async function saveTransit(draft: Record<string, unknown>): Promise<void> {
  await phase23.saveTransit(draft)
}

async function saveSlot(draft: Record<string, unknown>): Promise<boolean> {
  return phase23.saveSlot(draft)
}

async function removeSlot(id: string): Promise<boolean> {
  return phase23.removeSlot(id)
}

async function importResidential(payload: {
  text: string
  sourceHint: ResidentialSource
  labelPrefix: string
}): Promise<void> {
  await phase23.importResidential(payload.text, payload.sourceHint, payload.labelPrefix)
}

async function previewResidential(payload: { text: string; sourceHint: ResidentialSource }): Promise<void> {
  const { data } = await phase23.previewImport(payload.text, payload.sourceHint)
  residentialView.value?.setPreviewResult(data)
}

async function probeSlotPort(port: number): Promise<{ available: boolean; reason: string | null } | null> {
  return phase23.probePort(port)
}

/** Phase 4：勾选环境批量建槽位后，刷新矩阵与指标 */
async function importBitbrowserProfiles(payload: BitbrowserImportPayload): Promise<boolean> {
  const created = await phase4.importProfiles(payload)
  if (created) {
    await phase23.refreshAll()
    await phase4.refreshMetrics()
  }
  return created
}

function loadBindOptions(): Promise<'online' | 'offline'> {
  return phase4.loadUnbound({ quiet: true })
}

/** Phase 4：导入备份后刷新全部数据 */
async function importBackupFile(fileName: string): Promise<void> {
  const done = await phase4.importBackup(fileName)
  if (done) {
    await phase23.refreshAll()
    await phase4.refreshMetrics()
  }
}

/** 文件框还原会改设置、节点和槽位，三个 store 都要重读 */
async function restoreBackupFile(): Promise<void> {
  const done = await phase4.restoreBackup()
  if (!done) return
  await Promise.all([phase23.refreshAll(), phase4.refreshMetrics(), app.refreshHealth()])
}

async function openRuntime(): Promise<void> {
  const result = await window.netanchor.shell.openRuntimeDir()
  if (!result.ok) app.notify('error', result.error.message)
}

let healthTimer: number | null = null

// 槽位与比特操作的提示写在各自 store 里，这里转发到全局 Toast
watch(
  () => p23.lastToast,
  (toast) => {
    if (toast) app.notify(toast.kind, toast.message)
  },
)
watch(
  () => p4.lastToast,
  (toast) => {
    if (toast) app.notify(toast.kind, toast.message)
  },
)

onMounted(async () => {
  await app.boot()
  // Phase 4：进首屏即拉一次运营指标（含 BitBrowser 在线状态）
  void phase4.refreshMetrics()
  void phase4.refreshBackups()
  // 前端定时兜底轮询：事件流之外再补一道，防止漏推导致状态陈旧
  healthTimer = window.setInterval(() => {
    void app.refreshHealth()
    void phase4.refreshMetrics()
  }, 5000)
})

onBeforeUnmount(() => {
  if (healthTimer !== null) window.clearInterval(healthTimer)
  healthTimer = null
  app.dispose()
})

const header = computed(() => TITLES[view.value])
</script>

<template>
  <div class="flex h-full w-full overflow-hidden bg-[#07090e]">
    <AppSidebar
      :active="view"
      :status="state.status"
      :version="state.health?.appVersion ?? '0.1.0'"
      @navigate="navigate"
    />

    <!-- 主区域 -->
    <div class="flex min-w-0 flex-1 flex-col">
      <!-- 顶栏 -->
      <!--
        顶部栏右侧必须为系统窗口控制按钮预留安全区。
        窗口使用 titleBarStyle: 'hidden' + titleBarOverlay，原生最小化/最大化/关闭
        按钮直接叠在右上角，不占布局空间；不预留内边距会遮住 ENGINE 状态区。
        pr-36 (144px) 覆盖按钮宽度，且该区域仍属 drag-region，不阻断拖拽。
      -->
      <header
        class="drag-region flex shrink-0 items-center justify-between border-b border-[#1c2432] bg-[#080c12] py-[11px] pl-4 pr-36"
      >
        <div class="min-w-0">
          <h1 class="text-[13.5px] font-semibold tracking-wide text-slate-100">{{ header.title }}</h1>
          <p class="mt-0.5 truncate text-[11px] text-slate-500">{{ header.desc }}</p>
        </div>
        <div class="no-drag flex items-center gap-3">
          <div class="flex items-center gap-1.5 rounded border border-[#1c2432] bg-[#0a0e15] px-2 py-1">
            <span class="hud-label text-[9px]">ENGINE</span>
            <StatusPill :phase="state.status?.phase" />
          </div>
          <div class="hud-mono rounded border border-[#1c2432] bg-[#0a0e15] px-2 py-1 text-[10px] text-slate-500">
            {{ state.settings?.listenAddress ?? '—' }}:{{ state.settings?.listenPort ?? '—' }}
          </div>
        </div>
      </header>

      <!-- 阻塞型错误：持久展示，不随 toast 消失，并给出下一步动作 -->
      <Transition name="fade">
        <div
          v-if="state.actionError"
          class="no-drag mx-3 mt-3 flex items-start gap-3 rounded border border-rose-900/80 bg-rose-950/40 px-3.5 py-2.5"
        >
          <ShieldExclamationPoint :size="15" class="mt-0.5 shrink-0 text-rose-400" />
          <div class="min-w-0 flex-1">
            <p class="text-[12.5px] font-medium text-rose-200">{{ state.actionError.title }}</p>
            <p class="mt-0.5 text-[11.5px] leading-relaxed text-rose-300/80">{{ state.actionError.message }}</p>
          </div>
          <div class="flex shrink-0 items-center gap-1.5">
            <button
              v-if="state.actionError.action"
              class="hud-btn hud-btn-primary h-6 px-2 text-[11px]"
              @click="goTo(state.actionError.action.view)"
            >
              {{ state.actionError.action.label }}
            </button>
            <button class="hud-btn h-6 px-2 text-[11px]" @click="app.clearActionError()">关闭</button>
          </div>
        </div>
      </Transition>

      <!-- 内容区 -->
      <main class="hud-grid-bg min-h-0 flex-1 overflow-hidden p-3">
        <Transition name="fade" mode="out-in">
          <OverviewView
            v-if="view === 'overview'"
            :settings="state.settings"
            :status="state.status"
            :profiles="state.profiles"
            :health="state.health"
            :ping="state.ping"
            :ops="p4.metrics"
            :busy="busy"
            @start="app.startSidecar()"
            @stop="app.stopSidecar()"
            @restart="app.restartSidecar()"
            @refresh="app.refreshHealth()"
            @ping="app.pingSidecar()"
            @open-runtime="openRuntime"
            @activate="app.activateProfile($event)"
          />
          <ProfilesView
            v-else-if="view === 'profiles'"
            class="h-full"
            :profiles="state.profiles"
            :active-id="state.settings?.activeProfileId ?? null"
            :busy="busy"
            @save="saveProfile"
            @remove="removeProfile"
            @activate="app.activateProfile($event)"
            @toast="notifyToast"
          />
          <ResidentialView
            v-else-if="view === 'residential'"
            ref="residentialView"
            class="h-full"
            :nodes="p23.residential"
            :busy="busy"
            @save="saveResidential"
            @remove="phase23.removeResidential($event)"
            @import="importResidential"
            @preview="previewResidential"
            @toast="notifyToast"
          />
          <TransitView
            v-else-if="view === 'transit'"
            class="h-full"
            :nodes="p23.transit"
            :handshake="p23.handshake"
            :busy="busy"
            @save="saveTransit"
            @remove="phase23.removeTransit($event)"
            @test="phase23.testTransit($event)"
          />
          <ComplianceMatrixView
            v-else-if="view === 'matrix'"
            class="h-full"
            :rows="p23.matrix"
            :residential="p23.residential"
            :transit="p23.transit"
            :checking="p23.checking"
            :busy="busy"
            :bitbrowser-online="p4.status?.online === true"
            :bitbrowser-offline="p4.apiOffline"
            :unbound="p4.unbound"
            :loading-profiles="p4.loadingProfiles"
            :syncing="p4.syncing"
            :launching="p4.launching"
            :launch-block="p4.launchBlock"
            :save-slot="saveSlot"
            :remove-slot="removeSlot"
            :import-profiles="importBitbrowserProfiles"
            :load-bind-options="loadBindOptions"
            :probe-slot-port="probeSlotPort"
            @toggle-transit="(id: string, val: boolean) => phase23.toggleTransit(id, val)"
            @check="phase23.runCompliance($event)"
            @apply-config="phase23.applyConfig()"
            @open-sync="phase4.loadUnbound()"
            @refresh-unbound="phase4.loadUnbound()"
            @sync-proxy="phase4.syncProxy($event)"
            @launch="onMatrixLaunch"
            @dismiss-block="phase4.dismissLaunchBlock()"
          />
          <SettingsView
            v-else-if="view === 'settings'"
            :settings="state.settings"
            :paths="state.paths"
            :saving="savingSettings"
            :backups="p4.backups"
            @save="saveSettings"
            @open-runtime="openRuntime"
            @export-backup="phase4.exportBackup()"
            @import-backup="importBackupFile"
            @restore-backup="restoreBackupFile"
            @delete-backup="phase4.deleteBackup($event)"
          />
          <LogsView
            v-else
            class="h-full"
            :logs="state.logs"
            @clear="app.clearLogs()"
            @open-runtime="openRuntime"
          />
        </Transition>
      </main>

      <!-- 状态栏 -->
      <footer class="flex shrink-0 items-center justify-between border-t border-[#1c2432] bg-[#080c12] px-4 py-1.5">
        <div class="hud-mono flex items-center gap-4 text-[10px] text-slate-600">
          <span>RUNTIME {{ state.paths?.root ? 'OK' : '—' }}</span>
          <span>DB {{ ((state.health?.dbSizeBytes ?? 0) / 1024).toFixed(0) }}KB</span>
          <span>CFG {{ state.health?.configValid ? 'VALID' : 'STALE' }}</span>
          <span :class="state.status?.binaryFound ? 'text-emerald-600' : 'text-rose-500'">
            BIN {{ state.status?.binaryFound ? 'FOUND' : 'MISSING' }}
          </span>
        </div>
        <div class="hud-mono text-[10px] text-slate-700">
          {{ state.settings?.listenAddress }}:{{ state.settings?.listenPort }} → {{ state.status?.phase ?? 'stopped' }}
        </div>
      </footer>
    </div>

    <!-- 全局提示 -->
    <div class="pointer-events-none fixed bottom-12 left-1/2 z-50 -translate-x-1/2">
      <Transition name="fade">
        <ToastStack
          v-if="state.toast"
          :kind="state.toast.kind"
          :message="state.toast.message"
          @close="app.dismissToast()"
        />
      </Transition>
    </div>
  </div>
</template>
