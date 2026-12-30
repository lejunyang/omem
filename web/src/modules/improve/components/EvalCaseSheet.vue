<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { del, get, patch } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { HEALTH, HOW, STANDING, origin, took, type CaseDetail } from "../lib/evals";
import { aiLine } from "../../agent/lib/model-names";
import { fmtTime, toast } from "../../../store";
import ExpectationEditor from "./knowledge/ExpectationEditor.vue";
import Markdown from "../../../ui/Markdown.vue";
import SideSheet from "../../../ui/SideSheet.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";

/**
 * One case of the evaluation set: the question, the reference answer and rubric the owner may edit,
 * and what was frozen with it — the evidence (with how each piece stands against today's library)
 * and the recorded calls (with whether a re-run reads the library or gets the recorded answer).
 */
const props = defineProps<{ id: string }>();
const emit = defineEmits<{ close: []; changed: [] }>();

const detail = ref<CaseDetail | null>(null);
const failed = ref("");
const reference = ref("");
const rubric = ref("");
const tags = ref("");
const pinned = ref(false);
const saving = ref(false);
const answerOpen = ref(false);
const callsOpen = ref(false);
const piece = ref<{ key: string; title: string; text: string; note: string } | null>(null);
let seq = 0;

async function load() {
  const mine = ++seq;
  detail.value = null;
  piece.value = null;
  failed.value = "";
  try {
    const d = await get<CaseDetail>(`/api/evals/cases/${props.id}`);
    if (mine !== seq) return;
    detail.value = d;
    reference.value = d.case.reference;
    rubric.value = d.case.rubric.map((p) => p.text).join("\n");
    tags.value = d.case.tags.join("，");
    pinned.value = d.case.pinned;
  } catch (e) {
    if (mine === seq) failed.value = (e as Error).message;
  }
}
watch(() => props.id, load, { immediate: true });

