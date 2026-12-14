<script setup lang="ts">
defineProps<{ label: string; value: string; hint?: string; tone?: 'default' | 'ok' | 'warn' | 'danger' | 'accent' }>()

const TONE: Record<string, string> = {
  default: 'text-slate-200',
  ok: 'text-emerald-300',
  warn: 'text-amber-300',
  danger: 'text-rose-300',
  accent: 'text-cyan-300',
}
</script>

<template>
  <div class="hud-panel px-3 py-2.5">
    <div class="hud-label">{{ label }}</div>
    <div class="hud-mono mt-1 truncate text-[17px] font-semibold leading-tight" :class="TONE[tone ?? 'default']">
      {{ value }}
    </div>
    <div v-if="hint" class="mt-0.5 truncate text-[11px] text-slate-500">{{ hint }}</div>
  </div>
</template>
