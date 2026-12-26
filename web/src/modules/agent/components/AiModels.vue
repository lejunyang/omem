<script setup lang="ts">
import { loadModelNames, modelLabel } from "../lib/model-names";
import DecisionCalibration from "../../insights/components/DecisionCalibration.vue";
import DecisionTiers from "./decision/DecisionTiers.vue";
import DecisionPlan from "./decision/DecisionPlan.vue";
import DecisionNoJudge from "./decision/DecisionNoJudge.vue";
import HelpText from "../../../ui/HelpText.vue";
import Skeleton from "../../../ui/Skeleton.vue";
import { computed, onMounted, ref, watch } from "vue";
import { get, post, put } from "../../../api";
import { confirmDialog } from "../../../lib/dialog";
import { toast } from "../../../store";
import Icon from "../../../ui/Icon.vue";
import UiCheckbox from "../../../ui/UiCheckbox.vue";
import UiSegmented from "../../../ui/UiSegmented.vue";
import AiModelPick from "./AiModelPick.vue";
import AiKeyLimits, { type KeyLimits, type RateLimitView } from "./AiKeyLimits.vue";
import UiSelect from "../../../ui/UiSelect.vue";

/**
 * Settings → AI: the API-key providers and the three model categories omem calls itself (voice,
 * decision, image). Keys go to secrets/ai-keys.json through /api/ai/keys and come back only as
 * their last four characters; everything else is part of config `ai` (saved by the parent).
 */
type Kind = "openai" | "anthropic" | "typesafe" | "openrouter" | "cloudflare" | "ark" | "openai-compatible";
type ErrKind = "rate" | "daily" | "quota" | "auth" | "config" | "server" | "input" | "other";
type RelayView = { counts: Partial<Record<ErrKind, number>>; last: { at: number; status: number; kind: ErrKind; code: string; message: string } } | null;
type Provider = { id: string; name: string; kind: Kind; baseUrl?: string; anthropicUrl?: string; models?: string[]; model?: string; accountId?: string; backends: string[]; limits?: KeyLimits | null };
type ModelInfo = { formats?: ("chat" | "responses" | "anthropic")[]; type?: string; tools?: boolean; inputs?: string[] };
type ProviderView = Provider & { keyHint: string; hasKey: boolean; offers: string[]; relay?: RelayView; rateLimit?: RateLimitView; paused?: { until: string; message: string } | null; listed: { at: number; count: number; models: string[]; info: Record<string, ModelInfo>; error?: string; endpointOnly?: boolean; endpoints?: Record<string, string> } | null };
type Choice = { default: string; models: string[] };
type Status = { ready: boolean; detail: string; media?: ("images" | "audio" | "videos")[] };
type AiView = { decisionModels: Status[]; providers: ProviderView[]; status: Record<"voice" | "decision" | "image", Status>; choices: Record<string, Record<string, Choice>>; kinds: Record<string, string[]>; inherited: string[] };
type Section = "keys" | "voice" | "decision" | "image";

const props = defineProps<{ section: Section; config: any }>();
const emit = defineEmits<{ save: [ai: any, note: string]; changed: [] }>();

const view = ref<AiView | null>(null);
let viewSeq = 0;
async function load() {
  const seq = ++viewSeq;
  const result = await get<AiView>("/api/ai").catch(() => null);
  if (seq === viewSeq) view.value = result;
}
onMounted(load);
// The parent saves config `ai`; status depends on it.
watch(() => JSON.stringify(props.config.ai), () => void load());

const KIND_LABEL: Record<Kind, string> = { openai: "OpenAI", anthropic: "Anthropic（Claude）", typesafe: "TypeSafe（Jev）", openrouter: "OpenRouter", cloudflare: "Cloudflare（Clef）", ark: "火山方舟", "openai-compatible": "第三方（OpenAI 兼容）" };
const KIND_USES: Record<Kind, string> = {
  openai: "Codex、OpenCode 后端，语音、决策、图片",
  anthropic: "Claude Code、OpenCode 后端",
  typesafe: "决策（Jev）",
  openrouter: "决策（Jev 等）",
  cloudflare: "决策（Clef 系列）",
  ark: "Codex、Claude Code、OpenCode 后端，决策（System One）",
  "openai-compatible": "Codex、Claude Code、OpenCode 后端（各家代理、自建的兼容服务）",
};
const BACKEND_LABEL: Record<string, string> = { claude: "Claude Code（ACP）", "claude-cli": "Claude Code（命令行）", codex: "Codex（ACP）", "codex-cli": "Codex（命令行）", opencode: "OpenCode" };
/** What the add form offers before the server says (`offers`): a third party's Claude Code needs its Anthropic address, found when checked. */
const BACKENDS_OF: Record<string, string[]> = { anthropic: ["claude", "claude-cli", "opencode"], openai: ["codex", "codex-cli", "opencode"], ark: ["codex", "codex-cli", "claude", "claude-cli", "opencode"], "openai-compatible": ["codex", "codex-cli", "claude", "claude-cli", "opencode"] };
const DEFAULT_BACKENDS: Record<string, string[]> = { anthropic: ["claude", "claude-cli"], openai: ["codex", "codex-cli"], ark: ["codex", "claude"], "openai-compatible": ["codex", "claude"] };
const FORMAT_LABEL = { chat: "Chat", responses: "Responses", anthropic: "Anthropic" } as const;
const keyTail = (hint: string) => hint.replace(/^…/, "");
/** Keys whose backends run on a model the owner names (a third party's own model or endpoint name). */
const thirdParty = (k: Kind) => k === "openai-compatible" || k === "ark";
const ERR_WORD: Record<ErrKind, string> = { rate: "限流", daily: "每日用量到顶", quota: "额度或欠费", auth: "key 被拒", config: "模型或接入点不对", server: "提供方出错", input: "请求被拒", other: "其他" };
const clock = (t: number | string) => new Date(t).toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
function relayLine(r: NonNullable<RelayView>) {
  const counts = (Object.entries(r.counts) as [ErrKind, number][]).map(([k, n]) => `${ERR_WORD[k]} ${n} 次`).join("、");
  return `最近 1 小时：${counts}；最近一次 ${clock(r.last.at)} ${r.last.code || r.last.status}${r.last.message ? `：${r.last.message}` : ""}`;
}

