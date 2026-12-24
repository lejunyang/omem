<script setup lang="ts">
import { computed, watch } from "vue";
import { toast } from "../../../store";
import { settingsArea } from "../../../lib/caps";
import AiPickRow from "../../agent/components/AiPickRow.vue";
import { aiPolicy, loadAiPolicy, type AiPick } from "../../agent/lib/ai-policy";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { useBackends, useSettings } from "../lib/ctx";
import SetRow from "./SetRow.vue";

/** 读的档位里一档用哪个 AI（`ingest.tiers.<档>.ai`）：不填、AI 组的 id，或指定一个。 */
const props = defineProps<{ tier: string; ai?: string | AiPick }>();
const emit = defineEmits<{ save: [ai: string | AiPick | undefined] }>();
const { profiles } = useSettings();
const { loadProbes } = useBackends(profiles);

type Mode = "default" | "group" | "one";
const MODES = [{ value: "default" as const, label: "默认" }, { value: "group" as const, label: "AI 组" }, { value: "one" as const, label: "指定一个" }];
const mode = computed<Mode>(() => (!props.ai ? "default" : typeof props.ai === "string" ? "group" : "one"));
const canSeeGroups = computed(() => settingsArea("ai", "view"));
watch(canSeeGroups, (yes) => { if (yes) void loadAiPolicy(); }, { immediate: true });
watch(() => mode.value === "one" && profiles.value.length, (n) => { if (n) void loadProbes(); }, { immediate: true });
const groupOptions = computed(() => {
  const cur = typeof props.ai === "string" ? props.ai : "";
  const list = (aiPolicy.data?.groups ?? []).map((g) => ({ value: g.id, label: g.name, hint: g.id }));
  return cur && !list.some((g) => g.value === cur) ? [{ value: cur, label: cur }, ...list] : list;
});
function setMode(m: Mode) {
  if (m === mode.value) return;
  if (m === "default") return emit("save", undefined);
  if (m === "group") {
    const first = groupOptions.value[0]?.value;
    if (!first) return toast(canSeeGroups.value ? "还没有 AI 组：先在 设置 → 后端与模型 → 规则 里建一组" : "你看不到 AI 组", "error");
    return emit("save", first);
  }
  const first = profiles.value.find((x) => x.installed)?.id;
  if (!first) return toast("还没有装好的后端", "error");
  emit("save", { profile: first });
}
const setOne = (v: AiPick) => emit("save", { profile: v.profile, ...(v.model ? { model: v.model } : {}), ...(v.effort ? { effort: v.effort } : {}) });
</script>

<template>
  <SetRow :label="`${tier}：用哪个 AI`" :hint="mode === 'default' ? '按整理这个角色的设置' : mode === 'group' ? '组里没有能用的时按默认的读' : undefined">
    <UiSelect v-if="mode === 'group'" :model-value="ai as string" size="sm" width="160px" :aria-label="`${tier}用的 AI 组`" :options="groupOptions" @change="(v) => emit('save', String(v))" />
    <UiSegmented :model-value="mode" size="sm" :aria-label="`${tier}用哪个 AI`" :options="MODES" @change="(v) => setMode(v as Mode)" />
  </SetRow>
  <SetRow v-if="ai && typeof ai === 'object'" block>
    <AiPickRow :model-value="ai" :backends="profiles" :policy="aiPolicy.data?.backends" :label="`${tier}用的 AI`" @update:model-value="setOne" />
  </SetRow>
</template>
