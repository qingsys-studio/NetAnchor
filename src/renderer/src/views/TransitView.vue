<script setup lang="ts">
import { computed, ref } from 'vue'
import { Activity, ArrowRightLeft, Plus, Trash, Zap } from '@lucide/vue'
import HudPanel from '../components/HudPanel.vue'
import {
  TRANSIT_PROTOCOLS,
  TRANSIT_PROTOCOL_LABELS,
  type HandshakeResult,
  type TransitNodeView,
  type TransitProtocol,
} from '@shared/domain'

const props = defineProps<{
  nodes: TransitNodeView[]
  handshake: Record<string, HandshakeResult>
  busy: boolean
}>()

const emit = defineEmits<{
  save: [draft: Record<string, unknown>]
  remove: [id: string]
  test: [id: string]
}>()

const editingId = ref<string | null>(null)
const testingId = ref<string | null>(null)

const SS_METHODS = [
  'aes-128-gcm',
  'aes-192-gcm',
  'aes-256-gcm',
  'chacha20-ietf-poly1305',
  'xchacha20-ietf-poly1305',
  '2022-blake3-aes-128-gcm',
  '2022-blake3-aes-256-gcm',
]

const blank = () => ({
  label: '',
  protocol: 'socks5' as TransitProtocol,
  host: '',
  port: '',
  username: '',
  password: '',
  method: 'aes-256-gcm',
  uuid: '',
  sni: '',
  tls: true,
})

const form = ref(blank())

const isNew = computed(() => editingId.value === null)
const needsSecret = computed(() => form.value.protocol !== 'vless')
const needsUuid = computed(() => form.value.protocol === 'vless')
const needsMethod = computed(() => form.value.protocol === 'shadowsocks')

function reset(): void {
  editingId.value = null
  form.value = blank()
}

function startEdit(node: TransitNodeView): void {
  editingId.value = node.id
  form.value = {
    label: node.label,
    protocol: node.protocol,
    host: node.host,
    port: String(node.port),
    username: node.username,
    password: '',
    method: node.method || 'aes-256-gcm',
    uuid: '',
    sni: node.sni,
    tls: node.tls,
  }
}

function submit(): void {
  emit('save', {
    id: editingId.value ?? undefined,
    label: form.value.label,
    protocol: form.value.protocol,
    host: form.value.host,
    port: form.value.port === '' ? 0 : Number(form.value.port),
    username: form.value.username,
    password: form.value.password,
    method: form.value.method,
    uuid: form.value.uuid,
    sni: form.value.sni,
    tls: form.value.tls,
    enabled: true,
  })
  reset()
}

async function runTest(id: string): Promise<void> {
  testingId.value = id
  try {
    emit('test', id)
  } finally {
    setTimeout(() => {
      testingId.value = null
    }, 600)
  }
}

function hsOf(id: string): HandshakeResult | undefined {
  return props.handshake[id]
}

function hsLabel(id: string): string {
  const hs = hsOf(id)
  if (!hs) return '未测试'
  if (!hs.reachable) return hs.detail.slice(0, 18)
  return `${hs.handshakeMs ?? hs.tcpMs ?? '—'}ms`
}

function hsReachable(id: string): boolean {
  return hsOf(id)?.reachable === true
}

const PROTOCOL_TONE: Record<TransitProtocol, string> = {
  socks5: 'text-sky-300 border-sky-800',
  shadowsocks: 'text-violet-300 border-violet-800',
  vless: 'text-cyan-300 border-cyan-800',
}
</script>

