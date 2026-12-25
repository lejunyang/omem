<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get } from "../../../api";
import UiSelect from "../../../ui/UiSelect.vue";
import type { Judge } from "../../members/lib/my-material";
import type { Materials } from "../../plugins/lib/materials";
import { useSettings } from "../lib/ctx";
import SetCard from "./SetCard.vue";
import SetRow from "./SetRow.vue";

/** 设置 → 采集 → 处理：成员写的一句话规则能用哪个模型判断（`materials.judge`，docs/v2/context/capture-privacy.md 3.3）。 */
const { config, saveConfig } = useSettings();
type Choice = Judge & { provider?: string; model?: string };
const choices = ref<Choice[]>([]), failed = ref("");
onMounted(async () => {
  try { choices.value = (await get<{ judges: Choice[] }>("/api/materials/judges")).judges; } catch (e) { failed.value = (e as Error).message; }
});
const setting = computed(() => (config.value.materials as Materials).judge);
const now = computed(() => (setting.value.use === "one" ? choices.value.find((c) => c.provider === setting.value.provider && c.model === setting.value.model)?.key ?? "" : setting.value.use));
const chosen = computed(() => choices.value.find((c) => c.key === now.value));
const WHO: Record<string, string> = { follow: "每个人能自己换成清单里的别的", local: "每个人都只能用它" };
const options = computed(() => choices.value.map((c) => ({ value: c.key, label: c.label, hint: `${c.goes.join("、") || "还没设决策模型"}${c.ready ? "" : "（现在用不了）"}` })));
const save = (key: string) => {
  const c = choices.value.find((x) => x.key === key)!;
  void saveConfig({ materials: { judge: key === "follow" || key === "local" ? { use: key, provider: "", model: "" } : { use: "one", provider: c.provider, model: c.model } } }, "已保存，从新内容开始用它判断");
};
</script>

<template>
  <SetCard id="set-capture-judge" title="一句话规则用哪个模型" :keys="['materials']">
    <template #help>每个人能在自己的采集规则里写一句话，比如“聊到招聘和薪资的不采集”，由决策模型看内容判断。没写的人不会用到它。这里定整个 omem 用哪个，每个人在你给的范围里选自己的。</template>
    <SetRow label="用哪个模型判断" :hint="failed ? `没读到能选的模型：${failed}` : chosen ? `内容会发到：${chosen.goes.join('、') || '还没设决策模型'}。${WHO[chosen.key] ?? '每个人能用它，或者只用本机模型'}。` : undefined">
      <UiSelect :model-value="now" size="sm" width="240px" aria-label="一句话规则用哪个模型判断" :disabled="!choices.length" :options="options" @change="(v) => save(v)" />
    </SetRow>
  </SetCard>
</template>
