<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { connectionLabel } from "../shared/connections";
import UiButton from "../shared/ui/controls/UiButton.vue";
import UiIcon from "../shared/ui/icons/UiIcon.vue";
import type { OmemContext } from "./use-omem";

// 连接行上点连接名弹出来的快速切换：列出几条连接，点一下换过去；增删、登录、改名在管理页（「管理连接」）。
// Esc 或点外面收起，焦点回到连接名上（由壳负责）。
const props = defineProps<{ omem: OmemContext }>();
const emit = defineEmits<{ close: []; manage: [] }>();
const { connections, activeId } = props.omem;
const root = ref<HTMLElement>();

async function choose(id: string): Promise<void> {
  emit("close");
  if (id !== activeId.value) await props.omem.setActive(id);
}

function onKey(event: KeyboardEvent): void {
  if (event.key === "Escape") emit("close");
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  // 上下键在几条连接和「管理连接」之间移动
  const items = [...(root.value?.querySelectorAll<HTMLElement>("button") ?? [])];
  const index = items.indexOf(document.activeElement as HTMLElement);
  items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  event.preventDefault();
}

const onPointer = (event: PointerEvent) => {
  const target = event.target as Element | null;
  if (root.value && target && !root.value.contains(target) && !target.closest("[data-testid=omem-connection]")) emit("close");
};
onMounted(async () => {
  document.addEventListener("pointerdown", onPointer);
  await nextTick();
  root.value?.querySelector<HTMLElement>("[aria-checked=true], button")?.focus();
});
onBeforeUnmount(() => document.removeEventListener("pointerdown", onPointer));
</script>

<template>
  <section ref="root" class="conn-menu" role="menu" aria-label="切换 omem 连接" data-testid="connection-menu" @keydown="onKey">
    <button
      v-for="item in connections"
      :key="item.id"
      class="conn-menu-item"
      type="button"
      role="menuitemradio"
      :aria-checked="item.id === activeId"
      @click="choose(item.id)"
    >
      <span class="conn-menu-mark" aria-hidden="true"><UiIcon v-if="item.id === activeId" name="check" size="xs" /></span>
      <span class="conn-menu-text">
        <b>{{ item.name }}</b>
        <small>{{ connectionLabel(item, connections) }}{{ item.user ? ` · ${item.user.name}` : item.kind !== "peer" && !item.token ? " · 没登录" : "" }}</small>
      </span>
    </button>
    <div class="conn-menu-foot">
      <UiButton size="xs" variant="ghost" icon="gear" role="menuitem" data-testid="manage-connections" @click="emit('manage')">管理连接</UiButton>
    </div>
  </section>
</template>

<style>
.conn-menu {
  display: grid;
  gap: 2px;
  max-height: 60vh;
  padding: 6px;
  overflow-y: auto;
  border-bottom: 1px solid var(--line);
  background: var(--panel);
  box-shadow: var(--shadow);
}
.conn-menu-item {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  min-width: 0;
  padding: 6px 8px;
  color: inherit;
  font: inherit;
  text-align: left;
  border: 0;
  border-radius: 7px;
  background: none;
  cursor: pointer;
}
.conn-menu-item:hover,
.conn-menu-item:focus-visible {
  background: var(--hover);
}
.conn-menu-item:focus-visible {
  outline-offset: -2px;
}
.conn-menu-mark {
  display: grid;
  flex: none;
  place-items: center;
  width: 14px;
  height: 18px;
  color: var(--accent);
}
.conn-menu-text {
  display: grid;
  flex: 1;
  min-width: 0;
}
.conn-menu-text b {
  overflow: hidden;
  font-weight: 550;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.conn-menu-text small {
  color: var(--muted);
  font-size: 11.5px;
  overflow-wrap: anywhere;
}
.conn-menu-foot {
  display: flex;
  padding: 4px 2px 0;
  border-top: 1px solid var(--line);
}
</style>
