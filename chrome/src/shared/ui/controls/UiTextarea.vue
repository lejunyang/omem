<script setup lang="ts">
import { ref } from "vue";
import { isComposingKey } from "../keys";
import "../controls.css";

/**
 * 多行输入（omem 网页 .textarea）。submit 事件：Ctrl/⌘+Enter，或设了 enterSubmits 时单按 Enter
 * （Shift+Enter 换行），都跳过输入法组字。别的属性落在 textarea 上。样式和 UiInput 同一份（.ui-textarea）。
 */
const props = withDefaults(defineProps<{ modelValue: string; rows?: number; mono?: boolean; enterSubmits?: boolean }>(), { rows: 3 });
const emit = defineEmits<{ "update:modelValue": [value: string]; submit: [event: KeyboardEvent] }>();
const area = ref<HTMLTextAreaElement>();

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== "Enter" || isComposingKey(event)) return;
  if (event.ctrlKey || event.metaKey || (props.enterSubmits && !event.shiftKey)) {
    event.preventDefault();
    emit("submit", event);
  }
}
defineExpose({ focus: () => area.value?.focus() });
</script>

<template>
  <textarea
    ref="area"
    class="ui-textarea"
    :class="{ 'is-mono': props.mono }"
    :rows="props.rows"
    :value="props.modelValue"
    @input="emit('update:modelValue', ($event.target as HTMLTextAreaElement).value)"
    @keydown="onKeydown"
  />
</template>