const providers = computed<ProviderView[]>(() => view.value?.providers ?? []);
// limits: kept as it is when absent; null (the editor cleared it) asks the server to drop it.
const plain = ({ id, name, kind, baseUrl, anthropicUrl, models, model, accountId, backends, limits }: Provider) => ({ id, name, kind, ...(baseUrl ? { baseUrl } : {}), ...(anthropicUrl ? { anthropicUrl } : {}), ...(models ? (models.length ? { models } : {}) : model ? { models: [model] } : {}), ...(accountId ? { accountId } : {}), backends, ...(limits !== undefined ? { limits } : {}) });
const saveProviders = (list: Provider[], note: string) => emit("save", { ...props.config.ai, providers: list.map(plain) }, note);
const MEDIA_LABEL = { images: "图片", audio: "音频", videos: "视频" } as const;

// ------------------------------------------------------------------ keys
const draft = ref<{ kind: Kind; name: string; id: string; baseUrl: string; anthropicUrl: string; accountId: string; key: string; backends: string[] }>({ kind: "openai", name: "", id: "", baseUrl: "", anthropicUrl: "", accountId: "", key: "", backends: [] });
const busy = ref(false);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
const suggestedId = computed(() => {
  const base = slug(draft.value.name) || slug(draft.value.kind);
  let id = base || "key";
  for (let i = 2; providers.value.some((p) => p.id === id); i++) id = `${base}-${i}`;
  return id;
});
watch(() => draft.value.kind, (k) => { draft.value.backends = [...(DEFAULT_BACKENDS[k] ?? [])]; }, { immediate: true });
async function addProvider() {
  const d = draft.value;
  const id = slug(d.id) || suggestedId.value;
  if (providers.value.some((p) => p.id === id)) return toast(`已有 ${id}`, "error");
  if (d.kind === "openai-compatible" && !d.baseUrl.trim()) return toast("OpenAI 兼容接口要填写地址", "error");
  if (d.kind === "cloudflare" && !d.baseUrl.trim() && !/^[0-9a-f]{32}$/i.test(d.accountId.trim())) return toast("填写 Cloudflare 账号 ID（32 位，在控制台右侧栏或网址里）", "error");
  if (!d.key.trim()) return toast("填写 API key", "error");
  busy.value = true;
  try {
    const third = thirdParty(d.kind);
    const list: Provider[] = [...providers.value, { id, name: d.name.trim(), kind: d.kind, baseUrl: d.baseUrl.trim() || undefined, anthropicUrl: third ? d.anthropicUrl.trim() || undefined : undefined, accountId: d.kind === "cloudflare" ? d.accountId.trim() || undefined : undefined, backends: d.backends }];
    // Config first (the key endpoint only takes known providers), then the key.
    await put("/api/settings", { ai: { ...props.config.ai, providers: list.map(plain) } });
    view.value = await put<AiView>(`/api/ai/keys/${encodeURIComponent(id)}`, { key: d.key.trim() });
    draft.value = { kind: d.kind, name: "", id: "", baseUrl: "", anthropicUrl: "", accountId: "", key: "", backends: [...(DEFAULT_BACKENDS[d.kind] ?? [])] };
    emit("changed");
    toast(`已添加 ${d.name.trim() || id}`, "ok");
    void test(id);
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy.value = false;
  }
}
type ModelCheck = { model: string; ok: boolean; detail: string; served?: string };
type TestState = { loading?: boolean; ok?: boolean; detail?: string };
const tests = ref<Record<string, TestState>>({});
/** Each named model's last check, kept per key: a check of one just added does not wipe the others'. */
const modelChecks = ref<Record<string, Record<string, ModelCheck & { loading?: boolean }>>>({});
/** `models`: only these (one just added); otherwise the key and all its named models. */
async function test(id: string, models?: string[]) {
  if (models?.length) for (const m of models) modelChecks.value[id] = { ...modelChecks.value[id], [m]: { model: m, ok: false, detail: "", loading: true } };
  else tests.value[id] = { loading: true };
  try {
    const r = await post<{ ok: boolean; detail: string; anthropicUrl?: string; models?: ModelCheck[] }>(`/api/ai/providers/${encodeURIComponent(id)}/test`, models?.length ? { models } : {});
    if (!models?.length) tests.value[id] = r;
    // A model the answer does not cover (the key itself failed first) carries the key's reason.
    const missed = (models ?? []).filter((m) => !r.models?.some((x) => x.model === m)).map((m) => [m, { model: m, ok: false, detail: r.detail }]);
    modelChecks.value[id] = { ...(models?.length ? modelChecks.value[id] : {}), ...Object.fromEntries(missed), ...Object.fromEntries((r.models ?? []).map((m) => [m.model, m])) };
    // A third party's Anthropic-shaped address, found by the check: kept, so its Claude Code backends appear.
    const p = providers.value.find((x) => x.id === id);
    if (r.anthropicUrl && p && !p.anthropicUrl) {
      saveProviders(providers.value.map((x) => (x.id === id ? { ...x, anthropicUrl: r.anthropicUrl } : x)), `找到 Anthropic 格式地址 ${r.anthropicUrl}`);
      emit("changed");
    }
    // The check names each endpoint: every page's model labels pick that up.
    void loadModelNames(true);
    await load();
  } catch (e) {
    if (models?.length) for (const m of models) modelChecks.value[id] = { ...modelChecks.value[id], [m]: { model: m, ok: false, detail: (e as Error).message } };
    else tests.value[id] = { ok: false, detail: (e as Error).message };
  }
}
function editProvider(p: ProviderView, patch: Partial<Provider>, note: string) {
  saveProviders(providers.value.map((x) => (x.id === p.id ? { ...x, ...patch } : x)), note);
  emit("changed");
}
// The models a key's listing names: opened per provider, filtered by what is typed.
const openList = ref<Record<string, boolean>>({});
const listFilter = ref<Record<string, string>>({});
function listedModels(p: ProviderView) {
  const q = (listFilter.value[p.id] ?? "").trim().toLowerCase();
  return (p.listed?.models ?? []).filter((m) => !q || m.toLowerCase().includes(q));
}
const LIST_CAP = 200;
/** Models a backend could run on: the listing's text models (all of them when it says nothing about types). */
function backendModelChoice(p: ProviderView) {
  const info = p.listed?.info ?? {};
  const models = (p.listed?.models ?? []).filter((m) => !info[m] || /LLM|VLM/.test(info[m].type ?? "") || info[m].formats?.some((f) => f !== "chat"));
  return { default: "", models };
}
/** The models the owner named for a key's backends, first the default. */
const namedModels = (p: Provider) => (p.models?.length ? p.models : p.model ? [p.model] : []);
function setModels(p: ProviderView, models: string[], note: string) {
  editProvider(p, { models, model: undefined }, note);
}
/** A model or endpoint added on the page is checked at once, by itself: what is behind it shows without “检查”. */
function addModel(p: ProviderView, v: string) {
  const m = v.trim();
  if (!m || namedModels(p).includes(m)) return;
  setModels(p, [...namedModels(p), m], `已添加 ${m}，正在检查`);
  void test(p.id, [m]);
}

