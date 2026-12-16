<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";

/**
 * A part of the data page that fetches its own data (Pair, 提醒的效果, 服务状态, a module's part …):
 * its content is mounted only once the page wants it (`show`: it came near the view or was jumped
 * to), with a placeholder of about its height until then. Once mounted it tells whether it drew
 * anything, so the page's map leaves out the parts that are not there for this viewer. The element
 * itself stays the same throughout, so the page's observers keep watching it.
 */
const props = defineProps<{ id: string; show: boolean }>();
const emit = defineEmits<{ empty: [empty: boolean] }>();
const root = ref<HTMLElement>();
let observer: ResizeObserver | null = null;
watch(() => props.show, (show) => {
  observer?.disconnect(); observer = null;
  const el = root.value;
  if (!show || !el) return;
  observer = new ResizeObserver(() => emit("empty", el.offsetHeight === 0));
  observer.observe(el);
}, { flush: "post", immediate: true });
onBeforeUnmount(() => observer?.disconnect());
</script>

<template>
  <div :id="`s-${id}`" ref="root" class="lazy" :class="{ waiting: !show }" :data-block="id" :aria-busy="!show"><slot v-if="show" /></div>
</template>

<style scoped>
.lazy { min-width: 0; scroll-margin-top: 16px; }
.lazy:not(.waiting):empty { display: none; }
.waiting { min-height: 160px; }
@media (max-width: 860px) {
  .lazy { scroll-margin-top: 104px; }
}
</style>
