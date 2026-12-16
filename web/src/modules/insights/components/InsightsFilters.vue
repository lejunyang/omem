<script setup lang="ts">
import { computed } from "vue";
import UiSelect from "../../../ui/UiSelect.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import { state } from "../../../store";
import type { FilterChoice, ReportOptions } from "../../../../../src/loops/insights/types";

/**
 * The filters every section of omem's own report follows (the period sits in the row above): where,
 * on what (后端 first, then a model it ran — the model list follows the backend), who brought it
 * about, what kind of task, who, by which bot, in which conversation. Models and backends are named by
 * the server (`modelDisplayName`, the backends' own names); the URL keeps their keys.
 */
const props = defineProps<{ options: ReportOptions; scenes: readonly string[]; values: Record<string, string>; active: number }>();
const emit = defineEmits<{ set: [changes: Record<string, string | boolean>]; clear: [] }>();

const spaceName = (id: string) => state.spaces.find(s => s.id === id)?.name ?? id;
type Field = { key: string; label: string; choices: FilterChoice[] };
const plain = (values: readonly string[], name: (v: string) => string = v => v): FilterChoice[] => values.map(value => ({ value, label: name(value) }));
const fields = computed<Field[]>(() => {
  const o = props.options, backend = props.values.backend;
  const models = (o.modelChoices ?? []).filter(m => !backend || m.backends.includes(backend)).map(m => ({ value: m.value, label: m.label, hint: backend ? undefined : m.hint }));
  return [
    { key: "space", label: "空间", choices: plain(o.spaces, spaceName) },
    { key: "backend", label: "后端", choices: o.backends ?? [] },
    { key: "model", label: "模型", choices: models },
    { key: "origin", label: "谁发起的", choices: o.origins ?? [] },
    { key: "scene", label: "场景", choices: plain(props.scenes) },
    { key: "profile", label: "Agent", choices: plain(o.profiles) },
    // One person to choose from is no choice: a member sees only their own runs.
    ...(o.people.length > 1 ? [{ key: "by", label: "谁触发的", choices: plain(o.people, v => v === "user:owner" ? "你" : o.peopleNames?.[v] ?? v) }] : []),
    { key: "bot", label: "机器人", choices: plain(o.bots) },
    { key: "chat", label: "在哪个会话", choices: plain(o.chats) },
  ];
});
/** The choices with 全部 first; a value in the URL that is not among them (older link) stays readable. */
function choicesOf(f: Field) {
  const current = props.values[f.key];
  const list = current && !f.choices.some(c => c.value === current) ? [...f.choices, { value: current, label: f.key === "model" || f.key === "backend" ? "（这一段没有用到）" : current }] : f.choices;
  return [{ value: "", label: "全部" }, ...list];
}
function pick(key: string, value: string) {
  // A model the new backend never ran is no longer a choice.
  const stale = key === "backend" && value && props.values.model && !(props.options.modelChoices ?? []).some(m => m.value === props.values.model && m.backends.includes(value));
  emit("set", stale ? { backend: value, model: "" } : { [key]: value });
}
</script>

<template>
  <div class="filters">
    <label v-for="f in fields" :key="f.key" class="field">
      <span>{{ f.label }}</span>
      <UiSelect :model-value="values[f.key] ?? ''" :options="choicesOf(f)" :aria-label="f.label" @update:model-value="pick(f.key, $event)" />
    </label>
    <div class="filters-foot">
      <UiCheckbox :model-value="values.housekeeping === 'true'" switch @change="emit('set', { housekeeping: $event })">把系统自己的整理也算进来</UiCheckbox>
      <button v-if="active" type="button" class="btn ghost sm" @click="emit('clear')">清除筛选</button>
    </div>
  </div>
</template>

<style scoped>
.filters { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 12px; padding: 16px 0; margin-bottom: 16px; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); }
.filters-foot { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
</style>