// ---- which roles run on a key's model: set here instead of on the Agent page, one role at a time
// (PUT /api/roles/:name/defaults, the same the Agent page uses).
type RoleRow = { name: string; description?: string; group?: string };
const roles = ref<RoleRow[]>([]);
onMounted(async () => { roles.value = await get<RoleRow[]>("/api/roles").catch(() => []); });
/** The backend a key's models are assigned through: its Codex if it has one, else its first. */
const keyBackend = (p: ProviderView) => {
  const b = p.backends.find((x) => x === "codex") ?? p.backends.find((x) => !x.endsWith("-cli")) ?? p.backends[0];
  return b ? `${b}@${p.id}` : "";
};
const roleOptions = computed(() => roles.value.map((r) => ({ value: r.name, label: r.name, hint: (r.description ?? "").split(/[。\n]/)[0].slice(0, 40), group: r.group })));
/** Roles whose default AI is this key's backend on this model (no model set there: the key's default). */
function rolesOn(p: ProviderView, m: string) {
  const be = keyBackend(p);
  const a = props.config.agents;
  return Object.entries((a.roles ?? {}) as Record<string, string>).filter(([r, id]) => id === be && ((a.roleModels?.[r]?.[be]?.model as string | undefined) || namedModels(p)[0]) === m).map(([r]) => r);
}
const assigning = ref(false);
async function setRolesOn(p: ProviderView, m: string, next: string[]) {
  const be = keyBackend(p);
  if (!be) return toast("这个 key 还没有生成后端：在下面“生成的后端”里勾一个", "error");
  const before = rolesOn(p, m);
  const add = next.filter((r) => !before.includes(r)), drop = before.filter((r) => !next.includes(r));
  assigning.value = true;
  try {
    for (const r of add) await put(`/api/roles/${encodeURIComponent(r)}/defaults`, { agent: be, profile: be, model: m, effort: "" });
    // Taken off: the role goes back to the general default backend.
    for (const r of drop) await put(`/api/roles/${encodeURIComponent(r)}/defaults`, { agent: "", profile: be, model: "", effort: "" });
    toast([add.length && `${add.join("、")} 改用 ${shown(m)}`, drop.length && `${drop.join("、")} 回到默认后端`].filter(Boolean).join("；"), "ok");
    emit("changed");
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    assigning.value = false;
  }
}
/** The key takes endpoint IDs only (a check found model names refused): the listing offers nothing to pick. */
const endpointOnly = (p: ProviderView) => !!p.listed?.endpointOnly;
const addChoice = (p: ProviderView) => ({ default: "", models: endpointOnly(p) ? [] : backendModelChoice(p).models.filter((m) => !namedModels(p).includes(m)) });
/** A named model's listing entry: its own, or the model an endpoint answered as. */
const infoOf = (p: ProviderView, m: string) => p.listed?.info?.[m] ?? p.listed?.info?.[p.listed?.endpoints?.[m] ?? ""];
/** The name to show: an endpoint ID means nothing, the model behind it does (model-names.ts). */
const shown = (m: string) => modelLabel(m);
const INPUT_WORD: Record<string, string> = { image: "图片", video: "视频", audio: "音频", file: "文件" };
/** What a model reads besides text, by the listing (nothing said: nothing shown). */
function inputsText(info: ModelInfo | undefined) {
  if (!info?.inputs) return "";
  const more = info.inputs.filter((x) => x !== "text").map((x) => INPUT_WORD[x] ?? x);
  return more.length ? `能看${more.join("、")}` : "只读文字";
}
/** What the named models cannot do for the chosen backends, from what the listing says. */
function modelWarning(p: ProviderView) {
  const out: string[] = [];
  const names = endpointOnly(p) ? namedModels(p).filter((m) => p.listed?.models.includes(m)) : [];
  if (names.length) return `${names.join("、")} 是模型名，这个 key 用不了：换成对应的接入点 ID`;
  for (const m of namedModels(p)) {
    const f = p.listed?.info?.[m]?.formats ?? p.listed?.info?.[p.listed?.endpoints?.[m] ?? ""]?.formats;
    if (!f) continue;
    const lacks: string[] = [];
    if (p.backends.some((b) => b.startsWith("codex")) && !f.includes("responses")) lacks.push("Codex 要 Responses 接口");
    if (p.backends.some((b) => b.startsWith("claude")) && !f.includes("anthropic")) lacks.push("Claude Code 要 Anthropic 格式");
    if (lacks.length) out.push(`${shown(m)} 只支持 ${f.map((x) => FORMAT_LABEL[x]).join("、")}（${lacks.join("，")}）`);
  }
  return out.length ? `列表里写着：${out.join("；")}` : "";
}
/** One named model's state beside it: checked here, or known from an earlier check (the endpoint's model is known). */
function checkText(p: ProviderView, m: string) {
  const c = modelChecks.value[p.id]?.[m];
  if (c?.loading) return "检查中…";
  if (c) return c.ok ? "✓ 可以调用" : "✗ 调不通";
  return endpointOnly(p) && !p.listed?.endpoints?.[m] ? "还没检查" : "";
}
function checkClass(p: ProviderView, m: string) {
  const c = modelChecks.value[p.id]?.[m];
  return !c || c.loading ? "muted" : c.ok ? "ok-text" : "err-text";
}
const replacing = ref<Record<string, string>>({});
async function replaceKey(id: string) {
  const key = replacing.value[id]?.trim();
  if (!key) return;
  view.value = await put<AiView>(`/api/ai/keys/${encodeURIComponent(id)}`, { key });
  delete replacing.value[id];
  emit("changed");
  toast("已更换 API key", "ok");
  void test(id);
}
async function remove(p: ProviderView) {
  const used = (["voice", "decision", "image"] as const).filter((c) => props.config.ai[c].provider === p.id || (c === "decision" && props.config.ai.decision.others?.some((r: DecisionRow) => r.provider === p.id)));
  const ok = await confirmDialog(`移除 ${p.name || p.id}？`, {
    message: `API key 一起删除${p.backends.length ? `，用它生成的 ${p.backends.length} 个后端也会消失（选了它们的角色会报“后端不存在”）` : ""}${used.length ? `；${used.map((c) => CAT_LABEL[c]).join("、")}要重新选提供方` : ""}。`,
    okText: "移除",
    danger: true,
  });
  if (!ok) return;
  saveProviders(providers.value.filter((x) => x.id !== p.id), `已移除 ${p.name || p.id}`);
  emit("changed");
}
function setBackends(p: ProviderView, backends: string[]) {
  saveProviders(providers.value.map((x) => (x.id === p.id ? { ...x, backends } : x)), "已更新生成的后端");
  emit("changed");
}

