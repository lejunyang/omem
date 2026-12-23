<script setup lang="ts">
import { computed, ref } from "vue";
import Icon from "../../../../ui/Icon.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import { goalOf, goalOptions, nameOf, whenOf, type Choices, type Milestone, type Need, type PlanRow } from "../../lib/plan";
import DayPick from "./DayPick.vue";

/** 加或者改一个里程碑：名字、日期，和“哪几件要到哪”，可以有几条。页面写不出来的条件照原样留着。 */
const props = defineProps<{ milestone: Milestone | null; rows: PlanRow[]; choices: Choices; busy: boolean }>();
const emit = defineEmits<{ save: [input: object]; cancel: [] }>();
const TIER = "tier:";
type Line = { items: string[]; tier: string | null; goal: string | null; when: Need["when"]; text: string };
const lineOf = (n: Milestone["needs"][number]): Line => ({ items: "items" in n.who ? n.who.items : [], tier: "tier" in n.who ? n.who.tier : null, goal: goalOf(props.choices.columns, n.when), when: n.when, text: n.text });
const empty = (): Line => ({ items: [], tier: null, goal: "", when: null, text: "" });
const name = ref(props.milestone?.name ?? ""), due = ref(props.milestone?.due ?? null), lines = ref<Line[]>(props.milestone?.needs.map(lineOf) ?? [empty()]);
const goals = computed(() => goalOptions(props.choices.columns)), items = computed(() => props.rows.map(r => ({ value: r.id, label: nameOf(r) })));
const kinds = computed(() => [{ value: "", label: "挑几件" }, ...props.choices.tiers.map(t => ({ value: TIER + t.id, label: `级别是“${t.label}”的` }))]);
const problem = computed(() => (!name.value.trim() ? "先起个名字" : lines.value.some(l => !l.tier && !l.items.length) ? "选上要哪几件" : ""));
const input = () => ({ name: name.value.trim(), due: due.value, needs: lines.value.map(l => ({ who: l.tier ? { tier: l.tier } : { items: l.items }, when: l.goal === null ? l.when : whenOf(props.choices.columns, l.goal) })) });
</script>

<template>
  <form class="edit" @submit.prevent="!problem && emit('save', input())">
    <div class="top">
      <label class="field"><span>名字</span><input v-model="name" class="input sm" maxlength="60" placeholder="例如：提测" /></label>
      <div class="field"><span>日期</span><DayPick v-model="due" label="里程碑的日期" /></div>
    </div>
    <div v-for="(l, i) in lines" :key="i" class="need">
      <UiSelect :model-value="l.tier ? TIER + l.tier : ''" size="sm" :options="kinds" aria-label="按什么挑" @change="v => { l.tier = v ? v.slice(TIER.length) : null; }" />
      <UiSelect v-if="!l.tier" v-model="l.items" multiple size="sm" :options="items" placeholder="选哪几件" aria-label="哪几件" />
      <UiSelect v-if="l.goal !== null" v-model="l.goal" size="sm" :options="goals" aria-label="到哪算到了" />
      <span v-else class="small muted">{{ l.text }}</span>
      <button v-if="lines.length > 1" type="button" class="btn ghost sm icon" aria-label="去掉这一条" title="去掉这一条" @click="lines.splice(i, 1)"><Icon name="x" :size="13" /></button>
    </div>
    <div class="row wrap">
      <button type="button" class="btn ghost sm" @click="lines.push(empty())"><Icon name="plus" :size="13" />再加一条要求</button>
      <span class="small muted">{{ lines.length > 1 ? "几条都满足才算达成" : "做完的都算到了" }}</span>
      <span class="spacer" />
      <span v-if="problem" class="small muted">{{ problem }}</span>
      <button type="button" class="btn sm" :disabled="busy" @click="emit('cancel')">取消</button>
      <button class="btn sm primary" :disabled="busy || !!problem">保存</button>
    </div>
  </form>
</template>

<style scoped>
.edit { display: grid; gap: 10px; padding: 12px; border: 1px solid var(--line); border-radius: 8px; min-width: 0; }
.top { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); gap: 12px; }
.need { display: grid; grid-template-columns: minmax(0, 0.8fr) minmax(0, 1.6fr) minmax(0, 1fr) auto; gap: 8px; align-items: center; }
@media (max-width: 760px) { .top, .need { grid-template-columns: minmax(0, 1fr); } .need .btn { justify-self: start; } }
</style>
