<script setup lang="ts">
import { nextTick, ref, watch } from "vue";

/**
 * A long page's map of its sections (数据, 账号), always in view: a column at the left on wide screens (the
 * groups as small headings, each section a line), a row of chips at the top on narrow ones, scrolling
 * sideways. The section being read is marked; a click jumps to it. The marked one is kept in view
 * inside the nav itself (the page does not move for it).
 */
const props = defineProps<{ groups: { id: string; title: string; items: { id: string; title: string }[] }[]; active: string }>();
const emit = defineEmits<{ jump: [id: string] }>();
const root = ref<HTMLElement>();

function reveal(id: string) {
  const nav = root.value, el = nav?.querySelector<HTMLElement>(`[data-nav="${CSS.escape(id)}"]`);
  if (!nav || !el) return;
  const box = nav.getBoundingClientRect(), at = el.getBoundingClientRect();
  if (nav.scrollWidth > nav.clientWidth + 1) {
    if (at.left < box.left + 24 || at.right > box.right - 24) nav.scrollLeft += at.left - box.left - (box.width - at.width) / 2;
  } else if (nav.scrollHeight > nav.clientHeight + 1) {
    if (at.top < box.top + 24 || at.bottom > box.bottom - 24) nav.scrollTop += at.top - box.top - (box.height - at.height) / 2;
  }
}
watch(() => props.active, id => void nextTick(() => reveal(id)));
</script>

<template>
  <nav ref="root" class="toc" aria-label="这一页的各块">
    <div v-for="g in groups" :key="g.id" class="grp">
      <span class="grp-title">{{ g.title }}</span>
      <button v-for="s in g.items" :key="s.id" type="button" class="item" :data-nav="s.id" :aria-current="active === s.id ? 'location' : undefined" @click="emit('jump', s.id)" :title="s.title">{{ s.title }}</button>
    </div>
  </nav>
</template>

<style scoped>
.toc { position: sticky; top: 16px; align-self: start; display: flex; flex-direction: column; gap: 14px; max-height: calc(100vh - 32px); overflow-y: auto; padding: 2px 4px 16px 0; scrollbar-width: thin; }
.grp { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.grp-title { padding: 0 8px 4px; font-size: 11px; font-weight: 500; letter-spacing: .14em; color: var(--muted); }
.item { display: block; width: 100%; min-width: 0; padding: 5px 8px; border: 0; border-radius: 6px; background: none; color: var(--ink-2); font: inherit; font-size: 13px; line-height: 1.4; text-align: left; cursor: pointer; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; box-shadow: inset 2px 0 0 transparent; }
.item:hover { background: var(--hover); color: var(--ink); }
.item[aria-current="location"] { color: var(--ink); font-weight: 600; background: var(--sunken); box-shadow: inset 2px 0 0 var(--accent); }
.item:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }

/* Narrow: under the app's own bar at the top (App.vue .topbar, 45px), which stays there too. */
@media (max-width: 860px) {
  .toc { top: 45px; z-index: 5; flex-direction: row; gap: 4px; max-height: none; padding: 8px 0; overflow-x: auto; overflow-y: hidden; background: var(--bg); border-bottom: 1px solid var(--line); scrollbar-width: none; }
  .grp { flex-direction: row; align-items: center; gap: 4px; flex: none; }
  .grp + .grp::before { content: ""; flex: none; width: 1px; height: 16px; margin: 0 4px; background: var(--line); }
  .grp-title { display: none; }
  .item { width: auto; flex: none; height: 28px; padding: 0 12px; border-radius: 999px; box-shadow: none; }
  .item[aria-current="location"] { box-shadow: none; }
}
</style>