// ------------------------------------------------------------ categories
const CAT_LABEL = { voice: "语音模型", decision: "决策模型", image: "图片生成模型" } as const;
type Cat = keyof typeof CAT_LABEL;
const cat = computed(() => (props.section === "keys" ? null : (props.section as Cat)));
const catValue = computed(() => (cat.value ? props.config.ai[cat.value] : null));
const providerOptions = computed(() => {
  if (!cat.value || !view.value) return [];
  const kinds = view.value.kinds[cat.value] ?? [];
  const opts = providers.value.filter((p) => kinds.includes(p.kind)).map((p) => ({ value: p.id, label: p.name || p.id, hint: `${KIND_LABEL[p.kind]}${p.hasKey ? "" : " · 没有 key"}` }));
  if (cat.value === "decision") opts.push({ value: "startlux", label: "StartLux-Decision（本机）", hint: "本机模型，和访客、外来内容检查共用" });
  return [{ value: "", label: "不使用" }, ...opts];
});
/** Detected models of the chosen provider for one field (`image`, `voice.live`, `voice.transcribe`, `decision`…). */
const choiceOf = (field: string) => (catValue.value?.provider ? view.value?.choices[catValue.value.provider]?.[field] : undefined);
const mainField = computed(() => (cat.value === "voice" ? (catValue.value?.api === "realtime" ? "voice.realtime" : "voice.live") : cat.value ?? ""));
function setCat(patch: Record<string, unknown>, note = `已保存${cat.value ? CAT_LABEL[cat.value] : ""}`) {
  if (!cat.value) return;
  emit("save", { ...props.config.ai, [cat.value]: { ...props.config.ai[cat.value], ...patch } }, note);
}
const status = computed(() => (cat.value && view.value ? view.value.status[cat.value] : null));
/** Tiers name a configured key and a model (the local judge has no key: not offered there). */
const tierProviders = computed(() => providerOptions.value.filter((p) => p.value && p.value !== "startlux"));
type DecisionRow = { provider: string; model: string };
function decisionStatus(row: DecisionRow) {
  const unique = decisionRows.value.filter((r, i, all) => r.provider && all.findIndex((x) => x.provider === r.provider && x.model === r.model) === i);
  return view.value?.decisionModels[unique.findIndex((r) => r.provider === row.provider && r.model === row.model)];
}
const decisionRows = computed<DecisionRow[]>(() => [{ provider: catValue.value?.provider ?? "", model: catValue.value?.model ?? "" }, ...(catValue.value?.others ?? [])]);
function saveDecisionRows(rows: DecisionRow[]) {
  const [first = { provider: "", model: "" }, ...others] = rows;
  setCat({ ...first, others: others.filter((r) => r.provider) });
}
function editDecisionRow(i: number, patch: Partial<DecisionRow>) {
  saveDecisionRows(decisionRows.value.map((r, n) => n === i ? { ...r, ...patch } : r));
}
/** A new row starts on a provider no row uses yet (the same one again looks like nothing was added); all used: the first, as before. */
function nextDecisionProvider() {
  const used = new Set(decisionRows.value.map((r) => r.provider).filter(Boolean));
  const choices = providerOptions.value.filter((p) => p.value);
  return (choices.find((p) => !used.has(p.value)) ?? choices[0])?.value ?? "startlux";
}
function moveDecisionRow(i: number, step: number) {
  const rows = [...decisionRows.value];
  [rows[i], rows[i + step]] = [rows[i + step]!, rows[i]!];
  saveDecisionRows(rows);
}
// Try the decision model on a question (yes/no, or a choice with 2+ options, one per line).
const trial = ref({ provider: "", model: "", material: "", question: "", options: "", busy: false, result: null as null | { choice: string; probabilities: Record<string, number>; by: string; ms: number }, error: "" });
const trialProviders = computed(() => [{ value: "", label: "按当前设置" }, ...providerOptions.value.filter((p) => p.value)]);
async function tryDecision() {
  const t = trial.value;
  t.busy = true;
  t.error = "";
  t.result = null;
  try {
    const options = t.options.split("\n").map((s) => s.trim()).filter(Boolean);
    t.result = await post("/api/ai/decision/test", { ...(t.provider ? { provider: t.provider, model: t.model } : {}), material: t.material, question: t.question, options });
  } catch (e) {
    t.error = (e as Error).message;
  } finally {
    t.busy = false;
  }
}
const sortedProbs = computed(() => Object.entries(trial.value.result?.probabilities ?? {}).sort((a, b) => b[1] - a[1]));
const noProviders = computed(() => cat.value && cat.value !== "decision" && providerOptions.value.length <= 1);
</script>

