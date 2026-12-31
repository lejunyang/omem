<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { confirmDialog } from "../../../lib/dialog";
import { post } from "../../../api";
import UiSelect from "../../../ui/UiSelect.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import UiDateTime from "../../../ui/UiDateTime.vue";
import WordTags from "../../../ui/WordTags.vue";
import Icon from "../../../ui/Icon.vue";
import SideSheet from "../../../ui/SideSheet.vue";
import TopicRows from "./TopicRows.vue";
import { askFor, available, base, labelOf, ops, phrase, roots, ruleValue, scopeName, type Change, type Draft, type Group,
  type Head, type Past, type Request, type Rule, type Scope, type Trial } from "../lib/model";
const props = defineProps<{ groups: Group[]; space: string; head?: Head; pause?: boolean; restore?: Past }>();
const emit = defineEmits<{ close: []; proposed: [p: Request] }>();
const title = props.pause ? "停用专题" : props.restore ? "恢复专题" : props.head ? "修改专题" : "新建专题";
const fixed = !!props.restore || !!props.pause;
const clone = (v: Draft): Draft => JSON.parse(JSON.stringify(v));
const scope = ref<Scope>(props.head?.scope ?? props.groups[0].scope);
const group = computed(() => props.groups.find(g => g.scope === scope.value)!);
const choices = computed(() => group.value.templates.map(t => ({ label: t.draft.name, hint: t.draft.question, value: t.id })));
const template = ref(choices.value[0]?.value ?? "");
const draft = ref<Draft>(clone(props.restore?.draft ?? props.head?.draft ?? group.value.templates[0]?.draft ??
  { name: "", root: "items", question: "", columns: [] }));
function pick(value: string) {
  const d = group.value.templates.find(t => t.id === value);
  if (d) { template.value = d.id; draft.value = clone(d.draft); }
  else { template.value = ""; draft.value = { name: "", question: "", root: "items", columns: [] }; }
}
async function switchScope(level: Scope) {
  if (level === scope.value) return;
  const initial = group.value.templates.find(t => t.id === template.value)?.draft;
  if (JSON.stringify(draft.value) !== JSON.stringify(initial) && !await confirmDialog("切换适用范围？", {
    message: "切换后从原模板开始。这次输入的名称、问题和条件不会带到另一个范围。", okText: "切换范围",
  })) return;
  scope.value = level;
  pick(group.value.templates.find(t => t.id === template.value)?.id ?? choices.value[0]?.value ?? "");
}
const fields = computed(() => available(group.value, draft.value));
const opts = computed(() => fields.value.map(f => ({ label: f.label, value: f.field, hint: f.meaning,
  group: f.kind === "flows" ? "流程" : f.kind === "items" ? "事项" : roots[draft.value.root] })));
const selected = computed({
  get: () => draft.value.columns.map(c => c.field),
  set: (list: string[]) => {
    draft.value.columns = list.map(field => draft.value.columns.find(c => c.field === field) ?? { field });
    if (!usesFlow.value) delete draft.value.stage;
  },
});
const usesFlow = computed(() => [...selected.value, ...draft.value.where?.map(r => r.field) ?? []].some(k => k.startsWith("flows.")));
const label = (id: string) => labelOf(fields.value, id);
const fieldOf = (r: Rule) => fields.value.find(f => f.field === r.field);
function addRule() {
  const field = selected.value[0] ?? opts.value[0]?.value;
  if (field) (draft.value.where ??= []).push({ field, op: "known" });
}
function set(r: Rule, s: string) { r.value = ruleValue(r, s, fieldOf(r)); }
function clean(d: Draft) {
  const next = clone(d);
  if (!next.where?.length) delete next.where;
  if (!next.stage?.trim()) delete next.stage;
  if (!next.column?.trim()) delete next.column;
  for (const c of next.columns) if (!c.label?.trim()) delete c.label;
  return next;
}
const input = computed<Change>(() => ({ scope: scope.value, topic: props.head?.id, base: props.head?.revision,
  ...(props.pause ? { pause: true as const } : props.restore ? { restore: props.restore.revision } : { draft: clean(draft.value) }) }));