<template>
  <div class="grid h-full grid-cols-[1fr_340px] gap-3">
    <HudPanel title="跨境中转节点" :subtitle="`共 ${nodes.length} 个节点`" dense>
      <template #actions>
        <button class="hud-btn h-6 px-2 text-[11px]" @click="reset">
          <Plus :size="11" /> 新建
        </button>
      </template>

      <div class="h-full overflow-auto">
        <table v-if="nodes.length > 0" class="w-full">
          <thead class="sticky top-0 bg-[#0b0f16]">
            <tr class="text-left">
              <th class="hud-label px-3.5 py-1.5 font-semibold">标签</th>
              <th class="hud-label px-2 py-1.5 font-semibold">协议</th>
              <th class="hud-label px-2 py-1.5 font-semibold">地址</th>
              <th class="hud-label px-2 py-1.5 font-semibold">握手延迟</th>
              <th class="hud-label w-[96px] px-2 py-1.5 text-right font-semibold">操作</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-[#151c27]">
            <tr
              v-for="node in nodes"
              :key="node.id"
              class="cursor-pointer transition hover:bg-[#11161f]"
              :class="editingId === node.id ? 'bg-cyan-500/[0.06]' : ''"
              @click="startEdit(node)"
            >
              <td class="px-3.5 py-2">
                <div class="flex items-center gap-1.5">
                  <ArrowRightLeft :size="11" class="shrink-0 text-slate-600" />
                  <span class="truncate text-[12px] text-slate-200">{{ node.label }}</span>
                </div>
              </td>
              <td class="px-2 py-2">
                <span
                  class="hud-mono shrink-0 rounded border px-1.5 py-[1px] text-[9.5px] uppercase"
                  :class="PROTOCOL_TONE[node.protocol]"
                >
                  {{ node.protocol }}
                </span>
              </td>
              <td class="hud-mono px-2 py-2 text-[11px] text-slate-400">{{ node.host }}:{{ node.port }}</td>
              <td class="px-2 py-2">
                <div v-if="hsOf(node.id)" class="hud-mono text-[10.5px]">
                  <span v-if="hsReachable(node.id)" class="text-emerald-300">
                    {{ hsLabel(node.id) }}
                  </span>
                  <span v-else class="text-rose-300">{{ hsLabel(node.id) }}</span>
                </div>
                <span v-else class="hud-mono text-[10.5px] text-slate-600">未测试</span>
              </td>
              <td class="px-2 py-2 text-right">
                <div class="flex items-center justify-end gap-1">
                  <button
                    class="no-drag rounded p-1 transition hover:bg-cyan-950/60"
                    title="TCP 连通性与握手测试"
                    :disabled="testingId === node.id"
                    @click.stop="runTest(node.id)"
                  >
                    <Activity
                      :size="11"
                      class="text-cyan-500/80 hover:text-cyan-300"
                      :class="testingId === node.id ? 'animate-pulse' : ''"
                    />
                  </button>
                  <button
                    class="no-drag rounded p-1 transition hover:bg-rose-950/50"
                    title="删除"
                    @click.stop="emit('remove', node.id)"
                  >
                    <Trash :size="11" class="text-rose-500/70 hover:text-rose-400" />
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>

        <div v-else class="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
          <ArrowRightLeft :size="22" :stroke-width="1.2" class="text-slate-700" />
          <div>
            <p class="text-[12px] text-slate-500">还没有跨境中转节点</p>
            <p class="mt-1 text-[11px] text-slate-600">中转节点用于双跳加速，可提升住宅节点延迟</p>
          </div>
          <button class="hud-btn hud-btn-primary" @click="reset"><Plus :size="12" /> 录入中转节点</button>
        </div>
      </div>
    </HudPanel>

    <HudPanel title="节点详情" dense>
      <div class="space-y-2.5 p-3.5">
        <div class="flex items-center justify-between">
          <span class="hud-label">{{ isNew ? '新建中转' : '编辑中转' }}</span>
          <button class="hud-btn h-6 px-2 text-[10.5px]" @click="reset"><Plus :size="10" /> 新建</button>
        </div>

        <label class="block">
          <span class="text-[11px] text-slate-500">标签 *</span>
          <input v-model="form.label" class="hud-input mt-1" placeholder="如 HK-Transit" />
        </label>

        <label class="block">
          <span class="text-[11px] text-slate-500">协议 *</span>
          <select v-model="form.protocol" class="hud-input mt-1">
            <option v-for="p in TRANSIT_PROTOCOLS" :key="p" :value="p">{{ TRANSIT_PROTOCOL_LABELS[p] }}</option>
          </select>
        </label>

        <div class="grid grid-cols-[1fr_88px] gap-2">
          <label class="block">
            <span class="text-[11px] text-slate-500">主机 *</span>
            <input v-model="form.host" class="hud-input mt-1" placeholder="transit.example.com" />
          </label>
          <label class="block">
            <span class="text-[11px] text-slate-500">端口 *</span>
            <input v-model="form.port" class="hud-input hud-mono mt-1" placeholder="1080" inputmode="numeric" />
          </label>
        </div>

        <template v-if="form.protocol === 'socks5'">
          <label class="block">
            <span class="text-[11px] text-slate-500">用户名</span>
            <input v-model="form.username" class="hud-input mt-1" placeholder="可选" />
          </label>
        </template>

        <template v-if="needsMethod">
          <label class="block">
            <span class="text-[11px] text-slate-500">加密方法 *</span>
            <select v-model="form.method" class="hud-input mt-1">
              <option v-for="m in SS_METHODS" :key="m" :value="m">{{ m }}</option>
            </select>
          </label>
        </template>

        <label v-if="needsUuid" class="block">
          <span class="text-[11px] text-slate-500">UUID *</span>
          <input
            v-model="form.uuid"
            class="hud-input hud-mono mt-1"
            :placeholder="isNew ? 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx' : '留空保持不变'"
          />
        </label>

        <label v-if="needsSecret" class="block">
          <span class="text-[11px] text-slate-500">{{ form.protocol === 'socks5' ? '密码' : '密码 *' }}</span>
          <input
            v-model="form.password"
            type="password"
            class="hud-input mt-1"
            :placeholder="isNew ? '必填' : '已设置（留空保持不变）'"
          />
        </label>

        <template v-if="form.protocol === 'vless'">
          <label class="block">
            <span class="text-[11px] text-slate-500">SNI</span>
            <input v-model="form.sni" class="hud-input mt-1" placeholder="留空则使用主机地址" />
          </label>
          <label class="flex items-center gap-2">
            <input v-model="form.tls" type="checkbox" class="h-3.5 w-3.5 accent-cyan-500" />
            <span class="text-[11.5px] text-slate-400">启用 TLS</span>
          </label>
        </template>

        <button class="hud-btn hud-btn-primary w-full" :disabled="busy" @click="submit">
          <Zap :size="12" /> {{ isNew ? '创建中转节点' : '保存修改' }}
        </button>

        <p class="border-t border-[#1c2432] pt-2 text-[10.5px] leading-relaxed text-slate-600">
          点击行内探针图标可测试 TCP 连通性与 SOCKS5 握手延迟。凭据仅存于主进程。
        </p>
      </div>
    </HudPanel>
  </div>
</template>
