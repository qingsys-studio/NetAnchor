<script setup lang="ts">
import { computed, reactive, watch } from 'vue'
import { Save, ShieldExclamationPoint, Trash, X } from '@lucide/vue'
import {
  OUTBOUND_LABELS,
  OUTBOUND_TYPES,
  type OutboundType,
  type ProfileView,
} from '@shared/domain'
import type { ProfileDraft } from '@shared/ipc'

const props = defineProps<{
  profile: ProfileView | null
  saving: boolean
}>()

const emit = defineEmits<{
  submit: [draft: ProfileDraft]
  cancel: []
  remove: [id: string]
}>()

interface FormState {
  id: string
  name: string
  remark: string
  enabled: boolean
  type: OutboundType
  server: string
  serverPort: string
  sni: string
  skipCertVerify: boolean
  username: string
  password: string
  method: string
  uuid: string
  alterId: string
  security: string
  tls: boolean
  flow: string
  obfsPassword: string
}

const blank = (): FormState => ({
  id: '',
  name: '',
  remark: '',
  enabled: true,
  type: 'direct',
  server: '',
  serverPort: '',
  sni: '',
  skipCertVerify: false,
  username: '',
  password: '',
  method: 'aes-256-gcm',
  uuid: '',
  alterId: '0',
  security: 'auto',
  tls: true,
  flow: '',
  obfsPassword: '',
})

const form = reactive<FormState>(blank())

// 切换选中档案时整体重灌表单（凭据字段始终留空，代表沿用原值）
watch(
  () => props.profile,
  (next) => {
    const base = blank()
    if (!next) {
      Object.assign(form, base)
      return
    }
    Object.assign(form, base, {
      id: next.id,
      name: next.name,
      remark: next.remark,
      enabled: next.enabled,
      type: next.type,
      server: next.server,
      serverPort: next.serverPort > 0 ? String(next.serverPort) : '',
      sni: next.sni,
      skipCertVerify: next.skipCertVerify,
      username: next.username,
      method: next.method || 'aes-256-gcm',
      alterId: String(next.alterId),
      security: next.security || 'auto',
      tls: next.tls,
      flow: next.flow,
    })
  },
  { immediate: true },
)

const isNew = computed(() => form.id === '')
const isRemote = computed(() => form.type !== 'direct')
const needsTlsToggle = computed(() => form.type === 'vmess' || form.type === 'vless')
const secretSet = computed(() => props.profile?.secretSet ?? false)

const secretLabel = computed(() => {
  switch (form.type) {
    case 'vmess':
    case 'vless':
      return 'UUID'
    case 'socks':
    case 'http':
    case 'trojan':
    case 'hysteria2':
    case 'shadowsocks':
      return '密码'
    default:
      return ''
  }
})

const secretPlaceholder = computed(() =>
  secretSet.value ? '已设置（留空保持不变）' : form.type === 'vmess' || form.type === 'vless' ? 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx' : '必填',
)

const METHODS = [
  'aes-128-gcm',
  'aes-192-gcm',
  'aes-256-gcm',
  'chacha20-ietf-poly1305',
  'xchacha20-ietf-poly1305',
  '2022-blake3-aes-128-gcm',
  '2022-blake3-aes-256-gcm',
]

function submit(): void {
  const draft: ProfileDraft = {
    id: form.id || undefined,
    name: form.name,
    remark: form.remark,
    enabled: form.enabled,
    type: form.type,
    server: form.server,
    serverPort: form.serverPort === '' ? 0 : Number(form.serverPort),
    sni: form.sni,
    skipCertVerify: form.skipCertVerify,
    username: form.username,
    password: form.password,
    method: form.method,
    uuid: form.uuid,
    alterId: form.alterId === '' ? 0 : Number(form.alterId),
    security: form.security,
    tls: form.tls,
    flow: form.flow,
    obfsPassword: form.obfsPassword,
  }
  emit('submit', draft)
}
</script>

