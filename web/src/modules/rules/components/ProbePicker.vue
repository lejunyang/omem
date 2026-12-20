<script setup lang="ts">
import { computed } from "vue";
import UiSelect from "../../../ui/UiSelect.vue";
import type { FirstLookOptions } from "../lib/first-look";

/**
 * 帮你回复先跑哪些预查（最多 8 个）：规则和关注的 `FirstLookFields`、设置里有人找你的“先帮你回复”共用。
 * 预查库里已经没有的名字照样列出来，保存时服务端会说为什么不行。
 */
const props = defineProps<{ modelValue: string[]; options: FirstLookOptions | null; disabled?: boolean; width?: string }>();
const emit = defineEmits<{ change: [v: string[]] }>();
const probeOptions = computed(() => {
  const list = (props.options?.probes ?? []).map((p) => ({ value: p.name, label: p.name, hint: p.description + (p.direct ? " · 结果直接发" : "") }));
  for (const n of props.modelValue) if (!list.some((o) => o.value === n)) list.push({ value: n, label: n, hint: "预查库里没有了：保存会被拒绝" });
  return list;
});
</script>

<template>
  <UiSelect
    :model-value="modelValue" multiple size="sm" :width="width ?? '280px'" :disabled="disabled" :options="probeOptions" :search-at="8"
    placeholder="不跑预查" aria-label="先跑哪些预查" @update:model-value="(v) => emit('change', (v as string[]).slice(0, 8))"
  />
</template>
