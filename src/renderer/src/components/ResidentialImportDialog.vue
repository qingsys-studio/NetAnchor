<script setup lang="ts">
import { computed, ref } from 'vue'
import { ClipboardPaste, Info, Upload, X } from '@lucide/vue'
import {
  RESIDENTIAL_SOURCE_LABELS,
  type ResidentialSource,
} from '@shared/domain'
import type { ResidentialImportResult } from '@shared/ipc'

const props = defineProps<{ busy: boolean }>()
const emit = defineEmits<{
  close: []
  submit: [payload: { text: string; sourceHint: ResidentialSource; labelPrefix: string }]
  preview: [payload: { text: string; sourceHint: ResidentialSource }]
}>()

const text = ref('')
const sourceHint = ref<ResidentialSource>('manual')
const labelPrefix = ref('')
const preview = ref<ResidentialImportResult | null>(null)
const previewing = ref(false)

const FORMAT_HINTS = [
  { label: '冒号分隔', sample: 'gate.example.com:8000:user:pass' },
  { label: 'SOCKS5 URL', sample: 'socks5://user:pass@gate.example.com:8000' },
  { label: 'HTTP URL', sample: 'http://user:pass@gate.example.com:8000' },
]

const lineCount = computed(() =>
  text.value.split(/\r?\n/).filter((l) => l.trim().length > 0 && !l.trim().startsWith('#')).length,
)

const canSubmit = computed(() => lineCount.value > 0 && !props.busy)

async function runPreview(): Promise<void> {
  if (text.value.trim().length === 0) return
  previewing.value = true
  try {
    emit('preview', { text: text.value, sourceHint: sourceHint.value })
  } finally {
    previewing.value = false
  }
}

/** 由父组件在预览返回后调用 */
function setPreview(result: ResidentialImportResult | null): void {
  preview.value = result
}

function submit(): void {
  emit('submit', { text: text.value, sourceHint: sourceHint.value, labelPrefix: labelPrefix.value })
}

function pasteFromClipboard(): void {
  void navigator.clipboard.readText().then((clip) => {
    text.value = clip
    preview.value = null
  })
}

defineExpose({ setPreview })
</script>

<template>
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm">
    <div class="hud-panel flex max-h-[86vh] w-[720px] flex-col overflow-hidden">
      <header class="flex items-center justify-between border-b border-[#1c2432] px-4 py-3">
        <div>
          <h2 class="text-[13.5px] font-semibold text-slate-100">批量导入住宅节点</h2>
          <p class="mt-0.5 text-[11px] text-slate-500">
            每行一个节点，自动去重并校验端口范围（1-65535）
          </p>
        </div>
        <button class="hud-btn h-7 px-2" @click="emit('close')"><X :size="13" /></button>
      </header>

      <div class="min-h-0 flex-1 space-y-3 overflow-auto p-4">
        <!-- 格式说明 -->
        <div class="rounded border border-[#1c2432] bg-[#0a0e15] px-3 py-2.5">
          <div class="flex items-center gap-1.5 text-[11px] text-slate-400">
            <Info :size="12" class="text-cyan-500" />
            <span>支持以下三种代理商导出格式，可混用：</span>
          </div>
          <div class="mt-2 space-y-1">
            <div v-for="hint in FORMAT_HINTS" :key="hint.label" class="flex items-center gap-2">
              <span class="hud-label w-[64px] shrink-0">{{ hint.label }}</span>
              <code class="hud-mono min-w-0 flex-1 truncate text-[10.5px] text-cyan-300/80">{{ hint.sample }}</code>
            </div>
          </div>
        </div>

        <!-- 参数 -->
        <div class="grid grid-cols-2 gap-2.5">
          <label class="block">
            <span class="hud-label">来源标记</span>
            <select v-model="sourceHint" class="hud-input mt-1">
              <option v-for="(label, key) in RESIDENTIAL_SOURCE_LABELS" :key="key" :value="key">
                {{ label }}
              </option>
            </select>
          </label>
          <label class="block">
            <span class="hud-label">标签前缀（可选）</span>
            <input
              v-model="labelPrefix"
              class="hud-input mt-1"
              placeholder="如 US-Res，生成 US-Res-001"
            />
          </label>
        </div>

        <!-- 输入区 -->
        <div>
          <div class="mb-1 flex items-center justify-between">
            <span class="hud-label">节点列表（{{ lineCount }} 行）</span>
            <button class="hud-btn h-6 px-2 text-[10.5px]" @click="pasteFromClipboard">
              <ClipboardPaste :size="11" /> 粘贴
            </button>
          </div>
          <textarea
            v-model="text"
            class="hud-input hud-mono min-h-[180px] resize-y text-[11.5px] leading-relaxed"
            placeholder="gate.example.com:8000:user:pass&#10;socks5://user:pass@gate.example.com:8000&#10;http://user:pass@gate.example.com:8000"
            spellcheck="false"
          />
        </div>

        <!-- 预览结果 -->
        <div v-if="preview" class="space-y-2">
          <div class="grid grid-cols-4 gap-2">
            <div class="rounded border border-[#1c2432] bg-[#0a0e15] px-2.5 py-1.5">
              <div class="hud-label text-[9px]">总行数</div>
              <div class="hud-mono text-[15px] text-slate-200">{{ preview.totalLines }}</div>
            </div>
            <div class="rounded border border-emerald-900/60 bg-emerald-950/25 px-2.5 py-1.5">
              <div class="hud-label text-[9px]">可导入</div>
              <div class="hud-mono text-[15px] text-emerald-300">{{ preview.inserted }}</div>
            </div>
            <div class="rounded border border-amber-900/60 bg-amber-950/25 px-2.5 py-1.5">
              <div class="hud-label text-[9px]">重复跳过</div>
              <div class="hud-mono text-[15px] text-amber-300">{{ preview.skippedExisting }}</div>
            </div>
            <div class="rounded border border-rose-900/60 bg-rose-950/25 px-2.5 py-1.5">
              <div class="hud-label text-[9px]">格式错误</div>
              <div class="hud-mono text-[15px] text-rose-300">{{ preview.errors.length }}</div>
            </div>
          </div>

          <div v-if="preview.errors.length > 0" class="max-h-[130px] overflow-auto rounded border border-rose-900/60 bg-rose-950/20 p-2">
            <div v-for="err in preview.errors" :key="err.line" class="flex gap-2 py-[2px] text-[10.5px]">
              <span class="hud-mono w-[42px] shrink-0 text-rose-400">L{{ err.line }}</span>
              <span class="hud-mono min-w-0 flex-1 truncate text-slate-500">{{ err.raw }}</span>
              <span class="shrink-0 text-rose-300">{{ err.reason }}</span>
            </div>
          </div>
        </div>
      </div>

      <footer class="flex items-center justify-between border-t border-[#1c2432] px-4 py-2.5">
        <button class="hud-btn" :disabled="lineCount === 0 || previewing" @click="runPreview">
          <Info :size="12" /> 预览解析
        </button>
        <div class="flex items-center gap-2">
          <button class="hud-btn" @click="emit('close')">取消</button>
          <button class="hud-btn hud-btn-primary" :disabled="!canSubmit" @click="submit">
            <Upload :size="12" /> {{ busy ? '导入中…' : `导入 ${lineCount} 个节点` }}
          </button>
        </div>
      </footer>
    </div>
  </div>
</template>