<template>
  <div class="flex h-full flex-col">
    <header class="flex items-center justify-between border-b border-[#1c2432] px-3.5 py-2.5">
      <div>
        <h2 class="hud-label text-slate-300">{{ isNew ? '新建档案' : '编辑档案' }}</h2>
        <p class="mt-0.5 text-[11px] text-slate-500">
          {{ isNew ? '填写出站参数，保存后可用于激活' : `ID ${form.id.slice(0, 8)}…` }}
        </p>
      </div>
      <button class="hud-btn" @click="emit('cancel')"><X :size="12" /> 关闭</button>
    </header>

    <div class="min-h-0 flex-1 space-y-3 overflow-auto p-3.5">
      <!-- 基础 -->
      <div class="grid grid-cols-2 gap-2.5">
        <label class="block">
          <span class="hud-label">名称 *</span>
          <input v-model="form.name" class="hud-input mt-1" placeholder="例如 香港-01" maxlength="64" />
        </label>
        <label class="block">
          <span class="hud-label">类型 *</span>
          <select v-model="form.type" class="hud-input mt-1">
            <option v-for="t in OUTBOUND_TYPES" :key="t" :value="t">{{ OUTBOUND_LABELS[t] }}</option>
          </select>
        </label>
      </div>

      <label class="block">
        <span class="hud-label">备注</span>
        <input v-model="form.remark" class="hud-input mt-1" placeholder="可选说明" maxlength="200" />
      </label>

      <label class="flex cursor-pointer items-center gap-2">
        <input v-model="form.enabled" type="checkbox" class="h-3.5 w-3.5 accent-cyan-500" />
        <span class="text-[12px] text-slate-300">启用此档案（参与配置生成）</span>
      </label>

      <!-- 远端参数 -->
      <template v-if="isRemote">
        <div class="border-t border-[#1c2432] pt-3">
          <div class="hud-label mb-2">服务器</div>
          <div class="grid grid-cols-[1fr_120px] gap-2.5">
            <label class="block">
              <span class="text-[11px] text-slate-500">地址 *</span>
              <input v-model="form.server" class="hud-input mt-1" placeholder="example.com 或 1.2.3.4" />
            </label>
            <label class="block">
              <span class="text-[11px] text-slate-500">端口 *</span>
              <input v-model="form.serverPort" class="hud-input mt-1 hud-mono" placeholder="443" inputmode="numeric" />
            </label>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2.5">
          <label class="block">
            <span class="text-[11px] text-slate-500">SNI / 证书域名</span>
            <input v-model="form.sni" class="hud-input mt-1" placeholder="留空则使用服务器地址" />
          </label>
          <label class="flex items-end gap-2 pb-2">
            <input v-model="form.skipCertVerify" type="checkbox" class="h-3.5 w-3.5 accent-amber-500" />
            <span class="text-[11.5px] text-slate-400">跳过证书校验</span>
          </label>
        </div>

        <!-- 类型专属 -->
        <div class="border-t border-[#1c2432] pt-3">
          <div class="hud-label mb-2">凭据</div>

          <div v-if="form.type === 'socks' || form.type === 'http'" class="space-y-2.5">
            <label class="block">
              <span class="text-[11px] text-slate-500">用户名</span>
              <input v-model="form.username" class="hud-input mt-1" placeholder="可选" />
            </label>
          </div>

          <div v-if="form.type === 'shadowsocks'" class="space-y-2.5">
            <label class="block">
              <span class="text-[11px] text-slate-500">加密方法 *</span>
              <select v-model="form.method" class="hud-input mt-1">
                <option v-for="m in METHODS" :key="m" :value="m">{{ m }}</option>
              </select>
            </label>
          </div>

          <div v-if="form.type === 'vmess'" class="grid grid-cols-2 gap-2.5">
            <label class="block">
              <span class="text-[11px] text-slate-500">alterId</span>
              <input v-model="form.alterId" class="hud-input mt-1 hud-mono" inputmode="numeric" />
            </label>
            <label class="block">
              <span class="text-[11px] text-slate-500">加密</span>
              <select v-model="form.security" class="hud-input mt-1">
                <option value="auto">auto</option>
                <option value="none">none</option>
                <option value="aes-128-gcm">aes-128-gcm</option>
                <option value="chacha20-poly1305">chacha20-poly1305</option>
              </select>
            </label>
          </div>

          <div v-if="form.type === 'vless'" class="space-y-2.5">
            <label class="block">
              <span class="text-[11px] text-slate-500">Flow</span>
              <select v-model="form.flow" class="hud-input mt-1">
                <option value="">不使用</option>
                <option value="xtls-rprx-vision">xtls-rprx-vision</option>
              </select>
            </label>
          </div>

          <div v-if="form.type === 'hysteria2'" class="space-y-2.5">
            <label class="block">
              <span class="text-[11px] text-slate-500">混淆密码（salamander，留空不启用）</span>
              <input v-model="form.obfsPassword" type="password" class="hud-input mt-1" placeholder="可选" />
            </label>
          </div>

          <!-- 通用凭据 -->
          <label class="mt-2.5 block">
            <span class="text-[11px] text-slate-500">{{ secretLabel }} *</span>
            <input
              v-if="form.type === 'vmess' || form.type === 'vless'"
              v-model="form.uuid"
              class="hud-input hud-mono mt-1"
              :placeholder="secretPlaceholder"
            />
            <input
              v-else
              v-model="form.password"
              type="password"
              class="hud-input mt-1"
              :placeholder="secretPlaceholder"
            />
          </label>

          <div v-if="needsTlsToggle" class="mt-2.5 flex items-center gap-2">
            <input v-model="form.tls" type="checkbox" class="h-3.5 w-3.5 accent-cyan-500" />
            <span class="text-[11.5px] text-slate-400">启用 TLS</span>
          </div>

          <p v-if="secretSet" class="mt-2 flex items-center gap-1.5 text-[10.5px] text-emerald-400/80">
            <ShieldExclamationPoint :size="11" /> 凭据已在主进程保存，留空不会覆盖
          </p>
        </div>
      </template>

      <div v-else class="rounded border border-[#1c2432] bg-[#0a0e15] px-3 py-2.5">
        <p class="text-[11.5px] leading-relaxed text-slate-500">直连出站无需服务器参数，流量不经过任何代理。</p>
      </div>
    </div>

    <footer class="flex items-center justify-between border-t border-[#1c2432] px-3.5 py-2.5">
      <button
        v-if="!isNew"
        class="hud-btn hud-btn-danger"
        @click="emit('remove', form.id)"
      >
        <Trash :size="12" /> 删除
      </button>
      <span v-else />
      <button class="hud-btn hud-btn-primary" :disabled="saving" @click="submit">
        <Save :size="12" /> {{ saving ? '保存中…' : '保存' }}
      </button>
    </footer>
  </div>
</template>
