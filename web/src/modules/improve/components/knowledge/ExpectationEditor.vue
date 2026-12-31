<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { get, post } from "../../../../api";
import { fmtTime, toast } from "../../../../store";
import { confirmDialog } from "../../../../lib/dialog";
import Skeleton from "../../../../ui/Skeleton.vue";
import UiCheckbox from "../../../../ui/UiCheckbox.vue";
import UiSelect from "../../../../ui/UiSelect.vue";
import type { CaseDetail } from "../../lib/evals";
import { readRefs, refText, rank, skipped, type Label, type LabelRow, type Report, type Ref } from "../../lib/knowledge";
import EvidenceLink from "./EvidenceLink.vue";

const coverage: Record<string, string> = { unknown: "未知", object: "有记录", all: "覆盖全部标注行", some: "只覆盖部分行", elsewhere: "只在其他行" };
const props = defineProps<{ detail: CaseDetail }>();
const emit = defineEmits<{ changed: [] }>();
const c = props.detail.case, root = "/api/evals/cases/" + c.id + "/expectations";
const turns = (c.turns ?? []).map((t, i) => ({ value: t.runId, label: `第 ${i + 1} 轮 · ${t.question.slice(0, 42)}` }));
const cites: Ref[] = [
  ...c.materials.gold.sources.flatMap(s => s.ranges?.length
    ? s.ranges.map(([from, to]) => ({ kind: "source" as const, id: s.id, from, to })) : [{ kind: "source" as const, id: s.id }]),
  ...c.materials.gold.pages.map(id => ({ kind: "page" as const, id })),
  ...c.materials.gold.memories.map(id => ({ kind: "memory" as const, id })),
];
const history = ref<LabelRow[]>([]), busy = ref(false), error = ref(""), loaded = ref(false);
const latest = computed(() => history.value[0]);
const current = computed(() => latest.value && !("unavailable" in latest.value) ? latest.value : null);
const group = () => ({ label: "", refs: "" });
const blank = () => ({
  turn: c.baseRunId ?? c.turns?.[0]?.runId ?? "", query: (c.turns?.find(t => t.runId === c.baseRunId)?.question ?? c.question).slice(0, 500),
  family: "", work: false, gap: false, critical: false, required: [group()], distractors: "", note: "",
});
const form = ref(blank()), baseline = ref(""), trial = ref<Report | null>(null), review = ref("");
const edited = computed(() => JSON.stringify(form.value) !== baseline.value);
const result = computed(() => trial.value?.rows[0]);
const open = ref(c.kind === "knowledge");
function reset(label: Label | null) {
  form.value = label ? {
    turn: label.turn, query: label.query, family: label.family, work: label.mode === "work",
    gap: label.key.gap, critical: label.critical, note: label.note,
    required: label.key.required.length ? label.key.required.map(g => ({ label: g.label, refs: g.anyOf.map(refText).join("\n") })) : [group()],
    distractors: label.key.distractors.map(refText).join("\n"),
  } : blank();
  baseline.value = JSON.stringify(form.value);
  trial.value = null;
  review.value = "";
}
async function load() {
  try {
    history.value = await get(root);
    reset(current.value);
    error.value = "";
    loaded.value = true;
  } catch (e) { error.value = (e as Error).message; }
}
onMounted(load);
async function act(what: "save" | "trial" | "review") {
  busy.value = true;
  error.value = "";
  try {
    const f = form.value, v = current.value;
    if (what === "save") {
      const key = { required: f.gap ? [] : f.required.map(g => ({ label: g.label, anyOf: readRefs(g.refs) })),
        gap: f.gap, distractors: readRefs(f.distractors) };
      if (!f.family.trim() || !f.query.trim() || !f.note.trim() || key.required.some(g => !g.label.trim() || !g.anyOf.length))
        throw new Error("请填好问法、问题组、必要依据和核实说明");
      if (f.gap && !key.distractors.length) throw new Error("缺口题请写明容易误用的可见依据");
      const d = await post<Label>(root, { turn: f.turn, base: latest.value?.id ?? null, mode: f.work ? "work" : "search",
        query: f.query, family: f.family, note: f.note, critical: f.critical, key });
      history.value.unshift(d);
      reset(d);
      emit("changed");
    } else if (what === "trial" && v) {
      trial.value = null;
      trial.value = await post<Report>("/api/evals/knowledge", { revision: v.id });
    } else if (what === "review" && v && trial.value) {
      if (!await confirmDialog("已经独立核对过这些依据？", { message: "确认后生成已核实的修订。已有题组和基线保持原样。", okText: "确认核实" })) return;
      const checked = await post<Label>("/api/evals/expectations/" + v.id + "/review", { trial: trial.value.id, note: review.value });
      history.value.unshift(checked);
      reset(checked);
      toast("已核实，可以加入固定题组");
      emit("changed");
    }
  } catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
</script>

<template>
  <section class="expect">
    <button type="button" class="linkish head" :aria-expanded="open" @click="open = !open">
      <strong>独立检索预期</strong>
      <span class="muted small">{{ current ? "第 " + current.edition + " 版 · " + (current.stale ? "待复核" : current.state === "reviewed" ? "已核实" : "草稿") : latest ? "原依据不可用" : "待标注" }}</span>
      <span>{{ open ? "收起" : "展开" }}</span>
    </button>
    <p v-if="error" class="warn-text small" role="alert">{{ error }} <button v-if="!loaded" class="linkish" @click="load">重试</button></p>
    <template v-if="open">
      <Skeleton v-if="!loaded && !error" />
      <div v-if="loaded" class="fields">
        <div v-if="c.kind === 'knowledge'" class="small muted">填写独立核实的依据，试跑再固定。同一件事的不同问法用同一个问题组。</div>
        <div v-else class="small muted">原回答引用{{ cites.length ? "" : "为空" }}。下面独立标注应当找到的依据。改参考答案或标签不会改变它。</div>
        <div v-if="cites.length" class="refs"><EvidenceLink v-for="r in cites" :key="refText(r)" :entry="r" /></div>
        <p v-if="current?.stale || latest && !current" class="warn-text small">原依据已更新或不可用。请重读后另存修订，旧报告会保留原版本。</p>
        <UiSelect v-if="turns.length > 1" v-model="form.turn" aria-label="提问轮次" :options="turns" width="100%" @change="id => form.query = c.turns.find(t => t.runId === id)?.question.slice(0,500) || form.query" />
        <label>评测用的问法<textarea class="textarea" v-model="form.query" rows="2" maxlength="500" /></label>
        <label>问题组<input class="input" v-model="form.family" placeholder="同一件事的不同问法用同一个组名" /></label>
        <div class="options">
          <label><UiCheckbox v-model="form.work" /> 工作文件专查</label>
          <label><UiCheckbox v-model="form.gap" /> 预期依据不足</label>
          <label><UiCheckbox v-model="form.critical" /> 不可退步</label>
        </div>
        <div class="muted small">每行一个引用，例如 {{ form.work ? "src:文件编号。专查只核对文件。" : "src:材料编号#L8-L12、page:空间/路径、mem:记忆编号。同一项下的多个引用任选其一。" }}</div>
        <template v-if="!form.gap">
          <div v-for="(g, i) in form.required" :key="i" class="need">
            <div class="row"><input v-model="g.label" :aria-label="'依据 ' + (i + 1) + ' 的名称'" class="input" placeholder="要核实的内容，如支付终态" />
              <button v-if="form.required.length > 1" type="button" class="btn ghost sm" @click="form.required.splice(i, 1)">移除</button>
            </div>
            <textarea class="textarea" v-model="g.refs" :aria-label="'依据 ' + (i + 1) + ' 的引用'" placeholder="填入独立核实的引用" rows="2" />
          </div>
          <button type="button" class="btn ghost sm" :disabled="form.required.length >= 20" @click="form.required.push(group())">添加另一项必要依据</button>
        </template>
        <label>容易误用的依据<textarea v-model="form.distractors" class="textarea" rows="2" placeholder="只记录出现的位置，不能由此断定回答误用了它" /></label>
        <label>核实说明<input v-model="form.note" class="input" placeholder="为什么要用这些依据" /></label>
        <div class="row">
          <button type="button" class="btn sm" :disabled="busy || !edited && !current?.stale" @click="act('save')">保存预期草稿</button>
          <button v-if="current && !current.stale" type="button" class="btn sm" :disabled="busy || edited" @click="act('trial')">试跑本版</button>
          <span v-if="busy" class="small muted">处理中…</span><span v-else-if="edited" class="small muted">预期尚未保存</span>
        </div>
        <div v-if="current && !edited" class="refs">
          <div v-for="(r, i) of [...current.key.required.flatMap(g => g.anyOf), ...current.key.distractors]" :key="refText(r)">
            <span v-if="current.key.distractors.length" class="muted small">{{ i >= current.evidence.length - current.key.distractors.length ? "易误用" : "必要" }} · </span>
            <EvidenceLink :entry="r" :title="current.evidence[i]?.title" />
            <span class="muted small"> · 修订 {{ current.evidence[i]?.savedRevision.slice(0, 8) }}</span>
            <span v-if="current.evidence[i]?.notice" class="warn-text small"> · {{ current.evidence[i]?.notice }}，请核对适用时间和原文</span>
            <div v-if="current.delivery?.results[i]" class="muted small">
              原轮工具返回 {{ coverage[current.delivery.results[i]!.returned] }} · 后端回报 {{ coverage[current.delivery.results[i]!.echoed] }}
              <span v-if="current.delivery.results[i]!.firstRead"> · 第 {{ current.delivery.results[i]!.firstRead }} 次有凭据的读取命中</span>
            </div>
          </div>
          <p v-if="current.delivery?.results.some(Boolean)" class="muted small">
            <template v-if="current.delivery.compact || current.delivery.restored">记录到 {{ current.delivery.compact }} 次压缩，补充 {{ current.delivery.restored }} 条引用（{{ current.delivery.chars }} 字符）。</template>
            后端回报只说明原轮工具内容完整返回。是否采用了正确条件还需核对回答。
          </p>
        </div>
        <template v-if="result && !edited">
          <p v-if="!result.result" class="warn-text small">{{ skipped(result) }}</p>
          <p v-else-if="current?.key.gap" class="small">缺口题只记干扰项位置。{{ result.result.distractions.map(rank).join("、") }}</p>
          <p v-else class="small">目标对象{{ rank(result.result.objectAt) }}，首条有效依据{{ rank(result.result.firstAt) }}。前十条{{ result.result.complete10 ? "已找齐" : "未找齐" }}。</p>
          <template v-if="result.result && current?.state === 'draft'">
            <label>核实结论<input v-model="review" class="input" placeholder="先打开核对依据。检索漏掉了也可以固定成回归题" /></label>
            <button type="button" class="btn primary sm" :disabled="busy || !review.trim()" @click="act('review')">核实这版预期</button>
          </template>
        </template>
        <details v-if="history.length > 1"><summary class="small muted">修订历史 · {{ history.length }} 版</summary>
          <div v-for="h of history" :key="h.id" class="small">第 {{ h.edition }} 版 · {{ "unavailable" in h ? "依据不可用" : fmtTime(h.at) + " · " + h.note }}</div>
        </details>
      </div>
    </template>
  </section>
</template>

<style scoped>
.expect { border-block: 1px solid var(--line); padding-block: 12px; overflow-wrap: anywhere; }
.head, .row, .options { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.head { width: 100%; color: var(--ink); font-size: 14px; }
.head span:last-child { margin-left: auto; color: var(--accent); }
.fields, .need { display: grid; gap: 10px; grid-template-columns: minmax(0, 1fr); }
.fields { padding-top: 12px; }
.fields > label { display: grid; gap: 5px; font-size: 13px; }
.options label { display: flex; align-items: center; gap: 6px; font-size: 13px; }
.fields > .btn { justify-self: start; }
.row .input { flex: 1; min-width: 120px; }
.refs { display: grid; gap: 4px; font-size: 13px; }
</style>