<template>
  <div v-if="section === 'keys'" class="stack">
    <HelpText lead>
      API key 让 omem 直接调用模型（语音、决策、图片），也能生成按 key 计费的后端，和本机登录的并存。
      key 存在数据目录的 <span class="mono">secrets/ai-keys.json</span>，不写进 config.json，网页上只显示后 4 位。生成的后端出现在“通用”里，额度和并发与本机登录的分开算。Copilot、Cursor、Gemini CLI 等用自家账号，不用这里的 key。
    </HelpText>
    <div v-if="view?.inherited.length" class="card pad small">
      服务的环境里已经有 <span class="mono">{{ view.inherited.join("、") }}</span>：所有 Agent 启动时都会继承它，本机登录的 Codex / Claude Code 也可能因此按 API 计费。只想让下面生成的后端用 key 的话，从服务的环境里去掉它。
    </div>
    <Skeleton v-if="!view" :rows="3" />
    <div v-else class="card">
      <div v-for="p in providers" :key="p.id" class="prow">
        <div class="pmain">
          <div><strong>{{ p.name || p.id }}</strong> <span class="muted small mono">{{ p.id }}</span> <span class="badge">{{ KIND_LABEL[p.kind] }}</span></div>
          <dl class="pfacts small">
            <dt>key</dt><dd>{{ p.hasKey ? `尾号 ${keyTail(p.keyHint)}` : "还没有填" }}</dd>
            <template v-if="p.baseUrl"><dt>地址</dt><dd class="mono">{{ p.baseUrl }}</dd></template>
            <template v-else-if="p.accountId"><dt>账号</dt><dd class="mono">{{ p.accountId }}</dd></template>
            <dt>可用于</dt><dd>{{ KIND_USES[p.kind] }}</dd>
            <template v-if="p.listed"><dt>模型列表</dt><dd><span v-if="p.listed.error" class="err-text" :title="p.listed.error">读取失败</span><button v-else type="button" class="linkish" :aria-expanded="!!openList[p.id]" @click="openList[p.id] = !openList[p.id]">{{ openList[p.id] ? "收起" : `查看 ${p.listed.count} 个模型` }}</button></dd></template>
          </dl>
          <div v-if="openList[p.id] && p.listed" class="model-list small">
            <input v-model="listFilter[p.id]" class="input sm" :aria-label="`筛选 ${p.name || p.id} 的模型`" placeholder="筛选模型名" />
            <ul>
              <li v-for="m in listedModels(p).slice(0, LIST_CAP)" :key="m">
                <span class="mono">{{ m }}</span>
                <span v-for="f in p.listed.info[m]?.formats ?? []" :key="f" class="tag">{{ FORMAT_LABEL[f] }}</span>
                <span v-if="p.listed.info[m]?.type" class="muted">{{ p.listed.info[m].type }}</span>
                <span v-if="inputsText(p.listed.info[m])" class="muted">{{ inputsText(p.listed.info[m]) }}</span>
              </li>
              <li v-if="!listedModels(p).length" class="muted">没有符合的模型</li>
              <li v-else-if="listedModels(p).length > LIST_CAP" class="muted">还有 {{ listedModels(p).length - LIST_CAP }} 个，输入名字筛选</li>
            </ul>
          </div>
          <div v-if="tests[p.id] && !tests[p.id].loading" class="small" :class="tests[p.id].ok ? 'ok-text' : 'err-text'">{{ tests[p.id].detail }}</div>
          <div v-if="p.paused" class="small err-text">已暂停到 {{ clock(p.paused.until) }}（{{ p.paused.message }}）：用它的后端先不用，处理好后点“检查”恢复</div>
          <div v-if="p.relay" class="small muted">{{ relayLine(p.relay) }}</div>
          <template v-if="thirdParty(p.kind)">
            <div class="field small be-block">
              <span>{{ endpointOnly(p) ? "后端用的接入点" : "后端可用的模型" }}</span>
              <ul v-if="namedModels(p).length" class="mrows">
                <li v-for="(m, i) in namedModels(p)" :key="m" class="mrow">
                  <span class="mrow-name mono">
                    <span :title="p.listed?.endpoints?.[m] ? `接入点 ${m}` : undefined">{{ modelLabel(m) }}</span><span v-if="p.listed?.endpoints?.[m]" class="muted ep-id">{{ m }}</span><span v-if="inputsText(infoOf(p, m))" class="tag">{{ inputsText(infoOf(p, m)) }}</span><span v-if="i === 0" class="muted">（默认）</span>
                    <span class="small" :class="checkClass(p, m)" :title="modelChecks[p.id]?.[m]?.detail">{{ checkText(p, m) }}</span>
                  </span>
                  <span class="mrow-acts">
                    <UiSelect v-if="keyBackend(p) && roles.length" size="sm" width="220px" multiple :model-value="rolesOn(p, m)" :options="roleOptions" :disabled="assigning" placeholder="用在哪些角色…" :aria-label="`用 ${shown(m)} 的角色`" @change="(v) => setRolesOn(p, m, v as string[])" />
                    <button type="button" class="btn ghost sm" :disabled="modelChecks[p.id]?.[m]?.loading" :aria-label="`检查 ${shown(m)}`" @click="test(p.id, [m])">检查</button>
                    <button v-if="i > 0" type="button" class="btn ghost sm" :aria-label="`把 ${shown(m)} 设为默认`" @click="setModels(p, [m, ...namedModels(p).filter((x) => x !== m)], `默认模型改为 ${shown(m)}`)">设为默认</button>
                    <button type="button" class="btn ghost sm icon" :aria-label="`去掉 ${shown(m)}`" @click="setModels(p, namedModels(p).filter((x) => x !== m), `已去掉 ${shown(m)}`)"><Icon name="x" :size="12" /></button>
                  </span>
                  <span v-if="modelChecks[p.id]?.[m] && !modelChecks[p.id][m].ok && !modelChecks[p.id][m].loading" class="mrow-why small err-text">{{ modelChecks[p.id][m].detail }}</span>
                </li>
              </ul>
              <div class="row wrap model-chips">
                <AiModelPick :key="namedModels(p).length" class="add-pick" model-value="" :choice="addChoice(p)" empty-label="添加模型…" :placeholder="endpointOnly(p) ? 'ep-… 接入点 ID' : undefined" :label="endpointOnly(p) ? '添加接入点 ID' : '添加后端可用的模型'" @change="(v) => v && addModel(p, v)" />
              </div>
              <p v-if="endpointOnly(p)" class="hint">这个 key 不能直接用模型名，只能用接入点 ID：到提供方控制台（方舟是“在线推理”）给要用的模型建接入点，把 ep-… 填在这里，第一个是默认。添加后马上检查，标出背后的模型；“用在哪些角色”直接把这些角色的默认 AI 改成它。</p>
              <p v-else class="hint">{{ namedModels(p).length ? "生成的后端只用这些，第一个是默认；运行时也可以按任务选其中一个。" : `没添加时用列表里能用的全部 ${backendModelChoice(p).models.length} 个模型。账号只允许接入点时，在“手填其他…”里填接入点 ID。` }}</p>
            </div>
            <label class="field small be-block">
                <span>Anthropic 格式地址（Claude Code 用）</span>
                <input :value="p.anthropicUrl ?? ''" class="input mono url-input" :placeholder="p.kind === 'ark' ? '留空按方舟的规则（…/api/compatible）' : '留空时点“检查”自动找'" @change="editProvider(p, { anthropicUrl: ($event.target as HTMLInputElement).value.trim() || undefined }, '已保存 Anthropic 格式地址')" />
              </label>
            <div v-if="modelWarning(p)" class="small err-text">{{ modelWarning(p) }}</div>
          </template>
          <AiKeyLimits v-if="p.hasKey" :name="p.name || p.id" :limits="p.limits ?? undefined" :stats="p.rateLimit" :choice="thirdParty(p.kind) && namedModels(p).length ? { default: '', models: namedModels(p) } : backendModelChoice(p)" :shown="shown" @save="(limits, note) => editProvider(p, { limits }, note)" />
          <div v-if="p.offers?.length || (thirdParty(p.kind) && p.backends.length)" class="field small be-block">
            <span>生成的后端</span>
            <div class="be-list">
            <UiCheckbox v-for="b in BACKENDS_OF[p.kind]" :key="b" size="sm" :model-value="p.backends" :value="b" :disabled="!p.offers?.includes(b) && !p.backends.includes(b)" @update:model-value="(v) => setBackends(p, v as string[])">{{ BACKEND_LABEL[b] }}<span v-if="p.offers?.includes(b)" class="muted mono be-id">{{ b }}@{{ p.id }}</span><span v-else class="muted">（要 Anthropic 格式地址）</span></UiCheckbox>
            </div>
          </div>
          <div v-if="replacing[p.id] !== undefined" class="row wrap be-row">
            <input v-model="replacing[p.id]" class="input mono key-input" type="password" autocomplete="off" placeholder="新的 API key" @keydown.enter="replaceKey(p.id)" />
            <button class="btn sm primary" :disabled="!replacing[p.id]?.trim()" @click="replaceKey(p.id)">保存</button>
            <button class="btn sm ghost" @click="delete replacing[p.id]">取消</button>
          </div>
        </div>
        <div class="pacts">
          <button class="btn ghost sm" :disabled="tests[p.id]?.loading" @click="test(p.id)">{{ tests[p.id]?.loading ? "检查中…" : "检查" }}</button>
          <button class="btn ghost sm" @click="replacing[p.id] = ''">更换 key</button>
          <button v-if="p.kind === 'openai-compatible'" class="btn ghost sm" title="方舟的 key 按方舟处理：认得它的错误码，Anthropic 格式地址按它的规则" @click="editProvider(p, { kind: 'ark' }, '已改成火山方舟')">改成火山方舟</button>
          <button class="btn ghost sm icon" :aria-label="`移除 ${p.name || p.id}`" title="移除" @click="remove(p)"><Icon name="x" :size="14" /></button>
        </div>
      </div>
      <div v-if="!providers.length" class="prow muted">还没有 API key。</div>
    </div>
    <form class="card pad stack" @submit.prevent="addProvider">
      <div class="section-title">添加 API key</div>
      <div class="grid2">
        <div class="field"><span>提供方</span><UiSelect v-model="draft.kind" aria-label="提供方" :options="(Object.keys(KIND_LABEL) as Kind[]).map((k) => ({ value: k, label: KIND_LABEL[k], hint: KIND_USES[k] }))" /></div>
        <label class="field"><span>名称（可选）</span><input v-model="draft.name" class="input" maxlength="40" placeholder="例如：个人、团队" /></label>
      </div>
      <label class="field"><span>{{ draft.kind === "cloudflare" ? "API token（要有 Workers AI 权限）" : "API key" }}</span><input v-model="draft.key" class="input mono" type="password" autocomplete="off" required /></label>
      <label v-if="draft.kind === 'cloudflare'" class="field"><span>账号 ID</span><input v-model="draft.accountId" class="input mono" maxlength="32" placeholder="32 位，在 Cloudflare 控制台右侧栏或网址里" /></label>
      <label class="field">
        <span>{{ draft.kind === "openai-compatible" ? "OpenAI 格式地址" : draft.kind === "ark" ? "接口地址（可选，OpenAI 格式的 …/api/v3）" : draft.kind === "cloudflare" ? "接口地址（可选，替换 …/accounts/<账号>/ai 这一段）" : "接口地址（可选，默认官方地址）" }}</span>
        <input v-model="draft.baseUrl" class="input mono" :required="draft.kind === 'openai-compatible'" :placeholder="draft.kind === 'openai-compatible' ? 'https://example.com/v1' : draft.kind === 'ark' ? '留空用 https://ark.cn-beijing.volces.com/api/v3' : '留空用官方地址'" />
      </label>
      <div v-if="thirdParty(draft.kind)" class="grid2">
        <label class="field"><span>Anthropic 格式地址（可选）</span><input v-model="draft.anthropicUrl" class="input mono" :placeholder="draft.kind === 'ark' ? '留空按方舟的规则（…/api/compatible）' : 'Claude Code 用，留空时添加后自动找'" /></label>
      </div>
      <div v-if="BACKENDS_OF[draft.kind]" class="row wrap small">
        <span class="muted">同时生成后端：</span>
        <UiCheckbox v-for="b in BACKENDS_OF[draft.kind]" :key="b" v-model="draft.backends" size="sm" :value="b">{{ BACKEND_LABEL[b] }}</UiCheckbox>
      </div>
      <div class="row"><span class="muted small">编号 <span class="mono">{{ slug(draft.id) || suggestedId }}</span><template v-if="BACKENDS_OF[draft.kind]">，生成的后端叫 <span class="mono">codex@{{ slug(draft.id) || suggestedId }}</span> 这样</template></span><span class="spacer" /><button class="btn primary sm" :disabled="busy || !draft.key.trim()">{{ busy ? "保存中…" : "添加" }}</button></div>
    </form>
  </div>

  <div v-else-if="cat && catValue" class="stack">
    <div class="row">
      <span class="badge" :class="{ ok: status?.ready }">{{ status?.ready ? "可用" : "未启用" }}</span>
      <span class="small muted">{{ status?.detail }}</span>
      <span v-if="cat === 'decision' && status?.media?.length" class="small muted">· 除文字外还读{{ status.media.map((m) => MEDIA_LABEL[m]).join("、") }}</span>
    </div>
    <template v-if="cat === 'voice'">
      <p class="muted">可用后：问答页输入框旁出现麦克风（说完转成文字）和语音对话按钮（和助理实时说话，它能查你的材料、记忆和事项）；英语练习里的“口语对话”可以用（按场景对话，卡住时用中文问，结束后陪练给出真实水平的评价）。</p>
      <div class="cmp small">
        <div><strong>GPT-Live</strong>（<span class="mono">gpt-live-1</span>）：全双工，边听边说，你随时插话它会停下；它自己只管说话，查资料和工具交给下面的“委托模型”（Responses 模型）去做，它在等的时候会先应一声。浏览器把连接请求交给 omem，由 omem 用 key 开会话。按分钟计费。</div>
        <div><strong>Realtime</strong>（<span class="mono">gpt-realtime-2.1</span>）：一问一答，听到你停顿后回答；同一个模型自己调用工具。omem 发一次性的临时凭证，浏览器直接连 OpenAI。按音频 token 计费。</div>
        <div class="muted">两种都经 WebRTC 传声音，API key 不进浏览器；工具都在 omem 上执行，只能读你能读的空间。</div>
      </div>
    </template>
    <template v-else-if="cat === 'decision'">
      <HelpText lead>决策模型只做有边界的判断：从几个选项里选一个、是或否、按几档打分，并给出每个选项的概率，比通用模型快很多也便宜很多。会用在访客提问的把关（回答 / 拒绝 / 不理）、规则的 AI 判断（规则上可选决策模型或通用模型，默认先用决策模型），以及运行开始前从任务选型的候选里选 AI（设置 → 后端与模型 → 通用 → 任务选型）。</HelpText>
    </template>
    <template v-else>
      <HelpText lead>可用后，主助手和挂了 <span class="mono">group:media</span> 的 Agent 档案才拿到画图工具 <span class="mono">generate_image</span>，内置技能 <span class="mono">image-generation</span> 也才出现：给 Wiki 页配示意图，在飞书回复里发图，或者你在问答里直接让它画。图片存在数据目录，和其他附件一样。</HelpText>
      <HelpText>接口：OpenAI Images API（<span class="mono">/v1/images/generations</span>）。默认 <span class="mono">gpt-image-2.6-flare</span>（快），要更精细用 <span class="mono">gpt-image-2.6-sunburst</span>；模型留空时用账号里最新的。</HelpText>
    </template>

    <div v-if="noProviders" class="card pad small">还没有能提供{{ CAT_LABEL[cat] }}的 API key：先到“API key”里添加 OpenAI 的 key。</div>
    <div class="card pad stack">
      <div v-if="cat !== 'decision'" class="grid2">
        <div class="field"><span>提供方</span><UiSelect :model-value="catValue.provider" aria-label="提供方" :options="providerOptions" @change="(v) => setCat({ provider: v })" /></div>
        <div v-if="catValue.provider && catValue.provider !== 'startlux'" class="field">
          <span>模型</span>
          <AiModelPick :model-value="catValue.model" :choice="choiceOf(mainField)" label="模型" @change="(v) => setCat({ model: v })" />
        </div>
      </div>
      <template v-if="cat === 'decision'">
        <HelpText>使用火山方舟时，填支持 System One 的模型名或接入点 ID。列表中的接入点不一定都支持决策；检查 API key 可用不等于 System One 已开通。</HelpText>
        <HelpText>可以配置多个决策模型；按顺序时先问第一个，随机时每次任选一个可用的；被问到的那个不可用或出错时自动换下一个，刚出过错的 5 分钟内排到最后；判断记录里会写是哪一个回答的。</HelpText>
        <div v-for="(r, i) in decisionRows" :key="i" class="stack decision-row">
          <div class="grid2">
            <div class="field"><span>提供方 {{ i + 1 }}</span><UiSelect :model-value="r.provider" :aria-label="`决策提供方 ${i + 1}`" :options="providerOptions" @change="(v) => editDecisionRow(i, { provider: v, model: '' })" /></div>
            <div v-if="r.provider && r.provider !== 'startlux'" class="field"><span>模型</span><AiModelPick :model-value="r.model" :choice="view?.choices[r.provider]?.decision" label="决策模型" @change="(v) => editDecisionRow(i, { model: v })" /></div>
          </div>
          <div class="small muted">{{ decisionStatus(r)?.ready ? '可用 · ' : '' }}{{ decisionStatus(r)?.detail ?? '未配置' }}</div>
          <div class="row wrap">
            <button class="btn ghost sm" :disabled="i === 0" :aria-label="`上移模型 ${i + 1}`" @click="moveDecisionRow(i, -1)">上移</button>
            <button class="btn ghost sm" :disabled="i === decisionRows.length - 1" :aria-label="`下移模型 ${i + 1}`" @click="moveDecisionRow(i, 1)">下移</button>
            <button class="btn ghost sm" :aria-label="`移除模型 ${i + 1}`" @click="saveDecisionRows(decisionRows.filter((_, n) => n !== i))">移除</button>
          </div>
        </div>
        <button class="btn ghost sm" :disabled="decisionRows.length >= 9" @click="saveDecisionRows([...decisionRows, { provider: nextDecisionProvider(), model: '' }])">添加一个</button>
        <UiSegmented :model-value="catValue.pick ?? 'fixed'" aria-label="决策模型选择方式" :options="[{ value: 'fixed', label: '按顺序（固定用第一个）' }, { value: 'random', label: '每次随机选一个' }]" @change="(v) => setCat({ pick: v })" />
      </template>
      <template v-if="cat === 'voice'">
        <div class="field"><span>接口</span><UiSegmented :model-value="catValue.api" aria-label="语音接口" :options="[{ value: 'live', label: 'GPT-Live' }, { value: 'realtime', label: 'Realtime' }]" @change="(v: string) => setCat({ api: v })" /></div>
        <div class="grid2">
          <label class="field"><span>声音（可选）</span><input :value="catValue.voice" class="input mono" placeholder="marin" @change="setCat({ voice: ($event.target as HTMLInputElement).value.trim() })" /></label>
          <div class="field"><span>语音输入的转写模型</span><AiModelPick :model-value="catValue.transcribeModel" :choice="choiceOf('voice.transcribe')" label="转写模型" @change="(v) => setCat({ transcribeModel: v })" /></div>
          <div v-if="catValue.api === 'live'" class="field"><span>委托模型（GPT-Live 查资料、调工具用）</span><AiModelPick :model-value="catValue.delegateModel" :choice="choiceOf('voice.delegate')" label="委托模型" @change="(v) => setCat({ delegateModel: v })" /></div>
        </div>
      </template>
      <template v-else-if="cat === 'decision'">
        <div class="field">
          <span>决策模型出错时（没有配置时总是用通用模型：规则或“访客提问把关”角色自己的 Agent 后端）</span>
          <UiSegmented :model-value="catValue.fallback" aria-label="决策模型出错时" :options="[{ value: 'general', label: '改用通用模型判断' }, { value: 'none', label: '不判断（按否处理）' }]" @change="(v: string) => setCat({ fallback: v })" />
        </div>
        <UiCheckbox :model-value="catValue.gatekeeper !== false" switch @change="(v) => setCat({ gatekeeper: v })">访客提问的把关先用决策模型（拒绝时回固定的一句话；关掉则由“访客提问把关”角色判断）</UiCheckbox>
        <p class="muted small">规则的 AI 判断在每条规则里选“决策模型优先”或“通用模型”，默认决策模型优先。</p>
        <DecisionNoJudge :tasks="catValue.tasks" @save="(tasks) => setCat({ tasks }, '已保存没判断出来时的做法')" />
      </template>
      <template v-else>
        <div class="grid2">
          <label class="field"><span>尺寸（可选）</span><input :value="catValue.size" class="input mono" placeholder="auto，例如 1024x1024" @change="setCat({ size: ($event.target as HTMLInputElement).value.trim() })" /></label>
          <label class="field"><span>质量（可选）</span><input :value="catValue.quality" class="input mono" placeholder="auto / low / medium / high" @change="setCat({ quality: ($event.target as HTMLInputElement).value.trim() })" /></label>
        </div>
      </template>
    </div>
    <DecisionTiers v-if="cat === 'decision'" :decision="catValue" :providers="tierProviders" :choices="view?.choices" @save="(patch) => setCat(patch, '已保存决策分级')" />
    <DecisionPlan v-if="cat === 'decision'" />
    <DecisionCalibration v-if="cat === 'decision'":thresholds="catValue.thresholds" @save="(thresholds) => setCat({ thresholds })" />
    <form v-if="cat === 'decision'" class="card pad stack" @submit.prevent="tryDecision">
      <div class="section-title">试一下</div>
      <HelpText>这里只试这次，不保存为默认配置。实际调用可能计费用量，测试时请用虚构或脱敏材料。</HelpText>
      <div class="grid2">
        <div class="field"><span>试用提供方</span><UiSelect :model-value="trial.provider" aria-label="试用决策提供方" :options="trialProviders" @change="(v) => { trial.provider = v; trial.model = '' }" /></div>
        <div v-if="trial.provider && trial.provider !== 'startlux'" class="field"><span>试用模型或接入点</span><AiModelPick :key="trial.provider" :model-value="trial.model" :choice="view?.choices[trial.provider]?.decision" label="试用决策模型" @change="(v) => { trial.model = v }" /></div>
      </div>
      <label class="field"><span>材料</span><textarea v-model="trial.material" class="textarea" rows="4" required placeholder="例如一条群消息：线上下单页白屏了，用户点支付没反应，两个浏览器都试过" /></label>
      <label class="field"><span>问题</span><input v-model="trial.question" class="input" required placeholder="例如：这是不是需要马上处理的线上故障？" /></label>
      <label class="field"><span>选项（一行一个；不填就是 是 / 否）</span><textarea v-model="trial.options" class="textarea" rows="3" placeholder="回答&#10;拒绝&#10;不理" /></label>
      <div class="row"><span v-if="trial.error" class="small err-text">{{ trial.error }}</span><span class="spacer" /><button class="btn primary sm" :disabled="trial.busy || (!trial.provider && !status?.ready)">{{ trial.busy ? "判断中…" : "判断" }}</button></div>
      <div v-if="trial.result" class="stack small">
        <div><strong>{{ trial.result.choice === "yes" ? "是" : trial.result.choice === "no" ? "否" : trial.result.choice }}</strong> <span class="muted">· {{ trial.result.by }} · {{ trial.result.ms }} ms</span></div>
        <div v-for="[k, p] in sortedProbs" :key="k" class="prob-row">
          <span class="prob-label">{{ k === "yes" ? "是" : k === "no" ? "否" : k }}</span>
          <span class="prob-bar"><span :style="{ width: `${Math.round(p * 100)}%` }" /></span>
          <span class="mono">{{ p.toFixed(2) }}</span>
        </div>
      </div>
    </form>
  </div>
