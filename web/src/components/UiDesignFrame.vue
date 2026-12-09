<script setup lang="ts">
import UiDesignTabs from "./UiDesignTabs.vue";
import type { UdTab } from "../lib/uidesign";

/**
 * The frame of the 设计 pages: a 320px list column (the tabs and the list's own controls on top, then
 * the list) and the opened object beside it. On a narrow screen the list sits on top (at most 36vh).
 */
defineProps<{ tab: UdTab }>();
</script>

<template>
  <div class="ud-frame">
    <aside class="ud-list-col">
      <div class="ud-head">
        <div class="row ud-top"><UiDesignTabs :current="tab" /><span class="spacer" /><slot name="tools" /></div>
        <slot name="head" />
      </div>
      <div class="ud-items"><slot name="list" /></div>
    </aside>
    <main class="ud-detail"><slot /></main>
  </div>
</template>

<style scoped>
.ud-frame {
  display: flex;
  height: 100%;
}
.ud-list-col {
  width: 320px;
  flex: none;
  border-right: 1px solid var(--line);
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.ud-head {
  padding: 12px 12px 10px;
  border-bottom: 1px solid var(--line);
  display: grid;
  gap: 8px;
  justify-items: start;
}
.ud-head > :deep(*) {
  max-width: 100%;
}
.ud-top {
  width: 100%;
  gap: 8px;
}
.ud-items {
  overflow-y: auto;
  padding: 6px;
  flex: 1;
  min-height: 0;
}
/* A row of the list: a title (two lines at most), a line of short facts. */
.ud-items :deep(.ud-row) {
  display: grid;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 8px;
  color: inherit;
  min-width: 0;
}
.ud-items :deep(.ud-row:hover) {
  background: var(--hover);
  text-decoration: none;
}
.ud-items :deep(.ud-row.on) {
  background: var(--accent-soft);
}
.ud-items :deep(.ud-row .t) {
  font-weight: 550;
  min-width: 0;
}
.ud-items :deep(.ud-row .meta) {
  gap: 4px 8px;
  min-width: 0;
}
.ud-items :deep(.none) {
  padding: 10px;
  margin: 0;
}
.ud-detail {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  padding: 20px 28px 48px;
}
@media (max-width: 760px) {
  .ud-frame {
    flex-direction: column;
  }
  .ud-list-col {
    width: 100%;
    max-height: 36vh;
    border-right: 0;
    border-bottom: 1px solid var(--line);
  }
  .ud-detail {
    padding: 14px 12px 32px;
  }
}
</style>
