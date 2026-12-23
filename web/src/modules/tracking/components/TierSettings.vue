<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { get, type ApiError } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import Icon from "../../../ui/Icon.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import type { FlowFile } from "../../flows/lib/flow";
import SetCard from "../../settings/components/SetCard.vue";
import TierEditor from "./TierEditor.vue";
import { conditionText, draftOf, FEWEST, MOST, newTierId, tierFacts, tierOf, tierProblem, type Draft, type Levels, type Tier } from "../lib/tiers";

/**
 * 需求分几级、每级怎么跟（docs/v2/loops/team-tracking.md 3.1）。平时只读；点了改才成草稿，保存以后这个空间用
 * 团队自己的那份，能回到插件或自带的。
 */
const props = defineProps<{ levels: Levels; space: string; busy: boolean; save: (patch: { tiers?: Tier[] | null; tierList?: string }, failed?: (e: Error) => void) => Promise<boolean> }>();

/** `usable`：这个空间的需求能走的。选的时候只列这些，已经选着别的照样叫得出名字。 */
const flows = ref<{ value: string; label: string; usable: boolean }[] | null>(null), flowError = ref("");
async function loadFlows() {
  try {
    const { flows: all } = await get<{ flows: FlowFile[] }>("/api/flows");
    flows.value = all.flatMap(({ id, definition: d }) => (d ? [{ value: id, label: d.name, usable: (!d.space || d.space === props.space) && (d.for?.kinds ?? ["todo"]).includes("todo") && (!d.for?.spaces?.length || d.for.spaces.includes(props.space)) }] : []));
    flowError.value = "";
  } catch (e) { flowError.value = (e as Error).message; }
}
onMounted(loadFlows);
const names = {
  flow: (id: string) => (flows.value ? flows.value.find(f => f.value === id)?.label ?? `${id}（现在没有这份流程）` : flowError.value ? id : "读取中…"),
  kind: (kind: string) => props.levels.kinds.find(k => k.kind === kind)?.label ?? `${kind}（现在没有这种单子）`,
};

const team = computed(() => props.levels.from === "team");
const list = computed(() => props.levels.lists.find(l => l.key === props.levels.list));
const source = computed(() => (team.value ? `团队自己的 ${props.levels.tiers.length} 级` : list.value ? `插件给的“${list.value.label}”` : "omem 自带的三级"));
const origin = computed(() => (list.value ? `插件给的“${list.value.label}”` : "omem 自带的三级"));

const drafts = ref<Draft[] | null>(null), opened = ref(new Set<string>()), refused = ref<{ id: string | null; text: string } | null>(null);
function edit() { drafts.value = props.levels.tiers.map(draftOf); opened.value = new Set(); refused.value = null; }
// 存过的清单变了（自己存的、撤回的、别人改的）才收起草稿：改别的设置也会重取，不能把还没保存的冲掉。
watch(() => JSON.stringify([props.levels.from, props.levels.tiers]), () => { drafts.value = null; });
watch(drafts, () => { refused.value = null; }, { deep: true });

const same = computed(() => JSON.stringify(drafts.value?.map(tierOf)) === JSON.stringify(props.levels.tiers.map(t => tierOf(draftOf(t)))));
const problems = computed(() => new Map((drafts.value ?? []).map(d => [d.id, tierProblem(d, drafts.value!) || (refused.value?.id === d.id ? refused.value.text : "")])));
const wrong = computed(() => [...problems.value.values()].some(Boolean));
const gone = computed(() => props.levels.tiers.filter(t => !drafts.value?.some(d => d.id === t.id)).map(t => `“${t.label}”`).join("、"));
function toggle(id: string) { if (!opened.value.delete(id)) opened.value.add(id); }
function move(i: number, by: number) {
  const next = [...drafts.value!];
  [next[i], next[i + by]] = [next[i + by], next[i]];
  drafts.value = next;
}
function add() {
  const last = drafts.value!.at(-1)!, id = newTierId(drafts.value!.map(d => d.id));
  drafts.value!.push(draftOf({ id, label: "", hint: "", flow: last.flow, split: "none", create: [], confirm: "requester", follow: "normal" }));
  opened.value.add(id);
}
const store = () => props.save({ tiers: drafts.value!.map(tierOf) }, e => { refused.value = { id: ((e as ApiError).data as { tier?: string } | null)?.tier ?? null, text: e.message }; });
async function giveUp() {
  const conditions = props.levels.tiers.filter(t => t.when).map(t => `“${t.label}”`).join("、");
  if (await confirmDialog(`回到${origin.value}？`, {
    message: `团队自己的 ${props.levels.tiers.length} 级都会去掉：${props.levels.tiers.map(t => t.label).join("、")}。改过的名字、说明、怎么跟${conditions ? `，还有${conditions}上写的条件，` : ""}都不留。\n已经定过级的需求，那一级在${origin.value}里没有的，要重新定。后悔了可以在“最近的修改”里撤回。`,
    okText: "回去", danger: true,
  })) void props.save({ tiers: null });
}
</script>

