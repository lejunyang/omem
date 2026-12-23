<script setup lang="ts">
import { computed } from "vue";
import UiSelect from "../../../ui/UiSelect.vue";
import TierConditions from "./TierConditions.vue";
import { ASKS, CONFIRM, FOLLOW, SPLIT, type Draft, type FactNames, type Levels } from "../lib/tiers";

/** 改一级：名字、什么样的算、怎么跟、什么情况直接算。编号不给人看也不让改，事项上记着它。 */
const props = defineProps<{ levels: Levels; flows: { value: string; label: string }[]; names: FactNames }>();
const draft = defineModel<Draft>({ required: true });
const set = (patch: Partial<Draft>) => { draft.value = { ...draft.value, ...patch }; };
/** 选着的那份流程、那种单子现在没有了，选择框里还写着它。 */
const flowOptions = computed(() => (props.flows.some(f => f.value === draft.value.flow) ? props.flows : [...props.flows, { value: draft.value.flow, label: props.names.flow(draft.value.flow) }]));
const kindOptions = computed(() => {
  const { kinds } = props.levels, twice = (label: string) => kinds.filter(k => k.label === label).length > 1;
  return [...kinds.map(k => ({ value: k.kind, label: k.label, hint: [twice(k.label) ? `插件 ${k.kind.split(":")[0]}` : "", k.create ? "" : "插件还不能替人建"].filter(Boolean).join("，") || undefined })),
    ...draft.value.create.filter(c => !kinds.some(k => k.kind === c)).map(c => ({ value: c, label: props.names.kind(c) }))];
});
</script>

<template>
  <div class="edit">
    <div class="fields">
      <label class="field"><span>名字</span><input class="input sm" maxlength="40" :value="draft.label" @input="e => set({ label: (e.target as HTMLInputElement).value })" /></label>
      <div class="field"><span>{{ ASKS.flow }}</span><UiSelect :model-value="draft.flow" size="sm" :aria-label="ASKS.flow" :options="flowOptions" @change="flow => set({ flow })" /></div>
      <div class="field"><span>{{ ASKS.split }}</span><UiSelect :model-value="draft.split" size="sm" :aria-label="ASKS.split" :options="SPLIT" @change="split => set({ split })" /></div>
      <div class="field"><span>{{ ASKS.create }}</span>
        <UiSelect v-if="kindOptions.length" :model-value="draft.create" multiple size="sm" placeholder="不建" :aria-label="ASKS.create" :options="kindOptions" @change="create => set({ create })" />
        <span v-else class="hint">启用的插件里还没有能建的单子。</span>
      </div>
      <div class="field"><span>{{ ASKS.confirm }}</span><UiSelect :model-value="draft.confirm" size="sm" :aria-label="ASKS.confirm" :options="CONFIRM" @change="confirm => set({ confirm })" /></div>
      <div class="field"><span>{{ ASKS.follow }}</span><UiSelect :model-value="draft.follow" size="sm" :aria-label="ASKS.follow" :options="FOLLOW" @change="follow => set({ follow })" /></div>
    </div>
    <label class="field"><span>什么样的需求算这一级</span>
      <textarea class="textarea says" maxlength="500" rows="2" :value="draft.hint" placeholder="例如：一个人、一处，不用设计和评审，一两天做完" @input="e => set({ hint: (e.target as HTMLTextAreaElement).value })" />
      <span class="hint">决策模型照这句话选级别，写得越具体越准。</span>
    </label>
    <div class="field"><span>什么情况直接算这一级</span>
      <TierConditions v-model="draft" :fields="levels.fields" />
      <span class="hint">对上了就不再问决策模型。几级都对得上时，算排在前面的那一级。</span>
    </div>
  </div>
</template>

<style scoped>
.edit { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; padding: 4px 0 6px; }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 230px), 1fr)); gap: 12px 20px; align-items: start; }
.says { min-height: 58px; font-size: 13px; }
</style>
