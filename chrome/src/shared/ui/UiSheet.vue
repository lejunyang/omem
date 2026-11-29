<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from "vue";

/**
 * 从上方落下的一张单子，盖住它所在的容器（容器要 position: relative）：侧边栏的「这一页」用。
 * 打开时焦点进单子，Esc 或点关闭按钮收起，焦点还给打开前的地方；点单子外面也收起。
 * 标题放 title，右上角是关闭按钮；内容放默认插槽。
 */
const props = defineProps<{ open: boolean; title: string; testid?: string }>();
const emit = defineEmits<{ close: [] }>();
const sheet = ref<HTMLElement | null>(null);
let returnTo: HTMLElement | null = null;

function close(): void {
  emit("close");
}

function onDocDown(event: MouseEvent): void {
  if (sheet.value && !sheet.value.contains(event.target as Node) && !returnTo?.contains(event.target as Node)) close();
}

watch(
  () => props.open,
  async (open) => {
    if (open) {
      returnTo = document.activeElement as HTMLElement | null;
      document.addEventListener("mousedown", onDocDown, true);
      await nextTick();
      // 焦点放在第一项内容上（不是右上角的关闭按钮）；没有可点的内容就放在单子上
      (sheet.value?.querySelector<HTMLElement>(".ui-sheet-head ~ * a[href], .ui-sheet-head ~ * button:not(:disabled)") ?? sheet.value)?.focus();
    } else {
      document.removeEventListener("mousedown", onDocDown, true);
      if (returnTo?.isConnected) returnTo.focus();
      returnTo = null;
    }
  },
  { immediate: true }
);
onBeforeUnmount(() => document.removeEventListener("mousedown", onDocDown, true));

function onKey(event: KeyboardEvent): void {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  close();
}
</script>

<template>
  <Transition name="ui-sheet">
    <section v-if="props.open" ref="sheet" class="ui-sheet" role="dialog" :aria-label="props.title" tabindex="-1" :data-testid="props.testid" @keydown="onKey">
      <header class="ui-sheet-head">
        <b>{{ props.title }}</b>
        <button type="button" class="ui-sheet-close" aria-label="收起（Esc）" title="收起（Esc）" @click="close">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
      </header>
      <slot />
    </section>
  </Transition>
</template>

<style>
.ui-sheet {
  position: absolute;
  top: 0;
  right: 0;
  left: 0;
  z-index: 20;
  display: grid;
  gap: 2px;
  max-height: 100%;
  padding: 8px 6px 10px;
  overflow-y: auto;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
  box-shadow: var(--shadow-lg);
  outline: none;
}
.ui-sheet-head {
  display: flex;
  gap: 6px;
  align-items: center;
  min-width: 0;
  padding: 0 0 2px 6px;
}
.ui-sheet-head b {
  flex: 1;
  min-width: 0;
  font-weight: 650;
}
.ui-sheet-close {
  display: grid;
  flex: none;
  place-items: center;
  width: 22px;
  height: 22px;
  color: var(--ink-2);
  border: 0;
  border-radius: 6px;
  background: none;
  cursor: pointer;
}
.ui-sheet-close:hover {
  background: var(--hover);
}
.ui-sheet-close svg {
  width: 12px;
  height: 12px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
}
.ui-sheet-enter-active,
.ui-sheet-leave-active {
  transition: transform 0.16s ease, opacity 0.16s ease;
}
.ui-sheet-enter-from,
.ui-sheet-leave-to {
  opacity: 0;
  transform: translateY(-12px);
}
</style>
