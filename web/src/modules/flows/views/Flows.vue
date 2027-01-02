<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { onBeforeRouteLeave, useRoute, useRouter } from "vue-router";
import { del, get, post, put } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { handedTo, type FlowFile } from "../lib/flow";
import { doneOf, pluginOf, readStages, setFlowKey, stagePluginParts, summarySignal, type FlowCheck, type FlowHooks, type PendingCheck, type PluginNames, type StageSummary, type UnavailableCheck, type UnavailableReference } from "../lib/flow-hooks";
import { editableSpaces, editsTemplates, groupFlows, keepsFlows } from "../lib/team";
import FlowChecks from "../components/FlowChecks.vue";
import FlowCopy from "../components/FlowCopy.vue";
import FlowSource from "../components/FlowSource.vue";
import FlowStageHooks from "../components/FlowStageHooks.vue";
import FlowTabs from "../components/FlowTabs.vue";
import FlowTimes from "../components/FlowTimes.vue";
import Icon from "../../../ui/Icon.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import UiSelect from "../../../ui/UiSelect.vue";
import { state, toast } from "../../../store";
import SectionPick from "../../wiki/components/outline/SectionPick.vue";

/**
 * Flows (docs/v2/loops/flows.md) are made by talking: the owner says how a kind of work goes, the assistant
 * asks what is unclear and drafts a definition (save_flow) the owner enables. This page starts that
 * conversation, lists drafts waiting for 启用, and shows each flow as stages; the YAML is there for
 * whoever wants to read or edit it, folded away.
 */
/** `yours`: theirs to answer; false for one they submitted that waits for the owner (a plugin's job in it). */
type Draft = { askId: string; yours?: boolean; conversationId: string | null; createdAt: string; id: string; name: string; description: string; stages: number; replaces: boolean };
const route = useRoute(), router = useRouter();
const drafts = ref<Draft[]>([]);
/** The YAML of the open flow, shown only when asked for (a new flow written by hand opens with it). */
const showSource = ref(false);
const describe = ref("");
const change = ref("");
const starting = ref(false);
const examples = [
  { label: "需求交付", text: "需求来了先由助手澄清范围、列出要确认的问题，我确认后交给编码 Agent 改，改完它自己跑测试并评审；我看过再推送，推送以后部署预发，由助手按验收点在预发上逐条验，结果给我签字。" },
  { label: "每周周报", text: "每周五下午，助手先把这周我参与的事项、提交和会议整理成周报草稿，我改完点头，它再发到团队群。" },
  { label: "线上问题排查", text: "有人报线上问题时，助手先查日志和最近的发布，给出可能的原因和证据；要改代码的话先问我，我同意后交办去修，修完我来确认关单。" },
];
/** What the assistant is asked: the owner's words, and how to go about it. */
function draftPrompt(words: string) {
  return `帮我建一个流程：\n\n${words.trim()}\n\n先弄清楚：分几段、每段做什么、谁来做（我自己、你的一次运行、交办编码、只是等别人）、哪一段开始前要先问我、每段做到什么算完、做完要不要一轮一轮重复。拿不准的先问我，问清楚了再用 save_flow 起草给我确认。${ownerOnly.value && spaces.value.length ? `这份流程归空间「${homeName.value}」，定义里写上 space: ${home.value}。` : ""}`;
}
async function startConversation(text: string) {
  if (!text.trim() || starting.value) return;
  starting.value = true;
  try {
    const r = await post<{ conversationId: string }>("/api/ask", { text, space: state.space });
    await router.push(`/ask/${r.conversationId}`);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    starting.value = false;
  }
}
async function changeWithAssistant() {
  if (!selected.value || !change.value.trim()) return;
  await startConversation(`我想改流程「${title.value}」（id: ${selected.value}）：\n\n${change.value.trim()}\n\n现在的定义：\n\n\`\`\`yaml\n${original.value}\n\`\`\`\n\n拿不准的先问我，改好后用 save_flow 起草新版本给我确认（id 保持 ${selected.value}）。`);
}
async function answerDraft(d: Draft, choice: 0 | 1) {
  try {
    await post(`/api/asks/${d.askId}/answer`, { choice });
    toast(choice === 0 ? `已启用「${d.name}」` : "已放弃这份草稿", "ok");
    await load();
  } catch (e) {
    toast((e as Error).message, "error");
  }
}

