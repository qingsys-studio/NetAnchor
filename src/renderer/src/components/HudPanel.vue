<script setup lang="ts">
defineProps<{ title: string; subtitle?: string; dense?: boolean }>()
</script>

<template>
  <section class="hud-panel flex flex-col overflow-hidden">
    <header
      class="flex items-center justify-between border-b border-[#1c2432] px-3.5"
      :class="dense ? 'py-2' : 'py-2.5'"
    >
      <div class="min-w-0">
        <h2 class="hud-label truncate text-slate-300">{{ title }}</h2>
        <p v-if="subtitle" class="mt-0.5 truncate text-[11px] text-slate-500">{{ subtitle }}</p>
      </div>
      <div class="no-drag flex shrink-0 items-center gap-1.5">
        <slot name="actions" />
      </div>
    </header>
    <div class="min-h-0 flex-1 overflow-auto" :class="dense ? 'p-0' : 'p-3.5'">
      <slot />
    </div>
    <footer v-if="$slots.footer" class="border-t border-[#1c2432] px-3.5 py-2">
      <slot name="footer" />
    </footer>
  </section>
</template>
