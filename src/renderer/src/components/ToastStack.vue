<script setup lang="ts">
import { Check, Info, ShieldExclamationPoint, X } from '@lucide/vue'

defineProps<{ kind: 'ok' | 'error' | 'warn'; message: string }>()
defineEmits<{ close: [] }>()

const ICON = { ok: Check, error: ShieldExclamationPoint, warn: Info }
const TONE = {
  ok: 'border-emerald-800 bg-emerald-950/90 text-emerald-200',
  error: 'border-rose-800 bg-rose-950/90 text-rose-200',
  warn: 'border-amber-800 bg-amber-950/90 text-amber-200',
}
</script>

<template>
  <div class="pointer-events-auto flex items-start gap-2.5 rounded border px-3 py-2.5 shadow-2xl backdrop-blur" :class="TONE[kind]">
    <component :is="ICON[kind]" :size="14" class="mt-0.5 shrink-0" />
    <p class="max-w-[420px] text-[12px] leading-relaxed">{{ message }}</p>
    <button class="no-drag ml-1 shrink-0 opacity-60 transition hover:opacity-100" @click="$emit('close')">
      <X :size="13" />
    </button>
  </div>
</template>
