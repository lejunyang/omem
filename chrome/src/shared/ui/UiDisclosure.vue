<script setup lang="ts">
import { ref, watch } from "vue";
import UiIcon from "./icons/UiIcon.vue";

/**
 * 可折叠的明细（不用原生 details：样式和键盘行为要和别的组件一致）：一个带箭头的按钮，点开在下面展开内容。
 * - 按钮是真的 <button>，aria-expanded / aria-controls 告诉读屏展开了什么；Enter、空格都能开合，焦点一直在按钮上。
 * - v-model:open 可选：不绑时自己记开合。
 * 用在连接表单上“会发给 omem 什么”的明细（options/ConnectionDisclosure.vue）。
 */
const props = withDefaults(defineProps<{ summary: string; open?: boolean }>(), { open: false });
const emit = defineEmits<{ "update:open": [open: boolean] }>();
const expanded = ref(props.open);
watch(
  () => props.open,
  (value) => (expanded.value = value)
);
/** 同一页上可能有好几个：每个实例一个 id，aria-controls 指得准 */
const id = `ui-disclosure-${Math.random().toString(36).slice(2, 9)}`;

function toggle(): void {
  expanded.value = !expanded.value;
  emit("update:open", expanded.value);
}
</script>

<template>
  <div class="ui-disclosure" :class="{ 'is-open': expanded }">
    <button class="ui-disclosure-btn" type="button" :aria-expanded="expanded" :aria-controls="id" @click="toggle">
      <UiIcon name="chevr" size="xs" class="ui-disclosure-chev" />
      <span>{{ props.summary }}</span>
    </button>
    <div v-show="expanded" :id="id" class="ui-disclosure-body"><slot /></div>
  </div>
</template>

<style>
.ui-disclosure {
  min-width: 0;
}
.ui-disclosure-btn {
  display: inline-flex;
  gap: 4px;
  align-items: center;
  max-width: 100%;
  padding: 2px 4px 2px 0;
  color: var(--accent);
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  border: 0;
  border-radius: 5px;
  background: none;
  cursor: pointer;
}
.ui-disclosure-btn:hover {
  text-decoration: underline;
}
.ui-disclosure-chev {
  flex: none;
  transition: transform 0.12s;
}
.ui-disclosure.is-open .ui-disclosure-chev {
  transform: rotate(90deg);
}
.ui-disclosure-body {
  min-width: 0;
  margin-top: 6px;
}
@media (prefers-reduced-motion: reduce) {
  .ui-disclosure-chev {
    transition: none;
  }
}
</style>