const points = computed(() => rubric.value.split("\n").map((l) => l.trim()).filter(Boolean));
const tagList = computed(() => tags.value.split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean));
const dirty = computed(() => {
  const c = detail.value?.case;
  return !!c && (reference.value.trim() !== c.reference || points.value.join("\n") !== c.rubric.map((p) => p.text).join("\n") || tagList.value.join("\n") !== c.tags.join("\n") || pinned.value !== c.pinned);
});
async function save(extra: Record<string, unknown> = {}) {
  saving.value = true;
  try {
    await patch(`/api/evals/cases/${props.id}`, { reference: reference.value, rubric: points.value, tags: tagList.value, pinned: pinned.value, ...extra });
    toast(extra.status ? "已放回题集" : "已保存", "ok");
    emit("changed");
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    saving.value = false;
  }
}
async function remove() {
  if (!(await confirmDialog("从评测集删掉这道题？", { message: "冻结的材料会一起删掉。以前评测里它的结果还在；要再用，可以从原来那次问答重新收。", okText: "删除", danger: true }))) return;
  try {
    await del(`/api/evals/cases/${props.id}`);
    toast("已删除", "ok");
    emit("changed");
    emit("close");
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
async function show(kind: "source" | "page" | "call", ref_: string) {
  const key = `${kind}:${ref_}`;
  if (piece.value?.key === key) return void (piece.value = null);
  const mine = seq;
  try {
    const p = await get<{ title: string; text: string; note: string }>(`/api/evals/cases/${props.id}/frozen?kind=${kind}&ref=${encodeURIComponent(ref_)}`);
    if (mine === seq) piece.value = { key, ...p };
  } catch (e) {
    toast((e as Error).message, "error");
  }
}
const outside = computed(() => (detail.value?.calls ?? []).map((c, i) => ({ ...c, i })).filter((c) => c.how === "replay" || c.how === "lost"));
const others = computed(() => (detail.value?.calls ?? []).map((c, i) => ({ ...c, i })).filter((c) => c.how === "live" || c.how === "write"));
const tone = computed(() => (detail.value?.health.health === "drifted" ? "warn" : ""));
/** Rounds of a multi-turn case; old single-turn cases keep `[]` and the top-level question and answer. */
const turns = computed(() => detail.value?.case.turns ?? []);
const resolved = computed(() => {
  const o = detail.value?.case.original;
  if (!o || !("resolvedAt" in o) || o.resolvedAt === undefined) return "";
  return typeof o.resolvedAt === "number" ? `原问答第 ${o.resolvedAt} 轮查到` : "原问答没查到";
});
/** Long original answers start folded; the owner opens the ones he wants to read. */
const LONG = 600;
const openAnswers = ref(new Set<number>());
function toggleAnswer(i: number) {
  const next = new Set(openAnswers.value);
  if (!next.delete(i)) next.add(i);
  openAnswers.value = next;
}
watch(() => props.id, () => (openAnswers.value = new Set()));
</script>

<template>
  <SideSheet label="评测题" tag="评测题" :tone="tone" :width="620" @close="emit('close')">
    <Skeleton v-if="!detail && !failed" :rows="6" variant="text" />
    <p v-else-if="failed" class="muted">{{ failed }}</p>
    <div v-else-if="detail" class="cs">
      <h2>{{ turns.length > 1 ? detail.case.title : detail.case.question }}</h2>
      <p class="muted small meta">
        <span>{{ origin(detail.case) }}</span>
        <span v-if="turns.length > 1"><strong class="ink">共 {{ turns.length }} 轮</strong></span>
        <span v-if="resolved" :class="typeof detail.case.original.resolvedAt === 'number' ? 'ok' : 'warn'">{{ resolved }}</span>
        <span>提问于 {{ fmtTime(detail.case.asOf) }}</span>
        <RouterLink v-if="detail.case.baseRunId" :to="`/runs/${detail.case.baseRunId}`">原来那次问答</RouterLink>
        <span v-if="detail.case.status === 'stale'" class="badge warn">过期</span>
      </p>

      <template v-if="detail.case.kind === 'knowledge'">
        <p class="muted small">这道题只保留提问和轮次。核实预期后可用于知识回归，未收录原答或命令录像。</p>
        <ExpectationEditor :key="detail.case.id" :detail="detail" @changed="emit('changed')" />
        <div v-for="(turn,i) in turns" :key="turn.runId" class="small">{{ i + 1 }}. {{ turn.question }}</div>
      </template>
      <template v-else>
      <div class="health" :class="detail.health.health">
        <strong>{{ { stable: "材料稳定", frozen: "要用冻结副本", drifted: "已经漂了" }[detail.health.health] }}</strong>
        <span v-if="detail.health.health === 'stable'" class="muted">引用的证据和库里一致，外部查询都录到了。</span>
        <span v-else-if="detail.health.health === 'drifted'" class="muted">这样的题评测时不计分{{ detail.case.pinned ? "（已固定，仍会跑并标出来）" : "" }}。</span>
        <ul v-if="detail.health.notes.length">
          <li v-for="n in detail.health.notes" :key="n">{{ n }}</li>
        </ul>
        <button v-if="detail.case.status === 'stale'" type="button" class="btn sm" :disabled="saving" @click="save({ status: 'active' })">放回题集</button>
      </div>
      <ul v-if="detail.case.missing.length" class="missing small">
        <li v-for="m in detail.case.missing" :key="m">收题时：{{ m }}</li>
      </ul>

      <ExpectationEditor :key="detail.case.id" :detail="detail" @changed="emit('changed')" />

      <label class="field">
        <span>参考答案</span>
        <textarea v-model="reference" class="textarea" rows="4" placeholder="可以先空着：没有参考答案和要点时，评测只做两两比较。" />
      </label>
      <label class="field">
        <span>评分要点 <span class="muted small">一行一条，评判逐条判“达到 / 部分 / 没达到”</span></span>
        <textarea v-model="rubric" class="textarea" rows="4" placeholder="例如：说出每周四下午三点" />
      </label>
      <label class="field">
        <span>标签 <span class="muted small">用逗号或空格分开，跑评测时可以按标签选题</span></span>
        <input v-model="tags" class="input" />
      </label>
      <label class="pin">
        <UiCheckbox v-model="pinned" aria-label="固定这道题" />
        <span>固定这道题 <span class="muted small">材料漂了也留在题集里，照样跑并标出来</span></span>
      </label>

      <section v-if="turns.length" class="turns">
        <h3>原来的问答 <span class="muted small">{{ turns.length > 1 ? "重答时一轮轮接着问，看哪一轮查到" : "" }}</span></h3>
        <div v-for="(t, i) in turns" :key="t.runId" class="turn">
          <div class="turn-head small">
            <strong>第 {{ i + 1 }} 轮</strong>
            <span>{{ t.asker }}</span>
            <span class="muted">{{ fmtTime(t.asOf) }}</span>
            <span v-if="t.original.ms" class="muted">原回答用时 {{ took(t.original.ms) }}</span>
            <span v-if="detail.case.original.resolvedAt === i + 1" class="ok">这一轮查到</span>
            <RouterLink class="muted" :to="`/runs/${t.runId}`">运行</RouterLink>
          </div>
          <p class="turn-q">{{ t.question }}</p>
          <div class="turn-a">
            <span class="muted small">原回答<template v-if="t.original.ai?.profile"> · {{ aiLine({ profile: t.original.ai.profile, model: t.original.ai.model }) }}</template></span>
            <div v-if="t.original.answer.length > LONG && !openAnswers.has(i)" class="clip">
              <Markdown :source="t.original.answer" :space="detail.case.spaceId" compact />
            </div>
            <Markdown v-else :source="t.original.answer || '（没有回答）'" :space="detail.case.spaceId" compact />
            <button v-if="t.original.answer.length > LONG" type="button" class="btn ghost sm more" :aria-expanded="openAnswers.has(i)" @click="toggleAnswer(i)">{{ openAnswers.has(i) ? "收起" : "展开全部" }}</button>
            <p v-if="t.original.said" class="muted small">本人随后说：{{ t.original.said }}</p>
            <p v-if="t.original.emoji?.length" class="muted small">本人加的表情：{{ t.original.emoji.join("、") }}</p>
          </div>
        </div>
      </section>

      <section v-else>
        <button type="button" class="fold" :aria-expanded="answerOpen" @click="answerOpen = !answerOpen">原来的回答<template v-if="detail.case.original.ai?.profile"> · {{ aiLine({ profile: detail.case.original.ai.profile, model: detail.case.original.ai.model }) }}</template><span class="muted small">{{ answerOpen ? "收起" : "展开" }}</span></button>
        <template v-if="answerOpen">
          <Markdown :source="detail.case.original.answer || '（没有回答）'" :space="detail.case.spaceId" compact />
          <p v-if="detail.case.original.said" class="muted small">本人随后说：{{ detail.case.original.said }}</p>
          <p v-if="detail.case.original.emoji?.length" class="muted small">本人加的表情：{{ detail.case.original.emoji.join("、") }}</p>
        </template>
      </section>

      <section>
        <h3>冻结的证据 <span class="muted small">材料被删或改过时，重跑读到的是这里的副本</span></h3>
        <p v-if="!detail.sources.length && !detail.pages.length && !detail.memories.length" class="muted small">原来的回答没有引用，也没有读过材料。</p>
        <div v-for="s in detail.sources" :key="s.id" class="piece">
          <button type="button" class="linkish name" :aria-expanded="piece?.key === `source:${s.id}`" @click="show('source', s.id)">{{ s.title }}</button>
          <span class="muted small">{{ s.role === "cited" ? "回答引用了" : "回答时读过" }} · {{ s.whole ? `全文 ${s.lines} 行` : "只留了相关段落" }} · <span :class="{ warn: s.standing !== 'live' }">{{ STANDING[s.standing] }}</span><template v-if="s.changedBeforeFreeze"> · 收题前就改过</template></span>
        </div>
        <div v-for="p in detail.pages" :key="p.id" class="piece">
          <button type="button" class="linkish name" :aria-expanded="piece?.key === `page:${p.id}`" @click="show('page', p.id)">Wiki：{{ p.title }}</button>
          <span class="muted small">{{ p.role === "cited" ? "回答引用了" : "回答时读过" }} · <span :class="{ warn: p.standing !== 'live' }">{{ STANDING[p.standing] }}</span></span>
        </div>
        <div v-for="m in detail.memories" :key="m.id" class="piece">
          <span class="name">记忆：{{ m.content }}</span>
          <span class="muted small">{{ m.role === "cited" ? "回答引用了" : "回答时用到" }} · <span :class="{ warn: m.standing !== 'live' }">{{ m.standing === "live" ? "还在库里" : STANDING[m.standing] }}</span></span>
        </div>
      </section>

      <section>
        <h3>外部查询 <span class="muted small">重跑时不会真的再查，同样的查询给当时的返回</span></h3>
        <p v-if="!outside.length" class="muted small">原来那次没有查过知识库以外的东西{{ detail.case.materials.tape === "none" ? "（也没有留下工具记录）" : "" }}。</p>
        <div v-for="c in outside" :key="c.i" class="piece">
          <button type="button" class="linkish name mono" :aria-expanded="piece?.key === `call:${c.i}`" @click="show('call', String(c.i))">{{ c.t === "command" ? "$ " : "" }}{{ c.name }} {{ c.args }}</button>
          <span class="muted small"><template v-if="turns.length > 1 && c.turn">第 {{ c.turn }} 轮 · </template><span :class="{ warn: c.how === 'lost' }">{{ HOW[c.how] }}</span> · 返回 {{ c.size }} 字<template v-if="c.failed"> · 当时就失败了</template></span>
        </div>
        <button v-if="others.length" type="button" class="fold" :aria-expanded="callsOpen" @click="callsOpen = !callsOpen">另有 {{ others.length }} 次查知识库和写入<span class="muted small">{{ callsOpen ? "收起" : "展开" }}</span></button>
        <template v-if="callsOpen">
          <div v-for="c in others" :key="c.i" class="piece">
            <span class="name mono">{{ c.name }} {{ c.args }}</span>
            <span class="muted small">{{ HOW[c.how] }}</span>
          </div>
        </template>
      </section>

      <section v-if="piece" class="shown">
        <div class="row">
          <strong class="grow">{{ piece.title }}</strong>
          <span v-if="piece.note" class="muted small">{{ piece.note }}</span>
          <button type="button" class="btn ghost sm" @click="piece = null">收起</button>
        </div>
        <pre>{{ piece.text }}</pre>
      </section>
      </template>
    </div>
    <template v-if="detail" #foot>
      <button type="button" class="btn danger sm" @click="remove">删除</button>
      <span class="grow" />
      <span v-if="detail.case.kind !== 'knowledge' && detail.health.health !== 'stable'" class="muted small">{{ HEALTH[detail.health.health] }}</span>
      <button v-if="detail.case.kind !== 'knowledge'" type="button" class="btn primary sm" :disabled="!dirty || saving" @click="save()">保存</button>
    </template>
  </SideSheet>
</template>

<style scoped>
.cs {
  display: grid;
  gap: 14px;
  min-width: 0;
}
.cs p,
.cs ul {
  margin: 0;
}
h2 {
  margin: 0;
  font-size: 17px;
  font-weight: 650;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
}
h3 .small {
  font-weight: 400;
  margin-left: 6px;
}
section {
  display: grid;
  gap: 8px;
  min-width: 0;
}
.meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  align-items: center;
}
.health {
  display: grid;
  gap: 4px;
  justify-items: start;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--panel-2, var(--hover));
  font-size: 13px;
  min-width: 0;
}
.health.frozen {
  background: var(--accent-soft);
}
.health.drifted {
  background: var(--warn-soft);
}
.health ul,
.missing {
  padding-left: 18px;
  overflow-wrap: anywhere;
}
.missing {
  color: var(--warn);
}
.pin {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 14px;
}
.fold {
  display: flex;
  gap: 8px;
  align-items: baseline;
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  font-size: 14px;
  font-weight: 650;
  text-align: left;
  cursor: pointer;
  min-width: 0;
  overflow-wrap: anywhere;
}
.fold .small {
  font-weight: 400;
}
.piece {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.name {
  justify-self: start;
  min-width: 0;
  max-width: 100%;
  text-align: left;
  font-size: 13.5px;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  overflow: hidden;
}
.name.mono {
  font-size: 12.5px;
  word-break: break-all;
}
.expect :deep(.linkish),
.linkish {
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  cursor: pointer;
}
.expect :deep(.linkish:hover),
.linkish:hover {
  text-decoration: underline;
}
.warn {
  color: var(--warn);
}
.ok {
  color: var(--ok);
}
.ink {
  color: var(--ink);
  font-weight: 600;
}
.turns {
  gap: 0;
}
.turns h3 {
  margin-bottom: 4px;
}
.turn {
  display: grid;
  gap: 6px;
  padding: 10px 0;
  border-top: 1px solid var(--line);
  min-width: 0;
}
.turn-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 10px;
  min-width: 0;
}
.turn-q {
  font-size: 14px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.turn-a {
  display: grid;
  gap: 4px;
  min-width: 0;
  padding-left: 10px;
  border-left: 2px solid var(--line);
}
.clip {
  max-height: 9.5em;
  overflow: hidden;
  -webkit-mask-image: linear-gradient(to bottom, #000 60%, transparent);
  mask-image: linear-gradient(to bottom, #000 60%, transparent);
}
.more {
  justify-self: start;
}
.shown {
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
}
.shown pre {
  margin: 0;
  max-height: 46vh;
  overflow: auto;
  font-size: 12.5px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.grow {
  flex: 1 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
}
</style>
