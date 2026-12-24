<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { get, onServerEvent, onServerResync, type Run, type RunEvent } from "../../../api";
import Icon from "../../../ui/Icon.vue";
import { prettyTool } from "../lib/tools";
import { openCitation, state } from "../../../store";

/** `link`: offer the run's full record (off on the run page itself). */
const props = withDefaults(defineProps<{ runId: string; showText?: boolean; open?: boolean; link?: boolean }>(), { showText: true, open: false, link: true });
const emit = defineEmits<{ done: [run: Run]; text: [text: string] }>();
const run = ref<Run | null>(null);
const events = ref<RunEvent[]>([]);
const live = ref("");
const expanded = ref(props.open);
let lastSeq = 0;
type WriteTarget = { kind: "source" | "memory" | "item" | "rule"; id: string } | { kind: "page"; space: string; slug: string };
type RunWrite = { tool: string; label: string; action?: "新建" | "更新" | "更正" | "移动"; space?: string | null; target?: WriteTarget; n?: number };
const writes = ref<RunWrite[]>([]);

async function load() {
  const r = await get<{ run: Run; events: RunEvent[]; writes?: RunWrite[] }>(`/api/runs/${props.runId}?after=0`);
  run.value = r.run;
  events.value = r.events;
  writes.value = r.writes ?? [];
  lastSeq = r.events.at(-1)?.seq ?? 0;
  live.value = "";
  if (["done", "failed", "cancelled"].includes(r.run.status)) emit("done", r.run);
}
watch(() => props.runId, load, { immediate: true });

const off = onServerEvent(async (e) => {
  if (!("runId" in e) || e.runId !== props.runId) return;
  if (e.type === "run") {
    if (["done", "failed", "cancelled"].includes(e.status)) await load();
    else if (run.value) run.value.status = e.status;
  } else if (e.type === "run-event") {
    if (e.event.type === "text-delta") {
      live.value += e.event.data.text;
      emit("text", text.value);
    } else if (e.seq > lastSeq) {
      lastSeq = e.seq;
      events.value.push({ seq: e.seq, at: e.event.at, type: e.event.type, data: e.event.data });
      if (e.event.type === "text") live.value = "";
    }
  }
});
// Back from a hidden tab: a run that was under way is read again whole (its events were missed).
const offResync = onServerResync(() => {
  if (!run.value || ["queued", "running"].includes(run.value.status)) void load();
});
onBeforeUnmount(() => {
  off();
  offResync();
});

type Step = { id: string; title: string; status: string; phase?: string; input?: unknown; output?: string };
/**
 * Tool calls with their latest status, one row per call id. The finishing event usually carries only
 * the output, so the arguments from the start are kept. A call through `omem_call` is named by the
 * tool it ran, with that tool's own arguments.
 */
const steps = computed(() => {
  const map = new Map<string, Step>();
  for (const e of events.value) {
    if (e.type !== "tool") continue;
    const id = e.data.id ?? String(e.seq);
    const prev = map.get(id);
    map.set(id, {
      id,
      title: e.data.title ?? prev?.title ?? "",
      status: e.data.status ?? prev?.status ?? "",
      phase: e.data.phase ?? prev?.phase,
      input: e.data.input ?? prev?.input,
      output: typeof e.data.output === "string" ? e.data.output : prev?.output,
    });
  }
  return [...map.values()];
});
function viaCall(s: Step): { tool: string; args: unknown } | null {
  if (!/omem_call$/.test(s.title) || !s.input || typeof s.input !== "object") return null;
  const raw = s.input as Record<string, unknown>;
  const a = (raw.arguments && typeof raw.arguments === "object" ? raw.arguments : raw) as Record<string, unknown>;
  return typeof a.tool === "string" ? { tool: a.tool, args: a.args ?? {} } : null;
}
function stepLabel(s: Step) {
  const via = viaCall(s);
  return via ? prettyTool(via.tool) : prettyTool(s.title);
}
/** What a step was called with, as readable text; long values are cut so a row stays light. */
function stepArgs(s: Step) {
  const via = viaCall(s);
  let v: unknown = via ? via.args : s.input;
  if (v && typeof v === "object" && !via) {
    const raw = v as Record<string, unknown>;
    if (raw.arguments !== undefined && (raw.server !== undefined || raw.tool !== undefined)) v = raw.arguments;
  }
  if (v === undefined || v === null) return "";
  const text = typeof v === "string" ? v : JSON.stringify(v, null, 2);
  return text.length > 4000 ? `${text.slice(0, 4000)}\n…（共 ${text.length} 字）` : text;
}
const shownStep = ref<string | null>(null);
const statusLines = computed(() => events.value.filter((e) => (e.type === "status" && typeof e.data?.group_id !== "string") || e.type === "check").slice(-3));
/** A light judgement this run went through (要不要细读这批新消息 …): its records answer the owner only (`/api/ai/decision/records`). */
const judgements = computed(() => events.value.filter((e) => e.type === "status" && typeof e.data?.group_id === "string" && typeof e.data?.task === "string"));
const seesDecisions = computed(() => !state.me || state.me.role === "owner");
const text = computed(() => events.value.filter((e) => e.type === "text").map((e) => e.data.text).join("") + live.value);
const running = computed(() => run.value && ["queued", "running"].includes(run.value.status));