/** 他能改流程的空间；不是主人的，新的流程归其中一个。 */
const spaces = computed(editableSpaces);
const templates = computed(editsTemplates);
const home = computed(() => (spaces.value.find((s) => s.id === state.space) ?? spaces.value[0])?.id ?? "");
const spaceName = (id: string) => state.spaces.find((s) => s.id === id)?.name ?? id;
const homeName = computed(() => spaceName(home.value));
type Step = { id: string; tiers?: string[]; name: string; carrier: string; gate: string; done: string; when: string; needs: string[]; ai?: string; time?: string; budget?: string };
type Reading = { ok: boolean; id?: string; name?: string; description?: string; problem?: string; stages?: Step[]; repeatDescription?: string; unavailableReferences?: UnavailableReference[]; unavailableChecks?: UnavailableCheck[]; /** Reads well, but is not theirs to save: why. */ refused?: string | null; space?: string | null; section?: string | null; hints?: string[]; levels?: { id: string; label: string }[] };
const template = `# id 用小写字母、数字和连字符；保存后保持不变。
id: my-flow
name: 我的流程
description: 整理材料后由我确认。
stages:
  - id: collect
    name: 整理
    note: 核对事项材料，整理结论并附依据。
    by: { run: {} }
  - id: check
    name: 确认
    # 不填 needs 时，等待上一段完成。
    by: owner
    gate: confirm
`;
type Listed = FlowFile & { checks?: FlowCheck[]; pendingCheckScopes?: PendingCheck[]; unavailableChecks?: UnavailableCheck[]; stageSummaries?: StageSummary[] };
const files = ref<Listed[]>([]), loading = ref(true), error = ref(""), busy = ref(false);
/** What plugins offer flows (signals, jobs, checks), and their names for grouping. */
const hooks = ref<FlowHooks>({ signals: [], runners: [], gates: [] }), names = ref<PluginNames>({});
/** Not the owner: a definition with a plugin's job waits for the owner's approval (it runs code without anyone watching). */
const ownerOnly = computed(() => !!state.me && state.me.role !== "owner");
/** The stages as written, for the pickers; the step whose pickers are open. */
const rawStages = computed(() => new Map(readStages(raw.value).map((s) => [s.id, s])));
const tuning = ref<string | null>(null);
/** The version with a plugin's job just submitted: it waits for 启用 on its card. */
const submitted = ref<{ askId: string; name: string } | null>(null);
/**
 * A step's plugin parts, said on the step itself even when its pickers are closed: the signal it waits
 * for by name (a job is already said by the carrier line), and what no plugin offers now. The saved
 * flow's stage summaries say which signal; while the text is being changed, the text being changed does.
 */
const summaries = computed(() => new Map((!changed.value ? current.value?.stageSummaries ?? [] : []).map((s) => [s.id, s])));
const unavailable = computed(() => (reading.value?.ok ? reading.value.unavailableReferences ?? [] : shown.value?.unavailableReferences ?? []));
function pluginNote(id: string) {
  let signal = summarySignal(summaries.value.get(id));
  if (changed.value) {
    const s = rawStages.value.get(id), d = s && doneOf(s);
    signal = d?.kind === "signal" && pluginOf(d.id) ? { id: d.id, name: hooks.value.signals.find((x) => x.id === d.id)?.name ?? d.id } : null;
  }
  const parts = stagePluginParts(id, signal, unavailable.value);
  if (!parts) return null;
  return { text: parts.signal ? `等插件的信号：${parts.signal}` : "", gone: parts.gone.map((g) => ({ id: g.id, words: g.kind === "runner" ? "轮到它时会卡住等你处理" : "你可以手动完成这一段" })) };
}
const current = computed(() => files.value.find((f) => f.id === selected.value));
const groups = computed(() => groupFlows(files.value, spaceName));
/** The server checks permission for the original scope as well as the new one. */
const editable = computed(() => !current.value || current.value.canEdit !== false);
const copying = ref(false);
async function copied(r: { id: string; ask?: string }) {
  copying.value = false;
  toast(r.ask ? "已提交：里面有交给插件执行的阶段，主人批准以后才会有这一份" : "复制好了", "ok");
  await load();
  const made = files.value.find((f) => f.id === r.id);
  if (made) await open(made);
}
const editing = ref(false), selected = ref<string | null>(null), raw = ref(""), original = ref("");
/** `reading` is the answer for the text as it is now; `shown` is the last one that parsed, kept on screen while the owner types. */
const reading = ref<Reading | null>(null), shown = ref<Reading | null>(null), validating = ref(false);
let validationSeq = 0, listSeq = 0, timer: ReturnType<typeof setTimeout> | undefined;
const changed = computed(() => raw.value !== original.value);
const renamed = computed(() => !!selected.value && !!reading.value?.ok && reading.value.id !== selected.value);
const valid = computed(() => !validating.value && !!reading.value?.ok && !renamed.value && !reading.value.refused);
/**
 * The server's word on a capability no plugin offers now, said as what to do. Only a job or signal newly
 * written into a stage (or given other parameters) is refused: what was saved stays as it was.
 */
const problemWords = computed(() => {
  const p = reading.value?.problem ?? "", m = /未注册流程能力 (\S+)/.exec(p);
  return m ? `新用到的 ${m[1]} 现在没有插件提供（插件停用或卸载了）。要保存，先启用那个插件，或把这一段换回原来的写法。` : p;
});
const steps = computed(() => shown.value);
const title = computed(() => shown.value?.name ?? files.value.find((f) => f.id === selected.value)?.definition?.name ?? selected.value ?? "新流程");
const status = computed(() => validating.value ? "正在核对…" : submitted.value ? ownerOnly.value ? "已提交，等主人批准" : "已提交，等你启用" : !selected.value ? "还没保存" : changed.value ? "有没保存的修改" : "已保存");

