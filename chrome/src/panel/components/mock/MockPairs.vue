<script setup lang="ts">
import { ref, watch } from "vue";
import UiButton from "../../../shared/ui/controls/UiButton.vue";
import UiInput from "../../../shared/ui/controls/UiInput.vue";

// 键值对一行一条（响应头、查询参数、流程记住的值……）：改完一行就整份交回去；空键的行不交。
// 行在本地留一份，免得改到一半（键还空着）的行被父组件的数据冲掉。

const props = defineProps<{ modelValue: Record<string, string> | undefined; keyLabel: string; valueLabel: string; keyPlaceholder?: string; valuePlaceholder?: string; addText?: string; testid?: string }>();
const emit = defineEmits<{ change: [value: Record<string, string> | undefined] }>();

const rows = ref<Array<{ key: string; value: string }>>([]);
watch(
  () => props.modelValue,
  (value) => {
    const next = Object.entries(value ?? {}).map(([key, item]) => ({ key, value: item }));
    const pending = rows.value.filter((row) => !row.key.trim());
    rows.value = [...next, ...pending];
  },
  { immediate: true, deep: true }
);

function commit(): void {
  const entries = rows.value.filter((row) => row.key.trim()).map((row) => [row.key.trim(), row.value] as const);
  emit("change", entries.length ? Object.fromEntries(entries) : undefined);
}
function remove(index: number): void {
  rows.value.splice(index, 1);
  commit();
}
</script>

<template>
  <div class="mke-pairs" :data-testid="testid">
    <div v-for="(row, index) in rows" :key="index" class="mke-pair">
      <UiInput v-model="row.key" size="sm" mono :placeholder="keyPlaceholder" :aria-label="keyLabel" @change="commit" @enter="commit" @blur="commit" />
      <UiInput v-model="row.value" size="sm" mono :placeholder="valuePlaceholder" :aria-label="valueLabel" @change="commit" @enter="commit" @blur="commit" />
      <UiButton size="xs" variant="ghost" icon="x" :label="`删掉 ${row.key || '这一行'}`" @click="remove(index)" />
    </div>
    <UiButton size="xs" variant="ghost" icon="plus" @click="rows.push({ key: '', value: '' })">{{ addText ?? "一行" }}</UiButton>
  </div>
</template>
