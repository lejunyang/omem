<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { get, post } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { fmtTime, toast } from "../../../store";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import type { FlowStage, FlowView } from "../lib/flow";
import { canChange, carrierOf, carrierOptions, differenceLines, gateOf, gateOptions, leftLine, type Carriers } from "../lib/steps";

/**
 * 这件事的步骤和模板差在哪，和“改这件事的步骤”：加一段、去掉没开始的、换人、改关卡（docs/v2/loops/team-tracking.md 6.3）。
 * 每一处改了就存，只动这一件；哪些能改由服务端说（stages[].may）。
 */
const props = defineProps<{ itemId: string; flow: FlowView }>();
const emit = defineEmits<{ changed: [flow: FlowView] }>();
const open = ref(false), busy = ref(false), error = ref(""), who = ref<Carriers | null>(null);
/** 正在改的那一处：哪一段的人或关卡，或者加一段。 */
const editing = ref<{ op: "by" | "gate"; stage: string } | { op: "add" } | null>(null), value = ref("");
const added = reactive({ name: "", note: "", after: "", by: "person:item-owner", gate: "auto", check: false });

const changeable = computed(() => canChange(props.flow));
const stageName = (id: string) => props.flow.stages.find((s) => s.id === id)?.name ?? id;
const differences = computed(() => props.flow.steps ? differenceLines(props.flow.steps, stageName, fmtTime) : []);
const left = computed(() => props.flow.steps ? leftLine(props.flow.steps) : "");
const moved = computed(() => props.flow.stages.filter((s) => s.roleNow));

