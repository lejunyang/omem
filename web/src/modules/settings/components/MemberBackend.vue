<script setup lang="ts">
import { computed, ref, watch } from "vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { state, toast } from "../../../store";
import { ApiError } from "../../../api";
import { saveSourceDefault } from "../../agent/lib/member-sources";
import Skeleton from "../../../ui/Skeleton.vue";
import type { Profile } from "../lib/ctx";
import { modelsFor, runtimeNames, sourceOptions, type Catalogue, type SourceBinding } from "../../agent/lib/member-source-options";

// Personal credentials and model choices stay out of the shared backend editor and probes.
const props = defineProps<{ binding: SourceBinding; profile?: Profile; catalogue?: Catalogue | null }>();
defineEmits<{ refresh: [] }>();
const models = computed(() => modelsFor(props.binding, props.catalogue ?? undefined));
const saved = computed(() => props.binding.source.runtimes[props.binding.runtime].defaults);
const model = ref("");
const effort = ref("");
const busy = ref(false);
watch([() => state.me?.id, () => props.binding.source.id, () => props.binding.runtime, saved], () => {
  model.value = saved.value?.model ?? "";
  effort.value = saved.value?.effort ?? "";
}, { immediate: true });
const selected = computed(() => models.value.find(m => m.id === model.value));
const choices = computed(() => sourceOptions(models.value, model.value, "不设默认模型"));
const levels = computed(() => selected.value?.efforts ?? []);
const effortChoices = computed(() => {
  const fallback = selected.value?.defaultEffort;
  const label = !model.value ? "先选模型" : !levels.value.length ? "该模型不支持"
    : fallback && levels.value.includes(fallback) ? `跟随模型（${fallback}）` : "跟随模型";
  return [{ value: "", label }, ...levels.value.map(value => ({ value, label: value }))];
});
const changed = computed(() => model.value !== (saved.value?.model ?? "") || effort.value !== (saved.value?.effort ?? ""));
const unavailable = computed(() => !!model.value && !selected.value);
const invalidEffort = computed(() => !!effort.value && !levels.value.includes(effort.value));
async function save() {
  if (!changed.value || busy.value || unavailable.value || invalidEffort.value) return;
  const user = state.me?.id;
  busy.value = true;
  try {
    await saveSourceDefault(props.binding.source.id, props.binding.runtime,
      model.value ? { model: model.value, effort: effort.value || undefined } : null);
    if (state.me?.id === user) toast("已保存你的后端默认值", "ok");
  } catch (e) {
    if (state.me?.id === user) toast(e instanceof ApiError ? e.message : "未能保存默认值，请重试", "error");
  } finally { busy.value = false; }
}
const groups = computed(() => {
  const byPlan = new Map<string, string[]>();
  for (const m of models.value) {
    if (!byPlan.has(m.group)) byPlan.set(m.group, []);
    byPlan.get(m.group)!.push(m.name);
  }
  return [...byPlan];
});
</script>

<template>
  <div class="member-backend stack tight">
    <div class="row wrap">
      <strong>{{ profile?.name || binding.source.name + " · " + runtimeNames[binding.runtime] }}</strong>
      <span v-if="profile?.pluginBackend" class="small muted">来自插件 {{ profile.pluginBackend.name }}</span>
    </div>
    <p v-if="!profile?.installed" class="small warn-text">{{ profile?.pluginBackend?.reason || "运行环境不可用，请检查这个插件和对应的 Agent 是否已安装。" }}</p>
    <Skeleton v-else-if="catalogue === undefined" variant="lines" :rows="1" />
    <template v-else>
      <div class="row wrap small" role="status">
        <span v-if="!catalogue" class="warn-text">暂时无法读取模型列表</span>
        <span v-else-if="!catalogue.authenticated" class="warn-text">请先登录或重新授权</span>
        <span v-else>已登录 · {{ models.length ? models.length + " 个可用模型" : "当前账号暂无可用模型" }}</span>
        <RouterLink :to="{ path: '/account', query: { credential: binding.source.credentialKind } }">管理凭据</RouterLink>
        <button type="button" class="btn ghost sm" @click="$emit('refresh')">{{ catalogue ? "刷新模型" : "重试" }}</button>
      </div>
      <p v-if="profile.networkReason" class="small warn-text">{{ profile.networkReason }}</p>
      <template v-if="catalogue?.authenticated && (models.length || saved)">
        <div class="defaults">
          <label class="stack tight small">默认模型
            <UiSelect :model-value="model" aria-label="默认模型" :options="choices" :disabled="busy" size="sm" @change="v => { model = v; effort = ''; }" />
          </label>
          <label class="stack tight small">思考强度
            <UiSelect v-model="effort" aria-label="思考强度" :options="effortChoices" :disabled="busy || !levels.length" size="sm" />
          </label>
          <button type="button" class="btn sm" :class="{primary: changed}" :disabled="busy || !changed || unavailable || invalidEffort" @click="save">{{ busy ? "正在保存…" : "保存默认值" }}</button>
        </div>
        <p v-if="unavailable" class="small warn-text">已选模型不可用，请重新选择或清除默认值。</p>
        <p v-else-if="invalidEffort" class="small warn-text">该模型已不支持这个强度。<button type="button" class="btn ghost sm" :disabled="busy" @click="effort = ''">恢复模型默认强度</button></p>
        <p v-else class="small muted">仅对你的账号生效。指定其他模型时，按那次的选择运行。</p>
      </template>
      <details v-if="models.length" class="small">
        <summary>按方案查看模型</summary>
        <p v-for="[plan, names] in groups" :key="plan"><strong>{{ plan }}</strong>　{{ names.join("、") }}</p>
      </details>
    </template>
  </div>
</template>

<style scoped>
.member-backend { border-top: 1px solid var(--line); padding: 12px 16px; overflow-wrap: anywhere; }
.member-backend p { margin: 0; }
summary { cursor: pointer; color: var(--muted); }
details p { padding-top: 6px; line-height: 1.6; }
.defaults { display: grid; grid-template-columns: minmax(0, 2fr) minmax(140px, 1fr) auto; align-items: end; gap: 10px; }
.defaults label, .defaults :deep(.ui-select) { min-width: 0; width: 100%; }
@media (max-width: 760px) {
  .defaults { grid-template-columns: minmax(0, 1fr) auto; }
  .defaults label:first-child { grid-column: 1 / -1; }
}
</style>
