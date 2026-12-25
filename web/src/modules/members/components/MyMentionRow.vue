<script setup lang="ts">
/**
 * One row of 有人找你 on the account page: styles.css `.set-row`, with whether the value is one's own or the
 * default, and a button back to the default. `fallback`: the default in words; without it (what does not
 * work for a member) the row only says why.
 */
defineProps<{ label: string; hint?: string; own?: boolean; fallback?: string; off?: boolean; block?: boolean; busy?: boolean }>();
defineEmits<{ reset: [] }>();
</script>

<template>
  <div class="set-row" :class="{ off, block }">
    <div class="set-row-text">
      <div class="set-row-label">{{ label }}</div>
      <div v-if="hint" class="set-row-hint">{{ hint }}</div>
      <div v-if="fallback" class="set-row-hint">
        <template v-if="own">你自己设的，默认是{{ fallback }}。<button type="button" class="btn ghost sm" :disabled="busy" :aria-label="`${label}：恢复默认`" @click="$emit('reset')">恢复默认</button></template>
        <template v-else>跟着默认</template>
      </div>
    </div>
    <div class="set-row-ctl" :class="{ ro: off }" :inert="off || undefined"><slot /></div>
  </div>
</template>