async function load() {
  const request = ++listSeq;
  loading.value = true;
  try {
    const result = await get<{ flows: Listed[]; drafts?: Draft[] } & Partial<FlowHooks>>("/api/flows");
    if (request === listSeq) {
      files.value = result.flows; drafts.value = result.drafts ?? []; error.value = "";
      hooks.value = { signals: result.signals ?? [], runners: result.runners ?? [], gates: result.gates ?? [] };
      // Enabled on its card (here, in 等我的, or in a chat): what is open is now what is saved.
      const same = editing.value && result.flows.find((f) => f.raw.trimEnd() === raw.value.trimEnd() && (f.id === selected.value || !selected.value && f.id === reading.value?.id));
      if (same && changed.value) { selected.value = same.id; original.value = raw.value; }
      if (submitted.value && !drafts.value.some((d) => d.askId === submitted.value!.askId)) submitted.value = null;
    }
  }
  catch (e) { if (request === listSeq) error.value = (e as Error).message; }
  finally { if (request === listSeq) loading.value = false; }
}
watch(raw, () => {
  clearTimeout(timer);
  const request = ++validationSeq, yaml = raw.value;
  validating.value = true;
  timer = setTimeout(async () => {
    // Not theirs to change: only read, which needs no right to edit any.
    try { const result = editable.value ? await post<Reading>("/api/flows/validate", { yaml }) : await get<Reading>(`/api/flows/${encodeURIComponent(selected.value!)}/reading`); if (request === validationSeq) { reading.value = result; if (result.ok) shown.value = result; } }
    catch (e) { if (request === validationSeq) reading.value = { ok: false, problem: (e as Error).message }; }
    finally { if (request === validationSeq) validating.value = false; }
  }, 350);
});
/** Gates of the open definition the owner agreed to stop being asked at, by stage id. */
const grants = computed(() => new Map((files.value.find((f) => f.id === selected.value)?.grants ?? []).map((g) => [g.stage, g.grantedAt])));
async function askAgain(stage: Step) {
  if (!selected.value || busy.value) return;
  busy.value = true;
  try { await del(`/api/flows/${encodeURIComponent(selected.value)}/gates/${encodeURIComponent(stage.id)}`); await load(); }
  catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
/** What a definition in the list comes to, in a few words. */
function summary(f: FlowFile) {
  const stages = f.definition?.stages ?? [];
  const you = f.definition?.space ? "事项主人" : "你", yours = stages.filter((s) => s.by === "owner").length, asked = stages.filter((s) => s.gate === "confirm" && s.by !== "owner").length;
  // Stages handed to a named person, and starts someone named lets through.
  const handed = stages.filter((s) => !!handedTo(s)).length, gatedBy = stages.filter((s) => typeof s.gate === "object").length;
  return [`${stages.length} 段`, yours ? `${yours} 段${you}来做` : "", handed ? `${handed} 段交给指定的人` : "", asked ? `${asked} 段开始前先问${you}` : "", gatedBy ? `${gatedBy} 段开始前问指定的人` : ""].filter(Boolean).join(" · ");
}
/** The stages a step waits for, said only when it is not simply "the one before". */
function waits(s: Step, i: number) {
  const all = steps.value?.stages ?? [];
  if (!i || s.needs.length === 1 && s.needs[0] === all[i - 1]?.id) return "";
  return s.needs.length ? `等「${s.needs.map((id) => all.find((n) => n.id === id)?.name ?? id).join("」「")}」做完` : "不用等前面的阶段，可以同时进行";
}
const canLeave = () => !changed.value || confirmDialog("放弃没保存的修改", { message: "切换后，这次修改不会保存。", okText: "放弃修改", danger: true });
/** Open a flow, or (none given) a new one written by hand. */
async function open(file?: FlowFile) {
  if (busy.value || !await canLeave()) return;
  const next = file?.raw ?? (templates.value ? template : setFlowKey(template, "space", home.value));
  copying.value = false;
  if (next !== raw.value) reading.value = shown.value = null;
  selected.value = file?.id ?? null;
  original.value = file?.raw ?? "";
  raw.value = next;
  editing.value = true; error.value = ""; change.value = "";
  showSource.value = !file;
}
/** Back to starting a new flow with the assistant. */
async function startNew() {
  if (busy.value || !await canLeave()) return;
  editing.value = false; selected.value = null; original.value = raw.value = ""; reading.value = shown.value = null; error.value = "";
}
async function save() {
  if (!valid.value || !changed.value || busy.value) return;
  const id = reading.value!.id!, yaml = raw.value;
  if (!selected.value && files.value.some((f) => f.id === id)) { error.value = "这个 id 已经有一份流程在用：换一个 id，或在左边打开那一份来改。"; return; }
  busy.value = true;
  try {
    const r = await put<{ askId?: string }>(`/api/flows/${encodeURIComponent(id)}`, { yaml });
    error.value = "";
    if (r.askId) {
      // Not saved yet: a version with a plugin's job waits for 启用 on its card. The text stays as typed.
      submitted.value = { askId: r.askId, name: reading.value?.name ?? id };
    } else { selected.value = id; original.value = yaml; submitted.value = null; }
    await load();
  }
  catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
/** Names of the plugins, for “插件 · 本机阶段示例”; only the owner may list them, the ids stand in otherwise. */
onMounted(() => void get<{ id: string; name: string }[]>("/api/plugins").then((list) => { names.value = Object.fromEntries(list.map((p) => [p.id, p.name])); }).catch(() => {}));
async function remove() {
  const id = selected.value;
  if (!id || busy.value || !await confirmDialog(`删除「${title.value}」`, { message: "已经按它在走的事项不受影响，各自带着开始时的那一份。删除后不能再用它开始新的。", danger: true, okText: "删除" })) return;
  busy.value = true;
  try { await del(`/api/flows/${encodeURIComponent(id)}`); editing.value = false; original.value = raw.value = ""; selected.value = null; await load(); }
  catch (e) { error.value = (e as Error).message; }
  finally { busy.value = false; }
}
/** `?flow=`: opened at one flow, from the card that asks to start it. */
onMounted(async () => {
  await load();
  const asked = files.value.find((f) => f.id === route.query.flow);
  if (asked) await open(asked);
});
/** Reading only: someone who may change none sees how each goes, nothing to make one with. */
const keeper = computed(keepsFlows);
onBeforeRouteLeave(() => busy.value ? false : canLeave());
function beforeUnload(e: BeforeUnloadEvent) { if (changed.value) e.preventDefault(); }
window.addEventListener("beforeunload", beforeUnload);
onBeforeUnmount(() => { ++validationSeq; ++listSeq; clearTimeout(timer); window.removeEventListener("beforeunload", beforeUnload); });
</script>

<template>
  <div class="flows">
    <aside class="list-col">
      <div class="head row">
        <FlowTabs />
      </div>
      <div class="items">
        <Skeleton v-if="loading" :rows="4" />
        <template v-else>
          <button v-if="keeper" class="li new" :class="{ on: !editing }" type="button" :disabled="busy" @click="startNew"><Icon name="sparkles" :size="15" />和助理一起建一个流程</button>
          <template v-if="drafts.length">
            <div class="group">等你确认的草稿</div>
            <div v-for="d in drafts" :key="d.askId" class="li draft">
              <div class="grow">
                <div class="row"><strong class="ellipsis">{{ d.name }}</strong><span class="badge warn">草稿</span></div>
                <div class="muted small">{{ d.stages }} 段<template v-if="d.replaces"> · 会替换现有的同名流程</template></div>
                <div v-if="d.yours === false" class="muted small">有交给插件执行的阶段，等主人批准</div>
                <div v-else class="row draft-actions">
                  <button class="btn primary sm" type="button" @click="answerDraft(d, 0)">启用</button>
                  <button class="btn ghost sm" type="button" @click="answerDraft(d, 1)">不用</button>
                  <router-link v-if="d.conversationId" :to="`/ask/${d.conversationId}`" class="btn ghost sm">看对话</router-link>
                </div>
              </div>
            </div>
          </template>
          <template v-for="g in groups" :key="g.title">
            <div class="group">{{ g.title }}</div>
            <div v-for="f in g.files" :key="f.id" class="li" :class="{ on: editing && selected === f.id }">
              <button class="grow pick" type="button" :disabled="busy" @click="open(f)">
                <div class="row"><strong class="ellipsis">{{ f.definition?.name ?? f.id }}</strong><span v-if="f.hints?.length" class="badge warn" :title="f.hints.join('\n')">要看一下</span></div>
                <div v-if="f.definition?.description" class="muted small clamp">{{ f.definition.description }}</div>
                <div v-if="f.definition" class="muted small">{{ summary(f) }}</div>
                <div v-if="f.problem" class="err small clamp">这份定义读不了：{{ f.problem }}</div>
              </button>
            </div>
          </template>
          <p v-if="!files.length && !error" class="muted small hint">还没有流程。</p>
          <p v-if="error && !editing" class="err small hint" role="alert">{{ error }} <button class="btn ghost sm" @click="load">重试</button></p>
        </template>
      </div>
    </aside>

    <main class="detail">
      <p v-if="!editing && !keeper" class="muted start">选一份，看它怎么走。</p>
      <div v-else-if="!editing" class="start">
        <h2>和助理一起定一个流程</h2>
        <p class="lead">流程是一类事的固定做法：分几段，轮到谁就交给谁，要你拍板的地方停下来等你。讲讲这类事你平时怎么做，助理会问清楚拿不准的地方，起草好发给你确认，你点“启用”才生效。</p>
        <ol class="asks-list">
          <li><strong>从哪开始</strong><span class="muted">什么时候用这个流程：来了一个需求、每周五、有人报问题……</span></li>
          <li><strong>分几步，每步做什么</strong><span class="muted">按顺序说就行，不用想格式。</span></li>
          <li><strong>每步谁来做</strong><span class="muted">你自己、助手跑一次、交给编码 Agent、还是只是等别人。</span></li>
          <li><strong>哪里要你拍板</strong><span class="muted">开始前要先问你的、做完要你点头的。</span></li>
          <li><strong>做到什么算完</strong><span class="muted">推到远端、合进主分支、你确认，或一句话说清楚。</span></li>
        </ol>
        <label class="field">
          <span>这类事怎么做</span>
          <textarea v-model="describe" class="textarea" rows="6" placeholder="例如：需求来了先由助手澄清范围，我确认后交给编码 Agent 改，改完自己跑测试；我看过再推送，推送以后部署预发并逐条验收，结果给我签字。" />
        </label>
        <div class="row wrap examples">
          <span class="muted small">照着改：</span>
          <button v-for="x in examples" :key="x.label" type="button" class="btn ghost sm" @click="describe = x.text">{{ x.label }}</button>
        </div>
        <div class="row wrap">
          <button class="btn primary" :disabled="!describe.trim() || starting" @click="startConversation(draftPrompt(describe))"><Icon name="chat" :size="15" />交给助理起草</button>
          <span class="muted small">会打开一段对话，助理问清楚后把草稿发给你；草稿也会出现在左边。</span>
        </div>
        <p class="muted small manual">熟悉定义格式的话，也可以<button type="button" class="link" :disabled="busy" @click="open()">自己写定义（YAML）</button>。</p>
      </div>

      <div v-else class="page">
        <header class="dh row">
          <strong class="title ellipsis">{{ title }}</strong>
          <span v-if="changed || !selected" class="muted small" role="status">{{ status }}</span>
          <button v-if="changed || !selected" class="btn primary sm" :disabled="!valid || !changed || busy" @click="save">保存</button>
          <button v-if="selected && current?.definition && !current.definition.space && spaces.length" class="btn ghost sm" :disabled="busy || changed" :aria-expanded="copying" @click="copying = !copying"><Icon name="copy" :size="14" />复制一份给团队</button>
          <button v-if="selected && editable" class="btn ghost sm danger" :disabled="busy" @click="remove"><Icon name="trash" :size="14" />删除</button>
        </header>
        <FlowCopy v-if="copying && selected" :from="selected" :name="title" :taken="files.map((f) => f.id)" @copied="copied" @cancel="copying = false" />
        <div v-if="editable && spaces.length && !reading?.problem" class="row wrap home">
          <span class="small">归哪里管</span>
          <UiSelect :model-value="shown?.space ?? ''" size="sm" width="200px" aria-label="归哪里管" :disabled="busy" :options="[...(templates ? [{ value: '', label: '通用流程' }] : []), ...spaces.map((s) => ({ value: s.id, label: s.name }))]" @change="(v) => (raw = setFlowKey(raw, 'space', v || undefined))" />
          <span class="muted small">{{ shown?.space ? `${spaceName(shown.space)}里有“改流程”权限的人能改，只用于这个空间和下属仓库` : "各空间都能用，需要“改通用流程”权限才能改" }}</span>
        </div>
        <p v-else-if="!editable" class="muted small">{{ current?.definition?.space ? `这份流程归「${spaceName(current.definition.space)}」，需要该空间的“改流程”权限。` : `这是通用流程，需要“改通用流程”权限。${spaces.length ? "想按自己团队的做法改，复制一份。" : ""}` }}</p>
        <SectionPick v-if="!reading?.problem && (editable || shown?.section)" :model-value="shown?.section" of="这份流程" :disabled="busy || !editable" @update:model-value="v => (raw = setFlowKey(raw, 'section', v || undefined))" />
        <FlowSource v-if="selected && current?.definition?.from" :id="selected" />
        <ul v-if="shown?.hints?.length" class="hints small"><li v-for="h in shown.hints" :key="h">{{ h }}。</li></ul>
        <p v-if="shown?.description" class="muted desc">{{ shown.description }}</p>
        <p v-if="error" class="err small" role="alert">{{ error }}</p>
        <div v-if="submitted" class="submitted" role="status">
          <p><strong>{{ ownerOnly ? "已提交，等主人批准才生效" : "已提交，等你启用才生效" }}</strong></p>
          <p v-if="ownerOnly" class="small">这一版有交给插件执行的阶段，主人在确认卡上批准以后才保存；在那之前，现在这份照常用。</p>
          <p v-else class="small">这一版有交给插件执行的阶段，要在确认卡上点“启用”才保存；在那之前，现在这份照常用。确认卡也在左边的草稿和工作页的“需要你处理”里。</p>
          <div v-if="!ownerOnly" class="row wrap">
            <template v-if="drafts.find((d) => d.askId === submitted!.askId)">
              <button class="btn primary sm" type="button" @click="answerDraft(drafts.find((d) => d.askId === submitted!.askId)!, 0)">启用</button>
              <button class="btn ghost sm" type="button" @click="answerDraft(drafts.find((d) => d.askId === submitted!.askId)!, 1)">不用</button>
            </template>
            <router-link to="/" class="btn ghost sm">去“需要你处理”</router-link>
          </div>
        </div>

        <div class="panes" :class="{ single: !showSource }">
          <section class="reading" aria-live="polite">
            <h3>它会怎么走</h3>
            <p v-if="reading?.problem" class="err small">{{ problemWords }}</p>
            <p v-else-if="editable && reading?.refused" class="err small">{{ reading.refused }}。</p>
            <p v-else-if="renamed" class="err small">改已有的流程时 id 要保持 {{ selected }}。要另存一份，点左上的 ＋ 新建。</p>
            <Skeleton v-if="!steps && validating" variant="text" :rows="5" />
            <ol v-else-if="steps?.stages" class="steps" :class="{ stale: !!shown && (!!reading?.problem || validating) }">
              <li v-for="(s, i) in steps.stages" :key="s.id">
                <span class="step-no">{{ i + 1 }}</span>
                <div class="step">
                  <div class="step-head"><strong>{{ s.name }}</strong><span class="muted">{{ s.carrier }}</span></div>
                  <div class="muted">{{ s.gate }}，{{ s.done }}。</div>
                  <div v-if="s.when" class="muted">{{ s.when }}</div>
                  <div v-if="s.tiers" class="muted">只有{{ s.tiers.join("、") }}才有这一段</div>
                  <div v-if="s.ai || s.time || s.budget" class="muted">{{ [s.ai, s.time, s.budget].filter(Boolean).join("；") }}</div>
                  <div v-if="waits(s, i)" class="muted">{{ waits(s, i) }}</div>
                  <div v-if="grants.has(s.id)" class="granted">你连着同意过，现在轮到它就直接开始。<button type="button" class="link" :disabled="busy" @click="askAgain(s)">改回每次问我</button></div>
                  <div v-if="pluginNote(s.id)" class="plugin-note">
                    <span v-if="pluginNote(s.id)!.text">{{ pluginNote(s.id)!.text }}</span>
                    <span v-for="g in pluginNote(s.id)!.gone" :key="g.id" class="gone"><span class="badge warn">插件停用了</span> <span class="mono">{{ g.id }}</span>：{{ g.words }}</span>
                  </div>
                  <button v-if="editable && rawStages.has(s.id)" type="button" class="link tune" :aria-expanded="tuning === s.id" :disabled="busy" @click="tuning = tuning === s.id ? null : s.id">{{ tuning === s.id ? "收起" : "改谁来做、怎么算完、哪几级才有" }}</button>
                  <FlowStageHooks v-if="tuning === s.id && rawStages.has(s.id)" v-model:raw="raw" :stage="rawStages.get(s.id)!" :hooks="hooks" :names="names" :unavailable="unavailable.filter((u) => u.stage === s.id)" :disabled="busy" :owner-only="ownerOnly" :you="shown?.space ? '事项主人' : undefined" :levels="steps?.levels" :problem="reading?.problem" />
                </div>
              </li>
            </ol>
            <p v-if="shown?.repeatDescription && !reading?.problem" class="small note">一轮一轮转：{{ shown.repeatDescription }}。</p>
            <p v-if="shown?.stages && !reading?.problem" class="muted small note">没有人参与的情况下连着自己开始了几段，下一段会先问你一声；这个数在 设置 → 推进工作 → 自动推进 里改。</p>
            <FlowTimes v-if="selected && current?.definition && !changed" :id="selected" />
            <button v-if="!showSource" type="button" class="btn ghost sm source-toggle" @click="showSource = true"><Icon name="code" :size="14" />查看定义（YAML）</button>
          </section>

          <section v-if="showSource" class="source">
            <div class="row"><span class="muted small">定义（YAML）</span><span class="spacer" /><button v-if="selected" type="button" class="btn ghost sm" @click="showSource = false">收起</button></div>
            <label class="field"><span class="sr-only">定义（YAML）</span><textarea v-model="raw" class="textarea" spellcheck="false" rows="24" :disabled="busy" :readonly="!editable" maxlength="60000" /></label>
            <details class="guide">
              <summary>每一段可以写什么</summary>
              <dl>
                <dt><code>by</code></dt>
                <dd>谁来做：<code>owner</code> 你来做；<code>{ person: 小王 }</code> 交给某个人做（写 omem 成员的名字或 id，<code>item-owner</code> 是事项主人；轮到时卡片发给 ta，ta 说做完了才往下走，你也可以替 ta 点）；<code>wait</code> 只等进展；<code>{ run: {} }</code> 交给助手的一次运行（可写 <code>agent</code>、<code>skill</code>）；<code>{ object: code-work }</code> 或 <code>design</code> 跟着编码交办或方案走；装了插件以后还能跟着它的对象走，写 <code>{ object: "插件:类型" }</code>（比如 <code>"github:pull-request"</code>），在事项页的“外部状态”里挂上链接；<code>{ role: qa }</code> 是团队跟踪设置里的角色，换人只改那一处；插件能执行的阶段写 <code>{ runner: "插件:id", with: {…} }</code>，配 <code>budget: { minutes }</code> 作时限，要你点“启用”才生效。</dd>
                <dt><code>gate</code></dt>
                <dd><code>confirm</code> 开始前先问你；<code>{ person: 小林 }</code> 开始前问小林，ta 点了才开始，也可以写 <code>{ role: qa }</code>；不写就轮到自己开始。点到的人要能读到那件事项，读不到的流程开始不了。</dd>
                <dt><code>done</code></dt>
                <dd>做到什么算完：<code>confirm</code> 要你点头；<code>{ signal: git.pushed }</code> 改动推到远端就算（<code>git.merged</code> 是合进目标分支，只用在你来做、交给某个人或只等的阶段）；插件的信号写 <code>{ signal: "插件:id", with: {…} }</code>，同样只用在这几种阶段；<code>{ object: "插件:类型", status: merged }</code> 是这件事挂着的那个外部对象到了这个状态就算；也可以写一句话；不写就按“谁来做”默认。</dd>
                <dt><code>needs</code></dt>
                <dd>要等哪些阶段做完，写它们的 id；不写就等上一段，<code>[]</code> 是不用等。</dd>
                <dt><code>when</code></dt>
                <dd>一句话，说明什么情况下才需要这一段；不符合时跳过。</dd>
                <dt><code>tiers</code></dt>
                <dd>哪几级的事才有这一段，写级别编号：<code>tiers: [normal, project]</code>。级别在团队跟踪的设置里定；没定级的事没有这一段，定了级再补上。至少要有一段不写。</dd>
                <dt><code>fixed</code></dt>
                <dd><code>true</code> 是必须有的一段：在事项上改步骤时，只有空间的管理者能去掉它、改它的关卡，它也不会变成直接开始。</dd>
                <dt><code>space</code></dt>
                <dd>写在最外层：归哪个空间，那里的管理者能改，只能用在它和它下面的仓库。</dd>
                <dt><code>section</code></dt>
                <dd>写在最外层：每一段开头列的材料，先从 Wiki 的哪一栏里挑，写成 <code>空间/栏目 id</code>，在上面“先看栏目”里选就行。</dd>
                <dt><code>ai</code></dt>
                <dd>这一段的运行用哪一档模型：<code>strong</code> 好的、<code>standard</code> 中档、<code>cheap</code> 省的（各用哪个模型在 设置 → 后端与模型 → 默认 AI 与档位 里配）。加 <code>escalate: { to: strong, max: 2 }</code>，交不出结果或拿不准时换那一档重做，每轮最多 2 次。</dd>
                <dt><code>at</code>、<code>window</code></dt>
                <dd><code>at: "10:00"</code> 这一轮里不早于这个时刻开始；<code>window: "01:00-06:00"</code> 只在这个时间段里开始，可以跨午夜。</dd>
                <dt><code>budget</code></dt>
                <dd><code>{ minutes: 240 }</code> 这一段每轮最多跑这么久，到了就停下来等你。逐个去试的阶段还可以写 <code>trials: 8</code>，每轮最多试这么多个，没试完的留到下一轮。</dd>
                <dt>研究</dt>
                <dd>给一个项目找问题和改进点时用（内置的 <code>study</code> 是一份完整的例子）：定方向的阶段写 <code>tools: [propose_directions]</code>，提出的方向由你选；试验的阶段写 <code>by: { object: trials }</code>（可写 <code>agent</code>、<code>skill</code>），按选定的方向一个一个去试，每个记一条结果；小结的阶段写 <code>tools: [read_ledger, record_finding, close_direction]</code>，把试验归并成发现；再加一段 <code>by: { object: fixes }</code>（可写 <code>budget: { fixes: 2 }</code>），方向允许改代码时把这一轮新发现的缺陷逐条交办去改，改完重跑当初失败的试验。结果都在事项页的“研究记录”里。</dd>
                <dt><code>repeat</code></dt>
                <dd>写在最外层，不在某一段里：<code>{ from: 某一段的 id, every: manual }</code>。做完以后从那一段起可以再来一轮；<code>manual</code> 你点了才开始，<code>[tue, fri]</code> 每周二、周五，<code>day</code> 每天，<code>done</code> 做完接着来。会自己开始的还可以写 <code>auto: 5</code>：接连自己开了 5 轮才先问你，不写就按 设置 → 推进 里的段数算。</dd>
                <dt><code>note</code></dt>
                <dd>这一段要做什么，写给做的人看。</dd>
              </dl>
            </details>
          </section>
        </div>

        <FlowChecks v-if="current?.definition && (hooks.gates.length || current.checks?.length)" :flow-id="current.id" :stages="current.definition.stages.map((s) => ({ id: s.id, name: s.name }))" :gates="hooks.gates" :checks="current.checks ?? []" :pending="current.pendingCheckScopes ?? []" :unavailable="current.unavailableChecks ?? []" :names="names" :editable="!ownerOnly" @saved="(c) => (current!.checks = c)" />

        <section v-if="selected && editable" class="change">
          <label class="field">
            <span>想怎么改，跟助理说</span>
            <textarea v-model="change" class="textarea" rows="2" placeholder="例如：编码前加一段“出方案”，方案要我确认；预发验收改成每段都先问我。" />
          </label>
          <div class="row"><button class="btn sm" :disabled="!change.trim() || starting" @click="changeWithAssistant"><Icon name="chat" :size="14" />让助理改</button><span class="muted small">它起草新版本发给你确认，确认前现在这份照常用。</span></div>
        </section>
      </div>
    </main>
  </div>
</template>

<style scoped>
/* The same shape as the rules page: a list on the left, what is picked on the right. */
.flows { display: flex; height: 100%; overflow-wrap: anywhere; }
.list-col { width: 300px; flex: none; border-right: 1px solid var(--line); display: flex; flex-direction: column; min-height: 0; }
.head { padding: 12px; border-bottom: 1px solid var(--line); gap: 8px; }
.items { overflow-y: auto; padding: 6px; flex: 1; }
.hint { padding: 6px 10px; }
.li { display: flex; align-items: flex-start; gap: 8px; padding: 8px 10px; border-radius: 8px; }
.li:hover { background: var(--hover); }
.li.on { background: var(--accent-soft); }
.pick { border: 0; background: none; text-align: left; color: var(--ink); cursor: pointer; padding: 0; min-width: 0; font: inherit; display: grid; gap: 2px; }
.pick:disabled { cursor: default; }
.grow { flex: 1; min-width: 0; }
.clamp { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.err { color: var(--danger); margin: 0; }

.detail { flex: 1; min-width: 0; overflow-y: auto; }
.page { max-width: 1080px; padding: 16px 24px 40px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
.dh { gap: 10px; flex-wrap: wrap; }
.title { flex: 1; min-width: 160px; font-size: 16px; font-weight: 600; }

.panes { display: grid; grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); gap: 28px; align-items: start; }
.panes.single { grid-template-columns: minmax(0, 1fr); max-width: 680px; }
.source-toggle { justify-self: start; }
.desc { margin: -6px 0 0; line-height: 1.6; }
.change { display: grid; gap: 8px; max-width: 680px; padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); }
.change .row { gap: 10px; flex-wrap: wrap; }
.field { display: grid; gap: 6px; }
.field > span { font-size: 12.5px; color: var(--ink-2); }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
.li.new { width: 100%; border: 0; background: none; font: inherit; color: var(--ink); cursor: pointer; align-items: center; gap: 8px; font-weight: 550; }
.li.new:disabled { cursor: default; }
.group { font-size: 11px; color: var(--muted); padding: 12px 10px 4px; letter-spacing: 0.04em; }
.draft-actions { gap: 4px; margin-top: 6px; flex-wrap: wrap; }
.start { max-width: 680px; margin: 36px auto; padding: 0 24px 40px; display: grid; gap: 16px; }
.start h2 { margin: 0; font-family: var(--serif); font-size: 24px; }
.start .lead { margin: 0; line-height: 1.75; color: var(--ink-2); }
.asks-list { margin: 0; padding: 0 0 0 20px; display: grid; gap: 6px; line-height: 1.6; font-size: 13.5px; }
.asks-list li { padding-left: 4px; }
.asks-list strong { margin-right: 8px; font-weight: 600; }
.examples { gap: 6px; }
.start .row { gap: 10px; }
.manual { margin: 0; }
.link { padding: 0; border: 0; background: none; color: var(--accent); cursor: pointer; font: inherit; }
.panes > * { min-width: 0; display: grid; gap: 10px; }
.reading h3 { margin: 0; font-size: 12.5px; font-weight: 400; color: var(--ink-2); }

/* The stages as a numbered list down a hairline: name and who does it, then how it starts and what ends it. */
.steps { margin: 0; padding: 0; list-style: none; display: grid; font-size: 13px; line-height: 1.6; }
.steps.stale .step-no, .steps.stale .step > :not(.hooks):not(.tune) { opacity: 0.55; }
.plugin-note { display: flex; flex-wrap: wrap; gap: 2px 8px; font-size: 12.5px; color: var(--ink-2); }
.plugin-note .gone { color: var(--warn); }
.plugin-note .mono { font-family: var(--mono); font-size: 12px; }
.tune { justify-self: start; font-size: 12.5px; color: var(--muted); }
.tune:hover { color: var(--ink); text-decoration: underline; }
.submitted { display: grid; gap: 8px; max-width: 680px; padding: 12px 16px; border-radius: var(--radius); background: var(--warn-soft); }
.submitted p { margin: 0; line-height: 1.6; }
.steps li { display: grid; grid-template-columns: 22px minmax(0, 1fr); gap: 10px; position: relative; padding-bottom: 14px; }
.steps li:not(:last-child)::before { content: ""; position: absolute; left: 10.5px; top: 24px; bottom: 2px; width: 1px; background: var(--line); }
.steps li:last-child { padding-bottom: 0; }
.step-no { width: 22px; height: 22px; border-radius: 50%; border: 1px solid var(--line-strong); color: var(--ink-2); font-size: 11.5px; display: grid; place-items: center; font-variant-numeric: tabular-nums; }
.step { display: grid; gap: 1px; min-width: 0; }
.step-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; }
.step .muted { font-size: 12.5px; }
.note { margin: 0; line-height: 1.6; }

.source .field > span { font-size: 12.5px; color: var(--ink-2); }
.source textarea { width: 100%; font-family: var(--mono); font-size: 12.5px; line-height: 1.6; tab-size: 2; white-space: pre-wrap; overflow-wrap: anywhere; resize: vertical; }
.home { gap: 8px; }
.hints { margin: 0; padding: 0 0 0 1.2em; display: grid; gap: 2px; color: var(--warn); line-height: 1.6; }
.granted { color: var(--ink-2); }
.granted .link { margin-left: 6px; padding: 0; border: 0; background: none; color: var(--muted); cursor: pointer; font: inherit; text-decoration: underline; }
.granted .link:hover { color: var(--ink); }
.guide { font-size: 12.5px; color: var(--ink-2); }
.guide summary { width: fit-content; cursor: pointer; color: var(--muted); }
.guide dl { margin: 8px 0 0; display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 12px; line-height: 1.6; }
.guide dd { margin: 0; }
.guide code { font-family: var(--mono); font-size: 12px; }

@media (max-width: 1180px) { .panes { grid-template-columns: minmax(0, 1fr); gap: 18px; } }
@media (max-width: 760px) {
  .flows { flex-direction: column; }
  .list-col { width: 100%; max-height: 36vh; border-right: 0; border-bottom: 1px solid var(--line); }
  .page { padding: 12px 16px 32px; }
}
</style>
