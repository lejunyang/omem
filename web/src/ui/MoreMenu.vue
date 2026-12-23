<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from "vue";
import Icon from "./Icon.vue";

/**
 * “更多”: the less used actions of a header, behind one small button (the Wiki page's menu, made a
 * component). Items are `button role="menuitem"` in the default slot; `pick` closes the menu, then runs.
 * Esc and a click outside close it; focus goes back to the button.
 */
const props = withDefaults(defineProps<{ label?: string; /** Another button than “…”: 删除 with several ways. */ icon?: string }>(), { label: "更多操作", icon: "more" });
const open = ref(false);
const box = ref<HTMLElement>();
const trigger = ref<HTMLButtonElement>();
function outside(e: Event) {
  if (open.value && !box.value?.contains(e.target as Node)) open.value = false;
}
document.addEventListener("mousedown", outside);
onBeforeUnmount(() => document.removeEventListener("mousedown", outside));
async function toggle() {
  open.value = !open.value;
  if (open.value) {
    await nextTick();
    box.value?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }
}
function close() {
  open.value = false;
  trigger.value?.focus();
}
function pick(fn: () => unknown) {
  open.value = false;
  void fn();
}
</script>

<template>
  <div ref="box" class="more-wrap">
    <button ref="trigger" type="button" class="btn ghost sm icon" :title="props.label" :aria-label="props.label" aria-haspopup="menu" :aria-expanded="open" @click="toggle"><Icon :name="props.icon" :size="15" /></button>
    <div v-if="open" class="more-menu" role="menu" @keydown.esc.prevent="close">
      <slot :pick="pick" />
    </div>
  </div>
</template>

<style scoped>
.more-wrap { position: relative; }
.more-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 20;
  width: max-content;
  max-width: min(300px, calc(100vw - 32px));
  display: grid;
  padding: 4px;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 8px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
}
.more-menu :slotted(button) {
  display: grid;
  gap: 1px;
  text-align: left;
  border: 0;
  background: none;
  padding: 6px 10px;
  border-radius: 6px;
  color: inherit;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  overflow-wrap: anywhere;
}
.more-menu :slotted(button:hover),
.more-menu :slotted(button:focus-visible) { background: var(--hover); }
.more-menu :slotted(.danger) { color: var(--danger); }
</style>