<template>
  <SetCard title="级别">
    <template #aside><button v-if="!drafts" type="button" class="btn ghost sm" :disabled="busy" @click="edit"><Icon name="edit" :size="13" />{{ team ? "改" : "改成我们自己的" }}</button></template>
    <template #help>需求分几级、每级怎么跟。定级时先看人说的，再看插件从外部单子上认出来的、这里写的条件，最后由决策模型照说明选；拿不准就不定。总览上按级别显示和筛，单件的级别在它的事项页上改。</template>

    <div class="set-pad from">
      <span>现在用的是{{ source }}</span>
      <UiSelect v-if="!team && levels.lists.length > 1" :model-value="levels.list ?? ''" size="sm" width="200px" :disabled="busy || !!drafts" aria-label="用哪一份清单" :options="levels.lists.map(l => ({ value: l.key, label: l.label }))" @change="key => save({ tierList: key })" />
      <button v-if="team && !drafts" type="button" class="btn ghost sm" :disabled="busy" @click="giveUp"><Icon name="history" :size="13" />回到{{ origin }}</button>
      <p class="note">助手受理需求时照着做：走哪份流程、替他建哪些单、谁点头。拆成多件的，点头以后建一条共同的线，助手给出拆分表，由负责人确认；按阶段分的不拆，每段归流程里写的人。跟得多紧决定整体状态里写多细。</p>
    </div>
    <p v-if="flowError" class="set-link problem" role="alert">没取到有哪些流程：{{ flowError }} <button type="button" class="btn ghost sm" @click="loadFlows">重试</button></p>

    <template v-if="!drafts">
      <div v-for="t in levels.tiers" :key="t.id" class="set-pad tier">
        <div class="says"><strong>{{ t.label }}</strong><span>{{ t.hint }}</span></div>
        <dl class="facts"><div v-for="f in tierFacts(t, names)" :key="f.ask"><dt>{{ f.ask }}</dt><dd>{{ f.text }}</dd></div></dl>
        <p v-if="t.when" class="when">直接算这一级：{{ conditionText(t.when) }}</p>
      </div>
    </template>
    <template v-else>
      <div v-for="(d, i) in drafts" :key="d.id" class="set-pad tier">
        <div class="head">
          <button type="button" class="fold" :aria-expanded="opened.has(d.id)" @click="toggle(d.id)">
            <Icon name="right" :size="13" class="chev" :class="{ open: opened.has(d.id) }" /><strong>{{ d.label.trim() || "（还没起名字）" }}</strong><span v-if="!opened.has(d.id)" class="muted">{{ d.hint }}</span>
          </button>
          <span class="acts">
            <button type="button" class="btn ghost sm icon" :disabled="!i" :aria-label="`“${d.label}”往前`" title="往前" @click="move(i, -1)"><Icon name="right" :size="13" class="up" /></button>
            <button type="button" class="btn ghost sm icon" :disabled="i === drafts.length - 1" :aria-label="`“${d.label}”往后`" title="往后" @click="move(i, 1)"><Icon name="down" :size="13" /></button>
            <button type="button" class="btn ghost sm icon" :disabled="drafts.length <= FEWEST" :aria-label="`去掉“${d.label}”`" :title="drafts.length <= FEWEST ? `至少留 ${FEWEST} 级` : '去掉这一级'" @click="drafts.splice(i, 1)"><Icon name="trash" :size="13" /></button>
          </span>
        </div>
        <p v-if="problems.get(d.id)" class="problem" role="alert">{{ problems.get(d.id) }}</p>
        <TierEditor v-if="opened.has(d.id)" v-model="drafts[i]" :levels="levels" :flows="flows?.filter(f => f.usable) ?? []" :names="names" />
      </div>
      <div class="set-pad">
        <div class="row wrap"><button type="button" class="btn ghost sm" :disabled="drafts.length >= MOST" @click="add"><Icon name="plus" :size="13" />加一级</button><span v-if="drafts.length >= MOST" class="muted small">最多 {{ MOST }} 级</span></div>
        <p v-if="gone" class="note">去掉{{ gone }}以后，已经定成这一级的需求会写“级别已不在清单里”，要重新定。</p>
      </div>
      <div class="bar" role="status">
        <span class="grow" :class="{ problem: refused && !refused.id }">{{ refused && !refused.id ? refused.text : wrong ? "有一级还没写好" : team && same ? "还没有改动" : team ? "改动还没保存" : "保存以后，这个空间改用团队自己的级别" }}</span>
        <button type="button" class="btn ghost sm" :disabled="busy" @click="drafts = null">{{ same ? "取消" : "放弃" }}</button>
        <button type="button" class="btn primary sm" :disabled="busy || wrong || (team && same)" @click="store">保存</button>
      </div>
    </template>
  </SetCard>
</template>

<style scoped>
.from { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 14px; font-size: 13.5px; }
.from > span { min-width: 0; overflow-wrap: anywhere; }
.from > .note { flex-basis: 100%; color: var(--muted); }
.says { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; min-width: 0; font-size: 13px; color: var(--ink-2); }
.says strong, .fold strong { font-size: 14px; font-weight: 550; color: var(--ink); }
.says > *, .fold > * { min-width: 0; overflow-wrap: anywhere; }
.facts { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 6px 14px; margin: 0; font-size: 12.5px; }
.facts dt { color: var(--muted); font-size: 12px; }
.facts dd { margin: 0; overflow-wrap: anywhere; }
.when, .note, .problem { margin: 0; font-size: 12.5px; }
.when, .note { color: var(--ink-2); }
.problem { color: var(--danger); }
.head { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
.fold { display: flex; flex: 1; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; min-width: 0; padding: 3px 0; border: 0; background: none; color: inherit; font: inherit; font-size: 12.5px; text-align: left; cursor: pointer; }
.fold > .chev { flex: none; align-self: center; color: var(--muted); transition: transform 0.15s ease; }
.fold > .chev.open { transform: rotate(90deg); }
.acts { display: flex; flex: none; }
.up { transform: rotate(-90deg); }
.bar { position: sticky; bottom: 0; z-index: 1; display: flex; align-items: center; gap: 8px; padding: 10px 18px; border-top: 1px solid var(--line); border-radius: 0 0 var(--radius) var(--radius); background: var(--panel); font-size: 13px; }
.grow { flex: 1; min-width: 0; }
@media (max-width: 640px) {
  .facts { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
</style>