// What the run wrote, each opening where it lives (the citation drawer, the item, the rule).
const writeKind: Record<string, string> = { write_file: "工作文件", remember: "记忆", supersede: "记忆", write_page: "页面", upsert_item: "事项", save_rule: "规则" };
/** "新建工作文件：…", "更正记忆：…". */
const writeTitle = (w: RunWrite) => `${writeKind[w.tool] ? `${w.action ?? ""}${writeKind[w.tool]}：` : ""}${w.label}`;
const spaceName = (id: string) => state.spaces.find((s) => s.id === id)?.name ?? id;
function writeLink(w: RunWrite) {
  const t = w.target;
  if (!t) return undefined;
  if (t.kind === "item") return `/items/${t.id}`;
  if (t.kind === "rule") return `/rules?id=${encodeURIComponent(t.id)}`;
  return undefined;
}
function openWrite(w: RunWrite) {
  const t = w.target;
  if (!t || t.kind === "item" || t.kind === "rule") return;
  openCitation(t.kind === "page" ? { kind: "page", space: t.space, slug: t.slug } : t.kind === "source" ? { kind: "source", id: t.id } : { kind: "memory", id: t.id }, true);
}
defineExpose({ text });
</script>

<template>
  <div class="activity">
    <button v-if="steps.length || running" class="summary" :aria-expanded="expanded" @click="expanded = !expanded">
      <span v-if="running" class="spin" aria-hidden="true" />
      <Icon v-else name="check" :size="14" />
      <span class="label">{{ running ? (run?.status === "queued" ? "排队中" : "进行中") : "过程" }} · {{ steps.length }} 步</span>
      <span v-if="running && steps.length" class="muted ellipsis last">{{ stepLabel(steps[steps.length - 1]) }}</span>
      <Icon :name="expanded ? 'down' : 'right'" :size="14" />
    </button>
    <div v-for="j in judgements" :key="j.seq" class="judged small">
      <span class="muted">{{ j.data.text }}</span>
      <router-link v-if="seesDecisions" :to="{ path: '/decisions', query: { runId, group: j.data.group_id } }">看这次判断</router-link>
    </div>
    <div v-if="!running && (writes.length || (link && steps.length))" class="wrote small">
      <template v-if="writes.length">
        <span class="muted">这次写下</span>
        <template v-for="(w, i) in writes" :key="i">
          <router-link v-if="writeLink(w)" :to="writeLink(w)!" class="w">{{ writeTitle(w) }}</router-link>
          <a v-else-if="w.target" href="#" class="w" @click.prevent="openWrite(w)">{{ writeTitle(w) }}</a>
          <span v-else class="w plain" :title="w.tool">{{ prettyTool(w.tool) }}{{ w.label ? `：${w.label}` : "" }}{{ w.n ? ` ×${w.n}` : "" }}</span>
          <span v-if="w.space && w.space !== run?.spaceId" class="muted">（{{ spaceName(w.space) }}）</span>
        </template>
      </template>
      <router-link v-if="link" :to="`/runs/${runId}`" class="muted rec">运行记录</router-link>
    </div>
    <ol v-if="expanded && steps.length" class="steps">
      <li v-for="s in steps" :key="s.id" :class="s.status">
        <button class="step" :aria-expanded="shownStep === s.id" :title="s.title" @click="shownStep = shownStep === s.id ? null : s.id">
          <span class="dot" />
          <span class="ellipsis">{{ stepLabel(s) }}</span>
          <span v-if="viaCall(s)" class="muted via">经 omem_call</span>
          <span v-if="s.phase" class="badge">{{ s.phase === "reviewer" ? "评审" : s.phase === "pre-check" ? "编码前检查" : s.phase === "lookup" ? "查数" : "编码" }}</span>
        </button>
        <div v-if="shownStep === s.id" class="step-detail small">
          <div class="muted">参数</div>
          <pre>{{ stepArgs(s) || "（没有记录参数）" }}</pre>
          <template v-if="s.output">
            <div class="muted">输出</div>
            <pre>{{ s.output }}</pre>
          </template>
        </div>
      </li>
    </ol>
    <div v-if="expanded && statusLines.length" class="status muted small">
      <div v-for="s in statusLines" :key="s.seq">{{ s.data.text ?? (s.type === "check" ? `检查 ${s.data.command}：退出码 ${s.data.code}` : "") }}</div>
    </div>
    <slot :text="text" :run="run" :running="running" />
    <div v-if="run?.status === 'failed'" class="failed"><Icon name="alert" :size="16" /> {{ run.error }}</div>
  </div>
