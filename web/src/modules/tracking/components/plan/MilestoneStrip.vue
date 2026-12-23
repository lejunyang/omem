<script setup lang="ts">
import { computed, ref } from "vue";
import Icon from "../../../../ui/Icon.vue";
import { day } from "../../lib/overview";
import { nameOf, planText, type Choices, type LinePlan, type Milestone } from "../../lib/plan";
import MilestoneForm from "./MilestoneForm.vue";

/**
 * 里程碑进度：按日期排成一条，每个写日期、到了几件、按现在的计划哪天。点开看条件和还差哪几件；线的主人和代理负责人在这里改。
 * 窄屏竖着排。
 */
const props = defineProps<{ plan: LinePlan; busy: boolean }>();
const emit = defineEmits<{ save: [input: object, id: string | null, done: () => void]; drop: [m: Milestone] }>();
const open = ref<string | null>(null), editing = ref<string | null>(null);
const NEW = "";
const shown = computed(() => props.plan.milestones.find(m => m.id === open.value) ?? null);
const target = computed(() => props.plan.milestones.find(m => m.id === editing.value) ?? null);
function add() { open.value = null; editing.value = NEW; }
defineExpose({ add });
const save = (input: object) => emit("save", input, editing.value || null, () => { editing.value = null; });
</script>

<template>
  <div class="stones">
    <ol v-if="plan.milestones.length" class="strip" aria-label="里程碑">
      <li v-for="m in plan.milestones" :key="m.id" :class="{ done: m.reachedAt, late: planText(m).late }">
        <span class="mark" aria-hidden="true"><i /></span>
        <button type="button" class="stone" :aria-expanded="open === m.id" @click="open = open === m.id ? null : m.id; editing = null">
          <strong>{{ m.name }}</strong>
          <span class="muted">{{ m.due ? day(m.due) : "没写日期" }} · {{ m.met }} / {{ m.total }} 件</span>
          <span class="says">{{ planText(m).text }}</span>
        </button>
      </li>
    </ol>
    <div v-if="shown && editing === null" class="detail">
      <p v-for="n in shown.needs" :key="n.text">{{ n.text }}<span class="muted">（{{ n.met }} / {{ n.total }}）</span>
        <template v-if="n.left.length">，还差<template v-for="(l, i) in n.left" :key="l.id">{{ i ? "、" : "" }}<router-link v-if="l.canOpen" :to="`/work/${l.id}`">{{ nameOf(l) }}</router-link><template v-else>{{ nameOf(l) }}</template></template></template>
      </p>
      <p v-if="shown.plan?.undated.length" class="muted">没有日期的：{{ shown.plan.undated.map(nameOf).join("、") }}</p>
      <div v-if="plan.can.edit" class="row">
        <button type="button" class="btn ghost sm" :disabled="busy" @click="editing = shown!.id"><Icon name="edit" :size="13" />改</button>
        <button type="button" class="btn ghost sm" :disabled="busy" @click="emit('drop', shown!)"><Icon name="trash" :size="13" />去掉</button>
      </div>
    </div>
    <MilestoneForm v-if="editing !== null" :key="editing" :milestone="target" :rows="plan.rows" :choices="plan.choices as Choices" :busy="busy" @save="save" @cancel="editing = null" />
  </div>
</template>

<style scoped>
.stones { display: grid; gap: 12px; min-width: 0; }
.stones:empty { display: none; }
.strip { display: flex; list-style: none; margin: 0; padding: 0; min-width: 0; }
.strip li { position: relative; flex: 1 1 0; min-width: 0; display: grid; gap: 8px; align-content: start; }
/* 一条细线把几个点连起来，达成的那一段是实的。 */
.mark { position: relative; display: block; height: 14px; }
.mark::before { content: ""; position: absolute; top: 6px; left: 0; right: 0; height: 2px; background: var(--line-strong); }
.mark i { position: absolute; top: 0; left: 0; box-sizing: border-box; width: 14px; height: 14px; border: 2px solid var(--muted); border-radius: 50%; background: var(--bg); }
.done .mark::before { background: var(--ok); }
.done .mark i { border-color: var(--ok); background: var(--ok); }
.late .mark i { border-color: var(--warn); }
.strip li:last-child .mark::before { right: auto; width: 14px; }
.stone { all: unset; display: grid; gap: 2px; min-width: 0; padding-right: 14px; font-size: 12.5px; line-height: 1.5; cursor: pointer; overflow-wrap: anywhere; }
.stone strong { font-size: 14px; font-weight: 600; color: var(--ink); }
.stone:hover strong { text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 3px; }
.stone:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 4px; }
.says { color: var(--ink-2); }
.late .says { color: var(--warn); }
.detail { display: grid; gap: 6px; padding: 10px 12px; border-radius: 8px; background: var(--sunken); font-size: 13px; overflow-wrap: anywhere; }
.detail p { margin: 0; }
@media (max-width: 760px) {
  .strip { flex-direction: column; }
  .strip li { grid-template-columns: 14px minmax(0, 1fr); gap: 10px; padding-bottom: 14px; }
  .mark { height: auto; }
  .mark::before { top: 4px; bottom: -14px; left: 6px; right: auto; width: 2px; height: auto; }
  .mark i { top: 4px; }
  .strip li:last-child { padding-bottom: 0; }
  .strip li:last-child .mark::before { display: none; }
  .stone { padding-right: 0; }
}
</style>