async function toggle() {
  open.value = !open.value;
  editing.value = null; error.value = "";
  if (open.value && !who.value) {
    try { who.value = await get<Carriers>(`/api/items/${props.itemId}/flow/carriers`); }
    catch (e) { error.value = (e as Error).message; }
  }
}
watch(() => props.itemId, () => { open.value = false; editing.value = null; who.value = null; });
function edit(op: "by" | "gate", s: FlowStage) {
  const same = editing.value && "stage" in editing.value && editing.value.op === op && editing.value.stage === s.id;
  editing.value = same ? null : { op, stage: s.id };
  value.value = ""; error.value = "";
}
function startAdd() {
  editing.value = editing.value?.op === "add" ? null : { op: "add" };
  // 默认放在正在做的那一段后面。
  const now = props.flow.stages.find((s) => !["done", "skipped"].includes(s.state)) ?? props.flow.stages.at(-1)!;
  Object.assign(added, { name: "", note: "", after: now.id, by: "person:item-owner", gate: "auto", check: false });
  error.value = "";
}
async function send(body: object, done: string) {
  if (busy.value) return;
  busy.value = true; error.value = "";
  try {
    emit("changed", await post<FlowView>(`/api/items/${props.itemId}/flow/steps`, body));
    editing.value = null;
    toast(done, "ok");
  } catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
async function remove(s: FlowStage) {
  if (!await confirmDialog(`去掉「${s.name}」`, { message: "只在这件事上去掉，流程模板不变。原来等它的阶段改成等它前面那一段。", okText: "去掉", danger: true })) return;
  await send({ op: "remove", stage: s.id }, `去掉了「${s.name}」`);
}
function save() {
  const e = editing.value;
  if (e?.op === "by") void send({ op: "by", stage: e.stage, by: carrierOf(value.value) }, "换好了");
  if (e?.op === "gate") void send({ op: "gate", stage: e.stage, gate: gateOf(value.value) }, "改好了");
  if (e?.op === "add") void send({ op: "add", name: added.name.trim(), ...(added.note.trim() ? { note: added.note.trim() } : {}), after: added.after, by: carrierOf(added.by), gate: gateOf(added.gate), ...(added.check ? { done: "confirm" } : {}) }, `加了「${added.name.trim()}」`);
}
/** 看的人不一定是事项主人（空间管理者也看得到），不说“你”。 */
const carrierWords = (s: FlowStage) => s.carrier.kind === "owner" ? "事项主人" : s.carrier.label;
const gateWords = (s: FlowStage) => s.personGate ? `开始前问${s.personGate.name}` : s.gate === "confirm" ? "开始前问事项主人" : "";
</script>

<template>
  <section v-if="changeable || differences.length || left || moved.length" class="flow-steps" aria-label="这件事的步骤">
    <ul v-if="differences.length" class="lines">
      <li class="lead">和流程模板不同：</li>
      <li v-for="d in differences" :key="d">{{ d }}</li>
    </ul>
    <p v-if="left" class="muted small">按级别没有：{{ left }}。</p>
    <p v-for="s in moved" :key="s.id" class="small moved">「{{ s.name }}」的角色现在是{{ s.roleNow }}，这一段已经轮到{{ s.assignee?.name }}，不会自己换。</p>
    <button v-if="changeable" type="button" class="btn sm open" :aria-expanded="open" @click="toggle">{{ open ? "收起" : "改这件事的步骤" }}</button>
    <div v-if="open" class="panel">
      <p class="muted small">改的只是这一件事，流程模板不变；改一处存一处。做完的阶段去不掉，可以重开。</p>
      <p v-if="error" class="err small" role="alert">{{ error }}</p>
      <Skeleton v-if="!who && !error" variant="text" :rows="3" />
      <ol v-else-if="who" class="rows">
        <li v-for="s in flow.stages" :key="s.id">
          <div class="row-line">
            <span class="what"><strong>{{ s.name }}</strong><span class="muted small">{{ [carrierWords(s), gateWords(s)].filter(Boolean).join(" · ") }}</span></span>
            <span class="acts">
              <button v-if="s.may?.by" type="button" class="btn ghost sm" :disabled="busy" :aria-expanded="editing?.op === 'by' && editing.stage === s.id" @click="edit('by', s)">换人</button>
              <button v-if="s.may?.gate" type="button" class="btn ghost sm" :disabled="busy" :aria-expanded="editing?.op === 'gate' && editing.stage === s.id" @click="edit('gate', s)">改关卡</button>
              <button v-if="s.may?.remove" type="button" class="btn ghost sm" :disabled="busy" @click="remove(s)">去掉</button>
              <span v-if="s.fixed && !s.may?.remove" class="muted small" title="团队在流程里定下必须有的一段，只有空间的管理者能去掉">必须有</span>
            </span>
          </div>
          <div v-if="editing && 'stage' in editing && editing.stage === s.id" class="form">
            <UiSelect v-model="value" :aria-label="editing.op === 'by' ? `「${s.name}」交给谁` : `「${s.name}」开始前问谁`" :placeholder="editing.op === 'by' ? '交给谁' : '开始前问谁'" :options="editing.op === 'by' ? carrierOptions(who) : gateOptions(who)" width="100%" />
            <p v-if="editing.op === 'by' && ['doing', 'blocked'].includes(s.state)" class="muted small">这一段已经开始了：会从现在的人那里收回来，交给新选的人。</p>
            <div class="row"><button type="button" class="btn primary sm" :disabled="busy || !value" @click="save">{{ editing.op === "by" ? "换成这个人" : "保存" }}</button><button type="button" class="btn ghost sm" :disabled="busy" @click="editing = null">取消</button></div>
          </div>
        </li>
      </ol>
      <template v-if="who && flow.addStep">
        <button v-if="editing?.op !== 'add'" type="button" class="btn sm open" :disabled="busy" @click="startAdd">加一段</button>
        <form v-else class="form add" @submit.prevent="save">
          <label class="field"><span>这一段叫什么</span><input v-model="added.name" class="input" maxlength="200" placeholder="例如：安全评审" /></label>
          <label class="field"><span>要做什么（可不填）</span><textarea v-model="added.note" class="textarea" rows="2" maxlength="1000" placeholder="写给做的人看" /></label>
          <div class="pair">
            <div class="field"><span>放在哪一段后面</span><UiSelect v-model="added.after" aria-label="放在哪一段后面" :options="flow.stages.map((s) => ({ value: s.id, label: s.name }))" width="100%" /></div>
            <div class="field"><span>谁来做</span><UiSelect v-model="added.by" aria-label="谁来做" :options="carrierOptions(who)" width="100%" /></div>
            <div class="field"><span>开始前问谁</span><UiSelect v-model="added.gate" aria-label="开始前问谁" :options="gateOptions(who)" width="100%" /></div>
          </div>
          <UiCheckbox v-model="added.check" size="sm">做完以后还要事项主人确认</UiCheckbox>
          <div class="row"><button type="submit" class="btn primary sm" :disabled="busy || !added.name.trim()">加上</button><button type="button" class="btn ghost sm" :disabled="busy" @click="editing = null">取消</button></div>
        </form>
      </template>
    </div>
  </section>
</template>

<style scoped>
.flow-steps { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; font-size: 13px; }
.flow-steps p { margin: 0; line-height: 1.6; }
.lines { margin: 0; padding: 0; list-style: none; display: grid; gap: 2px; font-size: 12.5px; color: var(--ink-2); overflow-wrap: anywhere; }
.lines li:not(.lead) { padding-left: 10px; border-left: 2px solid var(--accent); }
.moved { color: var(--warn); }
.open { justify-self: start; }
.panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); }
.rows { margin: 0; padding: 0; list-style: none; }
.rows li { padding: 8px 0; border-top: 1px solid var(--line); }
.rows li:first-child { border-top: 0; padding-top: 0; }
.row-line { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
.what { flex: 1 1 180px; min-width: 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; overflow-wrap: anywhere; }
.acts { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; }
.form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; margin-top: 8px; max-width: 420px; }
.form.add { max-width: 620px; margin-top: 0; }
.form .row { display: flex; gap: 6px; }
.field { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; }
.field > span { font-size: 12.5px; color: var(--ink-2); }
.pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px; }
.err { color: var(--danger); }
</style>