</template>

<style scoped>
.grid2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 14px;
}
@media (max-width: 640px) {
  .grid2 {
    grid-template-columns: minmax(0, 1fr);
  }
}
.decision-row { min-width: 0; overflow-wrap: anywhere; border-bottom: 1px solid var(--line); padding-bottom: 12px; }
.prow {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: flex-start;
  padding: 12px 14px;
  border-bottom: 1px solid var(--line);
}
/* Text takes the room, the buttons keep to the right edge; on a narrow screen they drop below. */
.pmain {
  flex: 1 1 280px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.pacts {
  display: flex;
  gap: 4px;
  flex-shrink: 0;
  margin-left: auto;
}
.prow:last-child {
  border-bottom: 0;
}
.be-row {
  margin-top: 6px;
  gap: 4px 14px;
}
/* The key's facts as label and value, one per line: a long address wraps inside its own cell. */
.pfacts {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 2px 12px;
  margin: 6px 0 0;
  color: var(--muted);
}
.pfacts dt {
  color: var(--muted);
}
.pfacts dd {
  margin: 0;
  min-width: 0;
  color: var(--text);
  overflow-wrap: anywhere;
}
.ep-id {
  font-size: 11px;
}
.be-block {
  margin-top: 10px;
}
/* One backend per line: the name and its id stay together and line up. */
.be-list {
  display: grid;
  gap: 6px;
}
.url-input {
  width: min(480px, 100%);
}
.be-id {
  margin-left: 6px;
}
.model-chips {
  gap: 6px;
  align-items: center;
}
.mrows {
  list-style: none;
  margin: 0 0 6px;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: 8px;
}
/* The name keeps its room: the role picker has a fixed width (UiSelect's `width`: it has two roots, a class does not reach it). */
.mrow {
  display: grid;
  grid-template-columns: minmax(14em, 1fr) auto;
  align-items: center;
  gap: 4px 12px;
  padding: 6px 10px;
}
.mrow + .mrow {
  border-top: 1px solid var(--line);
}
.mrow-name {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.mrow-acts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 4px;
  min-width: 0;
}
.mrow-why {
  grid-column: 1 / -1;
  overflow-wrap: anywhere;
}
@media (max-width: 640px) {
  .mrow {
    grid-template-columns: minmax(0, 1fr);
  }
  .mrow-acts {
    justify-content: flex-start;
  }
}
.mchip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 2px 4px 2px 10px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--sunken);
  overflow-wrap: anywhere;
}
.mchip-x {
  display: inline-flex;
  padding: 2px;
  border: 0;
  border-radius: 999px;
  background: none;
  color: var(--muted);
  cursor: pointer;
}
.mchip-x:hover {
  color: var(--text);
}
.add-pick {
  width: min(260px, 100%);
}
.linkish {
  border: 0;
  padding: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  cursor: pointer;
}
.linkish:hover {
  text-decoration: underline;
}
.model-list {
  display: grid;
  gap: 6px;
  margin-top: 8px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--sunken);
}
.model-list ul {
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 260px;
  overflow-y: auto;
}
.model-list li {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  padding: 3px 0;
  overflow-wrap: anywhere;
}
.tag {
  padding: 0 6px;
  border-radius: 999px;
  background: var(--panel);
  border: 1px solid var(--line);
  font-size: 11px;
}
.key-input {
  width: min(360px, 100%);
}
.ok-text {
  color: var(--ok);
}
.cmp {
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-sm);
  background: var(--sunken);
}
.prob-row {
  display: grid;
  grid-template-columns: minmax(48px, 120px) 1fr 40px;
  gap: 8px;
  align-items: center;
}
.prob-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.prob-bar {
  height: 6px;
  border-radius: 3px;
  background: var(--sunken);
  overflow: hidden;
}
.prob-bar span {
  display: block;
  height: 100%;
  background: var(--accent);
}
.err-text {
  color: var(--danger);
}
</style>
