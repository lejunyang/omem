<script setup lang="ts">
import { computed } from "vue";
import { copyHref } from "../../lib/wiki-references";
import { toast } from "../../store";
import Icon from "../Icon.vue";

const props = withDefaults(defineProps<{
  href?: string; span?: { from?: number; to?: number } | null; lines?: number; label?: string; compact?: boolean;
}>(), { label: "复制引用" });
const address = computed(() => copyHref(props.href, props.span, props.lines));

async function copy() {
  if (!address.value) return;
  try {
    await navigator.clipboard.writeText(address.value);
    toast("已复制引用链接", "ok");
  } catch {
    toast("请右键或长按此按钮，选择复制链接地址。", "error");
  }
}
</script>

<template>
  <a v-if="address" :href="address" role="button" :aria-label="label" :title="`${label} · ${address}`"
    class="btn ghost sm" :class="{ icon: compact }" @click.stop.prevent="copy" @keydown.space.stop.prevent="copy">
    <Icon name="link" :size="14" /><template v-if="!compact">{{ label }}</template>
  </a>
</template>

<style scoped>
.btn { flex: none; }
</style>
