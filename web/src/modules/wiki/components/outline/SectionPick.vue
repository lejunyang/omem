<script lang="ts">
import { get } from "../../../../api";

type Listed = { ref: string; space: string; name: string };
let loading: Promise<Listed[]> | undefined;
/** 一页里有很多个选择框，清单只取一次；没取到下次再取。 */
const sections = () => loading ??= get<Listed[]>("/api/wiki/sections").catch((e: unknown) => { loading = undefined; throw e; });
</script>

<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { moduleOn } from "../../../../lib/caps";
import UiSelect from "../../../../ui/UiSelect.vue";

/** 选先看 Wiki 的哪一栏：群、规则和流程共用。值是“空间/栏目 id”，空的是不指定。没有栏目可选也没选过时不显示。 */
const props = defineProps<{ modelValue?: string | null; of: string; variant?: "box" | "inline"; disabled?: boolean }>();
const emit = defineEmits<{ "update:modelValue": [ref: string] }>();
const list = ref<Listed[]>();
onMounted(async () => { if (moduleOn("wiki")) list.value = await sections().catch(() => undefined); });
const options = computed(() => [
  { value: "", label: "不指定" },
  ...(list.value ?? []).map(s => ({ value: s.ref, label: `${s.space} / ${s.name}` })),
  ...(props.modelValue && !list.value?.some(s => s.ref === props.modelValue) ? [{ value: props.modelValue, label: list.value ? "一个看不到的栏目" : props.modelValue, hint: "它可能已经删了，现在和没指定一样" }] : []),
]);
</script>

<template>
  <div v-if="moduleOn('wiki') && (list?.length || modelValue)" class="section-pick small" title="对话或运行开头列的材料，先从这一栏里挑，别处的照样有">
    <span class="muted">先看栏目</span>
    <UiSelect :model-value="modelValue ?? ''" size="sm" :width="variant === 'inline' ? undefined : '240px'" :variant="variant" :disabled="disabled" :options="options" :aria-label="`${of}先看哪个栏目`" @change="v => emit('update:modelValue', v)" />
  </div>
</template>

<style scoped>
.section-pick { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0; }
</style>