const trial = ref<Trial>(), busy = ref(false), error = ref(""), top = ref<HTMLElement>();
const ready = computed(() => !!draft.value.name.trim() && !!draft.value.question.trim() && selected.value.length > 0);
async function act(submit: boolean) {
  if (busy.value) return;
  const path = base(props.space), request = JSON.stringify(input.value);
  busy.value = true;
  error.value = "";
  try {
    if (submit && trial.value && !trial.value.blocker) {
      const result = await post<Request>(path + "/propose", { ...input.value, seal: trial.value.plan.seal });
      emit("proposed", result);
      return;
    }
    const next = await post<Trial>(path + "/preview", input.value);
    if (request === JSON.stringify(input.value)) trial.value = next;
  } catch (e) {
    error.value = (e as Error).message;
    trial.value = undefined;
  } finally {
    busy.value = false;
    await nextTick();
    top.value?.scrollIntoView({ block: "start" });
  }
}
if (fixed) void act(false);
watch(input, () => { trial.value = undefined; error.value = ""; });
</script>

<template>
  <SideSheet :tag="title" :label="title" :width="660" @close="!busy && emit('close')">
    <template #tools>
      <button v-if="trial && !fixed" type="button" class="btn sm" :disabled="busy" @click="trial = undefined">返回修改</button>
      <button v-if="trial && !trial.blocker" type="button" class="btn sm primary" :disabled="busy" @click="act(true)">提出并查看</button>
      <button v-if="!trial" type="button" class="btn sm primary" :disabled="!ready || busy" @click="act(false)">{{ busy ? "试算中…" : "预览影响" }}</button>
    </template>
    <div ref="top" class="form">
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <template v-if="trial">
        <div class="lead">
          <h2>{{ trial.plan.draft.name }}</h2>
          <p>{{ scopeName[scope] }} · {{ scope === "personal" ? "由你确认" : "由空间管理者决定" }}</p>
          <p v-if="pause">停用后不再查询这个专题，原事项、凭据和修订记录保留。</p>
          <p v-else>{{ trial.plan.draft.question }}</p>
        </div>
        <div v-if="trial.blocker" class="blocked" role="alert">
          {{ trial.blocker }}
          <RouterLink v-for="t in trial.existing" :key="t.id" :to="'/topics/' + t.id" @click="emit('close')">打开{{ t.draft.name }}</RouterLink>
        </div>
        <template v-if="trial.sample">
          <div>
            <div>读取{{ roots[draft.root] }} · {{ draft.columns.map(c => c.label || label(c.field)).join("、") }}</div>
            <div v-for="(r, i) of draft.where" :key="i" class="small">{{ phrase(r, fields) }}</div>
            <p v-if="trial.plan.lost.length" class="warn">不能沿用原依据的字段有 {{ trial.plan.lost.map(label).join("、") }}。</p>
            <p v-if="head && trial.plan.added.length">新增 {{ trial.plan.added.map(label).join("、") }}，按当前权限核实。</p>
          </div>
          <div class="small muted">
            试看 {{ trial.sample.rows.length }} 条，符合 {{ trial.sample.matched }} 条。没有修改原记录，不消耗模型用量，不会发消息。
            {{ scope === "space" ? "请确认标题、问题和条件可以在此空间共享。" : "" }}
          </div>
          <TopicRows v-if="trial.sample.rows.length" :draft="draft" :fields="trial.fields || fields" :page="trial.sample" preview />
          <p v-else class="muted">还没有可试看的记录。采用后可以请助手核对原件。</p>
        </template>
      </template>
      <template v-else-if="!fixed">
        <div v-if="!head" class="start">
          <UiSegmented v-if="groups.length > 1" :model-value="scope" aria-label="适用范围" :options="groups.map(g => ({ value: g.scope, label: scopeName[g.scope] }))" @update:model-value="switchScope" />
          <RouterLink :to="askFor(space, '帮我根据下面的需求起草一个专题，先查已有专题，再给我看预览。我的需求是')">跟助手说怎么查 <Icon name="right" :size="13" /></RouterLink>
        </div>
        <label v-if="!head" class="field"><span>从模板开始</span><UiSelect :model-value="template" width="100%" aria-label="模板" :options="choices" @update:model-value="pick" /></label>
        <label class="field"><span>专题名称</span><input class="input" v-model="draft.name" maxlength="72" /></label>
        <label class="field"><span>要回答的问题</span><textarea class="textarea" v-model="draft.question" rows="2" maxlength="360" /></label>
        <label class="field"><span>显示字段 · 最多 16 个</span><UiSelect v-model="selected" multiple width="100%" aria-label="显示字段" :options="opts" placeholder="选择要看的字段" /></label>
        <details>
          <summary>调整列名</summary>
          <label v-for="c in draft.columns" :key="c.field" class="pair"><span>{{ label(c.field) }}</span><input class="input" v-model="c.label" maxlength="40" :placeholder="label(c.field)" /></label>
        </details>
        <label v-if="usesFlow" class="field"><span>只看某个流程阶段</span><input class="input" v-model="draft.stage" placeholder="阶段编号，留空看全部" /></label>
        <label v-if="draft.root === 'definitions'" class="field"><span>只看某个表字段</span><input class="input" v-model="draft.column" placeholder="完整字段名，留空看全部" /></label>
        <div class="start">
          <h3>同时满足的条件</h3>
          <button type="button" class="btn sm" :disabled="(draft.where?.length || 0) >= 8" @click="addRule"><Icon name="plus" :size="14" />加条件</button>
        </div>
        <div v-for="(r, i) in draft.where" :key="i" class="rule">
          <UiSelect v-model="r.field" width="100%" aria-label="筛选字段" :options="opts" @change="r.op = 'known'; delete r.value" />
          <UiSelect v-model="r.op" width="100%" aria-label="比较方式" :options="ops(fieldOf(r))" @change="delete r.value" />
          <button class="btn ghost sm icon" aria-label="移除条件" @click="draft.where?.splice(i, 1)"><Icon name="x" /></button>
          <div v-if="!['known', 'missing'].includes(r.op)" class="rhs">
            <WordTags v-if="r.op === 'in'" :model-value="Array.isArray(r.value) ? r.value.map(String) : []" label="可选值" placeholder="输入后回车，可填多个" :max="20" :max-length="180" @update:model-value="set(r, $event.join('、'))" />
            <UiDateTime v-else-if="fieldOf(r)?.type === 'date' && r.op !== 'withinDays'" :model-value="r.value ? String(r.value) : null" aria-label="比较时间" @update:model-value="v => r.value = v ?? undefined" />
            <input v-else class="input" :value="r.value ?? ''" :placeholder="r.op === 'withinDays' ? '天数' : '填写比较值'" aria-label="比较值" @input="set(r, ($event.target as HTMLInputElement).value)" />
          </div>
        </div>
        <p v-if="!head && !choices.length" class="warn">当前范围没有可用模板，请先检查对应模块的开关。</p>
        <p class="small muted">只查一次时直接问助手。保存后按用户查看时的权限显示，不自动开启维护、催办或发布。</p>
      </template>
    </div>
  </SideSheet>
</template>

<style scoped>
.form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; overflow-wrap: anywhere; scroll-margin-top: 16px; }
.start, .start a { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.start { justify-content: space-between; }
h2, h3, p { margin: 0; }
h2 { font-size: 19px; }
h3 { font-size: 14px; font-weight: 600; }
.lead p { margin: 5px 0 0; color: var(--ink-2); }
summary { cursor: pointer; color: var(--ink-2); }
.pair { display: grid; grid-template-columns: 35% minmax(0, 1fr); align-items: center; gap: 12px; margin-top: 8px; }
.rule { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr) auto; align-items: center; gap: 8px; }
.rhs { grid-column: 1 / -1; }
.error { color: var(--danger); }
.blocked { padding: 12px; background: var(--warn-soft); border-radius: var(--radius-sm); }
.warn, .blocked { color: var(--warn); }
.blocked a { display: block; }
</style>
