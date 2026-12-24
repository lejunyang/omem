<script setup lang="ts">
/** Who takes the number: an agent following the query, or one of the owner's saved scripts with its arguments, its hour and what a jump does. */
import { computed, onMounted, ref } from "vue";
import { get } from "../../../api";
import UiSelect from "../../../ui/UiSelect.vue";
import type { TakeForm } from "../lib/metrics";

const props = defineProps<{ daily: boolean; query: boolean }>();
const form = defineModel<TakeForm>({ required: true });
const library = ref<{ name: string; description: string }[]>([]);
onMounted(async () => { library.value = await get<typeof library.value>("/api/metrics/scripts").catch(() => []); });
const names = computed(() => [...new Set([...library.value.map((x) => x.name), ...(form.value.name ? [form.value.name] : [])])]);
const options = computed(() => [...(props.query || !form.value.name ? [{ value: "", label: "AI 按查法取" }] : []), ...names.value.map((n) => ({ value: n, label: `脚本「${n}」`, hint: library.value.find((x) => x.name === n)?.description }))]);
const JUMPS = [{ value: "look", label: "先让 AI 看一眼，该说的再说" }, { value: "tell", label: "直接告诉我" }];
</script>

<template>
  <template v-if="names.length">
    <div class="field"><span>谁来取</span><UiSelect v-model="form.name" :options="options" aria-label="谁来取" /></div>
    <template v-if="form.name">
      <label class="field"><span>脚本的参数</span><input v-model="form.args" class="input" placeholder="名字=值，几个用逗号隔开" /></label>
      <label v-if="props.daily" class="field"><span>几点以后取</span><input v-model="form.after" class="input" placeholder="09:00" pattern="([01]\d|2[0-3]):[0-5]\d" inputmode="numeric" maxlength="5" /></label>
      <div class="field"><span>数变化大时</span><UiSelect v-model="form.onChange" :options="JUMPS" aria-label="数变化大时" /></div>
    </template>
  </template>
</template>
