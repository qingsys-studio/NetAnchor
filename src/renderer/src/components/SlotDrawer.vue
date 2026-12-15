<script setup lang="ts">
import { computed } from 'vue'
import { CircleDot, Globe, X } from '@lucide/vue'
import type { BitBrowserProfile, ResidentialNodeView, TransitNodeView, TransitProtocol } from '@shared/domain'

export interface SlotForm {
  name: string
  residentialId: string
  transitId: string
  useTransit: boolean
  targetCountry: string
  localPort: string
  enabled: boolean
  bitbrowserId: string
  bitbrowserName: string
}

const form = defineModel<SlotForm>({ required: true })

const props = defineProps<{
  open: boolean
  isNew: boolean
  residential: ResidentialNodeView[]
  transit: TransitNodeView[]
  profiles: BitBrowserProfile[]
  profilesLoading: boolean
  profilesOffline: boolean
  busy: boolean
  portHint: string
}>()

const emit = defineEmits<{
  close: []
  save: []
  probePort: []
  residentialChange: []
}>()

const PROTOCOL_TONE: Record<TransitProtocol, string> = {
  socks5: 'text-sky-300',
  shadowsocks: 'text-violet-300',
  vless: 'text-cyan-300',
}

const selectedResidential = computed(
  () => props.residential.find((node) => node.id === form.value.residentialId) ?? null,
)
const selectedTransit = computed(() => props.transit.find((node) => node.id === form.value.transitId) ?? null)

function onBindChange(): void {
  const profile = props.profiles.find((item) => item.id === form.value.bitbrowserId)
  form.value.bitbrowserName = profile?.name ?? ''
}
</script>

<template>
  <Transition name="drawer">
    <div
      v-if="open"
      class="fixed inset-0 z-40 flex justify-end bg-black/60 backdrop-blur-[2px]"
      @click.self="emit('close')"
    >
      <aside
        class="drawer-panel flex h-full w-[380px] max-w-[92vw] flex-col border-l border-[#1c2432] bg-[#0b0f16] shadow-2xl"
        @click.stop
      >
        <header class="flex items-center justify-between border-b border-[#1c2432] px-4 py-3">
          <div>
            <div class="hud-label">槽位配置</div>
            <h2 class="mt-0.5 text-[13px] font-semibold text-slate-100">{{ isNew ? '新建槽位' : '编辑槽位' }}</h2>
          </div>
          <button class="hud-btn h-7 px-2" type="button" @click="emit('close')"><X :size="13" /></button>
        </header>

        <div class="min-h-0 flex-1 space-y-2.5 overflow-auto p-4">
          <label class="block">
            <span class="text-[11px] text-slate-500">名称 *</span>
            <input v-model="form.name" class="hud-input mt-1" placeholder="如 账号A-美国" />
          </label>

          <label class="block">
            <span class="text-[11px] text-slate-500">静态住宅节点 *</span>
            <select v-model="form.residentialId" class="hud-input mt-1" @change="emit('residentialChange')">
              <option value="">— 请选择 —</option>
              <option v-for="node in residential" :key="node.id" :value="node.id">
                {{ node.label }}（{{ node.host }}:{{ node.port }}）
              </option>
            </select>
            <span v-if="residential.length === 0" class="mt-1 block text-[10px] text-amber-400/80">
              请先在「静态住宅节点池」导入节点
            </span>
          </label>

          <label class="block">
            <span class="text-[11px] text-slate-500">跨境中转节点（可选）</span>
            <select v-model="form.transitId" class="hud-input mt-1">
              <option value="">— 不绑定 —</option>
              <option v-for="node in transit" :key="node.id" :value="node.id">
                {{ node.label }}（{{ node.host }}:{{ node.port }}）
              </option>
            </select>
          </label>

          <label class="flex cursor-pointer items-start gap-2 rounded border border-[#1c2432] bg-[#0a0e15] px-2.5 py-2">
            <input v-model="form.useTransit" type="checkbox" class="mt-0.5 h-3.5 w-3.5 accent-cyan-500" />
            <span>
              <span class="block text-[11.5px] text-slate-300">开启中转加速（双跳）</span>
              <span class="mt-0.5 block text-[10px] leading-snug text-slate-600">
                生成 out-resi → detour → out-transit 链式转发
              </span>
            </span>
          </label>

          <label class="block">
            <span class="text-[11px] text-slate-500">绑定比特环境</span>
            <select v-model="form.bitbrowserId" class="hud-input mt-1" :disabled="profilesLoading" @change="onBindChange">
              <option value="">— 不绑定 —</option>
              <option v-for="profile in profiles" :key="profile.id" :value="profile.id">
                {{ profile.name }}
              </option>
            </select>
            <span v-if="profilesLoading" class="mt-1 block text-[10px] text-slate-600">正在读取环境列表…</span>
            <span v-else-if="profilesOffline" class="mt-1 block text-[10px] text-amber-300/90">
              比特浏览器未启动或本地 API 未连接
            </span>
            <span v-else class="mt-1 block text-[10px] text-slate-600">已被其它槽位占用的环境不会出现在列表中</span>
          </label>

          <div class="grid grid-cols-[1fr_96px] gap-2">
            <label class="block">
              <span class="text-[11px] text-slate-500">目标国家</span>
              <input
                v-model="form.targetCountry"
                class="hud-input hud-mono mt-1 uppercase"
                placeholder="US"
                maxlength="2"
              />
            </label>
            <label class="block">
              <span class="text-[11px] text-slate-500">本地端口 *</span>
              <input v-model="form.localPort" class="hud-input hud-mono mt-1" placeholder="21001" inputmode="numeric" />
            </label>
          </div>

          <button class="hud-btn w-full text-[11px]" type="button" @click="emit('probePort')">
            <Globe :size="11" /> 检测端口占用
          </button>
          <p v-if="portHint" class="text-[10.5px] text-slate-500">{{ portHint }}</p>

          <div class="space-y-1 border-t border-[#1c2432] pt-2 text-[10px] leading-relaxed text-slate-600">
            <p v-if="selectedResidential">住宅：{{ selectedResidential.host }}:{{ selectedResidential.port }}</p>
            <p v-if="selectedTransit">
              中转：<span :class="PROTOCOL_TONE[selectedTransit.protocol]">{{ selectedTransit.protocol }}</span>
              {{ selectedTransit.host }}:{{ selectedTransit.port }}
            </p>
            <p>所有体检请求经 socks5h 隧道出网，不走本机直连。</p>
          </div>
        </div>

        <footer class="flex items-center justify-end gap-2 border-t border-[#1c2432] px-4 py-3">
          <button class="hud-btn" type="button" @click="emit('close')">取消</button>
          <button class="hud-btn hud-btn-primary" type="button" :disabled="busy" @click="emit('save')">
            <CircleDot :size="12" /> {{ isNew ? '创建槽位' : '保存修改' }}
          </button>
        </footer>
      </aside>
    </div>
  </Transition>
</template>

<style scoped>
.drawer-enter-active,
.drawer-leave-active {
  transition: opacity 160ms ease;
}
.drawer-enter-active .drawer-panel,
.drawer-leave-active .drawer-panel {
  transition: transform 180ms ease;
}
.drawer-enter-from,
.drawer-leave-to {
  opacity: 0;
}
.drawer-enter-from .drawer-panel,
.drawer-leave-to .drawer-panel {
  transform: translateX(20px);
}
</style>