</template>

<style scoped>
.judged {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 10px;
  min-width: 0;
  overflow-wrap: anywhere;
}
/* One column no wider than the place it sits in: a step's long command line is cut with an ellipsis
   instead of widening the list, the answer below it and the page. */
.activity {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
}
.summary {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  border: 1px solid var(--line);
  background: var(--panel);
  border-radius: 999px;
  padding: 3px 12px;
  font-size: 12.5px;
  color: var(--ink-2);
  cursor: pointer;
  justify-self: start;
  max-width: 100%;
}
.wrote {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
  min-width: 0;
}
.wrote .w {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.wrote .plain {
  color: var(--ink-2);
}
.wrote .rec {
  margin-left: auto;
}
.summary:hover {
  background: var(--hover);
}
.summary > * {
  flex: none;
}
.summary > .label {
  white-space: nowrap;
}
.summary > .last {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 260px;
}
.spin {
  width: 12px;
  height: 12px;
  border-radius: 50%;
  border: 2px solid var(--line-strong);
  border-top-color: var(--accent);
  animation: spin 0.8s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
.steps {
  list-style: none;
  margin: 0;
  padding: 4px 0 4px 6px;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 3px;
  font-size: 12.5px;
  color: var(--ink-2);
  border-left: 2px solid var(--line);
  margin-left: 10px;
}
.steps li {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 4px;
  padding-left: 8px;
  min-width: 0;
}
.step {
  display: flex;
  align-items: center;
  gap: 8px;
  /* A set width, not the content's: some browsers size a button by its text whatever min-width says. */
  width: 100%;
  min-width: 0;
  border: 0;
  background: none;
  padding: 0;
  font: inherit;
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.step .ellipsis {
  flex: 0 1 auto;
  min-width: 0;
}
.step:hover .ellipsis {
  color: var(--ink);
}
.step .via {
  flex: none;
  font-size: 11.5px;
}
.step-detail {
  display: grid;
  gap: 2px;
  margin: 0 0 4px 14px;
  min-width: 0;
}
.step-detail pre {
  margin: 0 0 4px;
  padding: 6px 8px;
  max-height: 240px;
  overflow: auto;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: 6px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 12px;
}
.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--line-strong);
  flex: none;
}
.steps li.completed .dot {
  background: var(--ok);
}
.steps li.failed .dot {
  background: var(--danger);
}
.steps li.in_progress .dot,
.steps li.pending .dot {
  background: var(--accent);
}
.status {
  padding-left: 18px;
}
.failed {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  color: var(--danger);
  background: var(--danger-soft);
  border-radius: 8px;
  padding: 10px 12px;
  white-space: pre-wrap;
  font-size: 13px;
}
</style>
