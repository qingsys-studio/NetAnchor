<script setup lang="ts">
import { computed, ref } from 'vue'
import { CircleCheck, CircleDot, Plus, Server, Trash, Upload } from '@lucide/vue'
import HudPanel from '../components/HudPanel.vue'
import ResidentialImportDialog from '../components/ResidentialImportDialog.vue'
import {
  RESIDENTIAL_SOURCE_LABELS,
  type ResidentialNodeView,
  type ResidentialSource,
} from '@shared/domain'

const props = defineProps<{
  nodes: ResidentialNodeView[]
  busy: boolean
}>()

const emit = defineEmits<{
  save: [draft: Record<string, unknown>]
  remove: [id: string]
  import: [payload: { text: string; sourceHint: ResidentialSource; labelPrefix: string }]
  preview: [payload: { text: string; sourceHint: ResidentialSource }]
  toast: [kind: 'ok' | 'error' | 'warn', message: string]
}>()

const showImport = ref(false)
const filter = ref('')
const editingId = ref<string | null>(null)
const importDialog = ref<InstanceType<typeof ResidentialImportDialog> | null>(null)
const previewResult = ref<unknown>(null)

const form = ref({
  label: '',
  host: '',
  port: '',
  username: '',
  password: '',
  source: 'manual' as ResidentialSource,
})

const filtered = computed(() => {
  const term = filter.value.trim().toLowerCase()
  if (term.length === 0) return props.nodes
  return props.nodes.filter(
    (n) =>
      n.label.toLowerCase().includes(term) ||
      n.host.toLowerCase().includes(term) ||
      n.username.toLowerCase().includes(term),
  )
})

const sourceStats = computed(() => {
  const acc: Record<string, number> = {}
  for (const n of props.nodes) acc[n.source] = (acc[n.source] ?? 0) + 1
  return acc
})

function resetForm(): void {
  editingId.value = null
  form.value = { label: '', host: '', port: '', username: '', password: '', source: 'manual' }
}

function startCreate(): void {
  resetForm()
}

function startEdit(node: ResidentialNodeView): void {
  editingId.value = node.id
  form.value = {
    label: node.label,
    host: node.host,
    port: String(node.port),
    username: node.username,
    password: '',
    source: node.source,
  }
}

function submit(): void {
  emit('save', {
    id: editingId.value ?? undefined,
    label: form.value.label,
    host: form.value.host,
    port: form.value.port === '' ? 0 : Number(form.value.port),
    username: form.value.username,
    password: form.value.password,
    source: form.value.source,
    enabled: true,
  })
  resetForm()
}

function handlePreview(payload: { text: string; sourceHint: ResidentialSource }): void {
  previewResult.value = payload
  emit('preview', payload)
}

/** 父组件把解析结果回填给弹窗 */
function setPreviewResult(result: unknown): void {
  importDialog.value?.setPreview(result as never)
}

function handleImport(payload: { text: string; sourceHint: ResidentialSource; labelPrefix: string }): void {
  emit('import', payload)
  showImport.value = false
}

defineExpose({ setPreviewResult })
</script>

