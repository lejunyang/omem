<script setup lang="ts">
import { computed, nextTick } from "vue";
import { rovingTarget } from "../shared/ui/keys";
import type { IconName } from "../shared/ui/icons/icons";
import UiCountDot from "../shared/ui/feedback/UiCountDot.vue";
import UiDot from "../shared/ui/feedback/UiDot.vue";
import UiIcon from "../shared/ui/icons/UiIcon.vue";
import type { PageStatus } from "./pages";

/**
 * 侧边栏的导航（设计说明 3.2 方案 A）：六格等分，图标在上、字在下，角标贴在图标右上角，一直看得见。
 * 页面不足六个时仍按六格的宽度靠左排（cols 至少 6），加到六页时就是稿子的样子；更多时按页数等分。
 * 键盘：role=tablist，左右方向键、Home / End 切页并移焦点；只有当前页在 Tab 顺序里。
 * 只管画和键盘，页面清单和状态由壳传进来（组件一览页也用它画六页的演示）。
 */
const props = defineProps<{
  pages: Array<{ id: string; title: string; icon: IconName; hint?: string; liveLabel?: string }>;
  current: string;
  statuses: Record<string, PageStatus | undefined>;
}>();
const emit = defineEmits<{ choose: [id: string] }>();
const cols = computed(() => Math.max(6, props.pages.length));
const tabs = new Map<string, HTMLElement>();

function setRef(id: string, element: unknown): void {
  if (element instanceof HTMLElement) tabs.set(id, element);
  else tabs.delete(id);
}

function onKey(event: KeyboardEvent): void {
  const index = props.pages.findIndex((page) => page.id === props.current);
  const next = rovingTarget(event.key, Math.max(0, index), props.pages.length);
  if (next === null) return;
  event.preventDefault();
  const id = props.pages[next].id;
  emit("choose", id);
  void nextTick(() => tabs.get(id)?.focus());
}

/** 读屏念的角标：“选择，3 条”“录制，录制中” */
function said(page: { title: string; liveLabel?: string }, status: PageStatus | undefined): string {
  const parts = [page.title];
  if (status?.count) parts.push(`${status.count} 条`);
  if (status?.live) parts.push(page.liveLabel ?? "进行中");
  return parts.join("，");
}
</script>

<template>
  <nav class="side-nav" role="tablist" aria-label="侧边栏的页面" :style="{ '--nav-cols': cols }" @keydown="onKey">
    <button
      v-for="page in props.pages"
      :key="page.id"
      :ref="(element) => setRef(page.id, element)"
      class="side-tab"
      :class="{ 'is-active': props.current === page.id }"
      type="button"
      role="tab"
      :aria-selected="props.current === page.id"
      :aria-label="said(page, props.statuses[page.id])"
      :tabindex="props.current === page.id ? 0 : -1"
      :title="page.hint ?? page.title"
      :data-testid="`side-tab-${page.id}`"
      @click="emit('choose', page.id)"
    >
      <span class="side-tab-icon">
        <UiIcon :name="page.icon" />
        <UiDot v-if="props.statuses[page.id]?.live" class="side-tab-dot" tone="live" />
        <UiCountDot v-else-if="props.statuses[page.id]?.count" class="side-tab-count" :count="props.statuses[page.id]!.count!" :tone="props.statuses[page.id]!.tone ?? 'muted'" />
        <UiDot v-else-if="props.statuses[page.id]?.dot" class="side-tab-dot" :tone="props.statuses[page.id]!.dot!" />
      </span>
      <span class="side-tab-label">{{ page.title }}</span>
    </button>
  </nav>
</template>

<style>
.side-nav {
  display: grid;
  grid-template-columns: repeat(var(--nav-cols, 6), minmax(0, 1fr));
  min-width: 0;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
}
.side-tab {
  position: relative;
  display: grid;
  gap: 1px;
  justify-items: center;
  min-width: 0;
  margin-bottom: -1px;
  padding: 6px 0 5px;
  color: var(--muted);
  font: inherit;
  font-size: 11.5px;
  white-space: nowrap;
  border: 0;
  border-bottom: 2px solid transparent;
  background: none;
  cursor: pointer;
}
.side-tab:hover {
  color: var(--ink);
  background: var(--hover);
}
.side-tab:focus-visible {
  outline-offset: -2px;
}
.side-tab.is-active {
  color: var(--ink);
  font-weight: 600;
  border-bottom-color: var(--ink);
}
.side-tab.is-active .ui-icon {
  color: var(--accent);
}
.side-tab-icon {
  position: relative;
  display: inline-grid;
}
.side-tab-count {
  position: absolute;
  top: -5px;
  left: 11px;
  box-shadow: 0 0 0 2px var(--panel);
}
.side-tab-count.is-muted {
  box-shadow: inset 0 0 0 1px var(--line-strong), 0 0 0 2px var(--panel);
}
.side-tab-dot {
  position: absolute;
  top: -2px;
  left: 13px;
  width: 8px;
  height: 8px;
}
.side-tab-dot:not(.is-live) {
  box-shadow: 0 0 0 2px var(--panel);
}
.side-tab-dot.is-live {
  box-shadow: 0 0 0 2px var(--panel), 0 0 0 4px var(--danger-soft);
}
.side-tab-label {
  max-width: 100%;
  padding: 0 2px;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