<template>
  <div class="grid h-full grid-cols-[1fr_340px] gap-3">
    <HudPanel title="静态住宅节点池" :subtitle="`共 ${nodes.length} 个节点`" dense>
      <template #actions>
        <input v-model="filter" class="hud-input hud-mono h-6 w-[130px] py-0 text-[11px]" placeholder="过滤…" />
        <button class="hud-btn h-6 px-2 text-[11px]" @click="showImport = true">
          <Upload :size="11" /> 批量导入
        </button>
      </template>

      <!-- 来源统计 -->
      <div class="flex items-center gap-3 border-b border-[#151c27] px-3.5 py-1.5">
        <span v-for="(count, src) in sourceStats" :key="src" class="hud-mono flex items-center gap-1 text-[10px]">
          <span class="text-slate-500">{{ RESIDENTIAL_SOURCE_LABELS[src as ResidentialSource] ?? src }}</span>
          <span class="text-cyan-400">{{ count }}</span>
        </span>
        <span v-if="nodes.length === 0" class="hud-mono text-[10px] text-slate-600">尚无节点</span>
      </div>

      <!-- 节点列表 -->
      <div class="h-full overflow-auto">
        <table v-if="filtered.length > 0" class="w-full">
          <thead class="sticky top-0 bg-[#0b0f16]">
            <tr class="text-left">
              <th class="hud-label px-3.5 py-1.5 font-semibold">标签</th>
              <th class="hud-label px-2 py-1.5 font-semibold">地址</th>
              <th class="hud-label px-2 py-1.5 font-semibold">用户名</th>
              <th class="hud-label px-2 py-1.5 font-semibold">来源</th>
              <th class="hud-label px-2 py-1.5 font-semibold">凭据</th>
              <th class="hud-label w-[80px] px-2 py-1.5 text-right font-semibold">操作</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-[#151c27]">
            <tr
              v-for="node in filtered"
              :key="node.id"
              class="cursor-pointer transition hover:bg-[#11161f]"
              :class="editingId === node.id ? 'bg-cyan-500/[0.06]' : ''"
              @click="startEdit(node)"
            >
              <td class="px-3.5 py-2">
                <div class="flex items-center gap-1.5">
                  <Server :size="11" class="shrink-0 text-slate-600" />
                  <span class="truncate text-[12px] text-slate-200">{{ node.label }}</span>
                </div>
              </td>
              <td class="hud-mono px-2 py-2 text-[11px] text-slate-400">{{ node.host }}:{{ node.port }}</td>
              <td class="hud-mono px-2 py-2 text-[11px] text-slate-500">{{ node.username || '—' }}</td>
              <td class="px-2 py-2">
                <span class="hud-mono rounded border border-[#2a3547] px-1.5 py-[1px] text-[9.5px] uppercase text-slate-400">
                  {{ RESIDENTIAL_SOURCE_LABELS[node.source] }}
                </span>
              </td>
              <td class="px-2 py-2">
                <span v-if="node.secretSet" class="flex items-center gap-1 text-[10px] text-emerald-400/80">
                  <CircleCheck :size="10" /> 已保存
                </span>
                <span v-else class="text-[10px] text-rose-400/80">缺失</span>
              </td>
              <td class="px-2 py-2 text-right">
                <button
                  class="no-drag rounded p-1 transition hover:bg-rose-950/50"
                  title="删除"
                  @click.stop="emit('remove', node.id)"
                >
                  <Trash :size="11" class="text-rose-500/70 hover:text-rose-400" />
                </button>
              </td>
            </tr>
          </tbody>
        </table>

        <div v-else class="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
          <Server :size="22" :stroke-width="1.2" class="text-slate-700" />
          <div>
            <p class="text-[12px] text-slate-500">还没有静态住宅节点</p>
            <p class="mt-1 text-[11px] text-slate-600">支持粘贴代理商导出的批量列表，自动识别格式</p>
          </div>
          <button class="hud-btn hud-btn-primary" @click="showImport = true">
            <Upload :size="12" /> 批量导入节点
          </button>
        </div>
      </div>
    </HudPanel>

    <!-- 编辑面板 -->
    <HudPanel title="节点详情" dense>
      <div class="space-y-2.5 p-3.5">
        <div class="flex items-center justify-between">
          <span class="hud-label">{{ editingId ? '编辑节点' : '新建节点' }}</span>
          <button class="hud-btn h-6 px-2 text-[10.5px]" @click="startCreate">
            <Plus :size="10" /> 新建
          </button>
        </div>

        <label class="block">
          <span class="text-[11px] text-slate-500">标签 *</span>
          <input v-model="form.label" class="hud-input mt-1" placeholder="如 US-Res-001" />
        </label>

        <div class="grid grid-cols-[1fr_88px] gap-2">
          <label class="block">
            <span class="text-[11px] text-slate-500">主机 *</span>
            <input v-model="form.host" class="hud-input mt-1" placeholder="gate.example.com" />
          </label>
          <label class="block">
            <span class="text-[11px] text-slate-500">端口 *</span>
            <input v-model="form.port" class="hud-input hud-mono mt-1" placeholder="8000" inputmode="numeric" />
          </label>
        </div>

        <label class="block">
          <span class="text-[11px] text-slate-500">用户名</span>
          <input v-model="form.username" class="hud-input mt-1" placeholder="可选" />
        </label>

        <label class="block">
          <span class="text-[11px] text-slate-500">密码</span>
          <input
            v-model="form.password"
            type="password"
            class="hud-input mt-1"
            :placeholder="editingId ? '已设置（留空保持不变）' : '必填'"
          />
        </label>

        <label class="block">
          <span class="text-[11px] text-slate-500">来源</span>
          <select v-model="form.source" class="hud-input mt-1">
            <option v-for="(label, key) in RESIDENTIAL_SOURCE_LABELS" :key="key" :value="key">{{ label }}</option>
          </select>
        </label>

        <button class="hud-btn hud-btn-primary w-full" :disabled="busy" @click="submit">
          <CircleDot :size="12" /> {{ editingId ? '保存修改' : '创建节点' }}
        </button>

        <p class="border-t border-[#1c2432] pt-2 text-[10.5px] leading-relaxed text-slate-600">
          凭据由主进程保管，仅用于生成 sing-box 出站配置，不会回传界面。
        </p>
      </div>
    </HudPanel>

    <ResidentialImportDialog
      v-if="showImport"
      ref="importDialog"
      :busy="busy"
      @close="showImport = false"
      @submit="handleImport"
      @preview="handlePreview"
    />
  </div>
</template>
