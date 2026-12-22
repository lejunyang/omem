import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { idQuery } from "../../../../../src/kernel/base/id-query";
import { useRoute, useRouter } from "vue-router";
import { get, onServerEvent, onServerResync, post, type Ask, type UiViewItem, type Run, type RunEvent } from "../../../api";
import { pageParam } from "../../../lib/route";
import type { CloudArtifact } from "./run-cloud";
import { backendLabel, modelLabel, modelOption } from "../../agent/lib/model-names";
import { runKindLabel, state, toast } from "../../../store";
import { promptDialog } from "../../../lib/dialog";

export type RunAsk = Pick<Ask, "kind" | "question" | "options"> &
  Partial<Pick<Ask, "id" | "status" | "approved" | "choice" | "answer" | "handler">> & {
    view?: UiViewItem["components"]; fields?: string; lapsed?: string; lapsedAs?: string;
  };
export type RunReply = {
  views: Pick<UiViewItem, "id" | "title" | "components">[];
  asks: RunAsk[];
  interim: { at: string; text: string }[];
};

export function useRunList() {
  const route = useRoute();
  const router = useRouter();
  /** Coding and review runs are listed as their work under 编码 → 交办 (views/Code.vue), not one row per round here. */
  const CODE_KINDS = "code,review";
  /** Pair's runs hang under the turn they ran beside: their kind is said on the row (双答's merge is a `pair-followup` with `pairMerge`). */
  const PAIR_KINDS = new Set(["pair-scout", "pair-check", "pair-watch", "pair-second", "pair-followup"]);
  const PAIR_ICONS: Record<string, string> = { "pair-scout": "search", "pair-check": "check", "pair-watch": "eye", "pair-second": "layers", "pair-followup": "plus" };
  const isMerge = (r: Run) => r.kind === "pair-followup" && !!(r.input as { pairMerge?: boolean } | undefined)?.pairMerge;
  const childKind = (r: Run) => isMerge(r) ? { icon: "layers", label: "Pair 双答合成" } : { icon: PAIR_ICONS[r.kind] ?? "plus", label: runKindLabel[r.kind] ?? r.kind };
  const runs = ref<Run[]>([]);
  const total = ref(0);
  // About two screens of rows; scrolling loads more.
  const PAGE = 40;
  const loadingMore = ref(false);
  /** Run kinds to show (any of them); `agent:<name>` is one agent spec's runs, `role:<name>` a built-in role's. Empty: all. */
  const kindFilter = ref<string[]>([]);
  const specs = ref<{ name: string; description?: string }[]>([]);
  const roles = ref<{ name: string; description?: string }[]>([]);
  /** Title, id or task text. */
  const keyword = ref("");
  const showQuiet = ref(false);
  /** One status to show; empty: all. */
  const statusFilter = ref<"" | "queued" | "running" | "failed">("");
  // The person behind a run (someone asking the bot, someone looking for you, a member, yourself).
  const byFilter = ref("");
  const people = ref<{ key: string; name: string; runs: number; ways: Record<string, number> }[]>([]);
  /** How: asking the assistant, looking for you (有人找你), a guest's question… (core/run-trigger.ts VIA_LABEL). */
  const viaFilter = ref("");
  const WAYS: Record<string, string> = { chat: "找助手", mention: "有人找你", guest: "访客提问", rule: "规则", schedule: "定时", member: "成员操作", flow: "流程", peer: "同伴设备" };
  const wayHint = (ways: Record<string, number>) => Object.entries(ways).sort((a, b) => b[1] - a[1]).map(([w, n]) => `${WAYS[w] ?? w} ${n}`).join(" · ");
  const byOptions = computed(() => [{ value: "", label: "所有人" }, ...people.value.map((p) => ({ value: p.key, label: p.name, hint: `近 30 天 ${p.runs} 次：${wayHint(p.ways)}` })), ...(byFilter.value && !people.value.some((p) => p.key === byFilter.value) ? [{ value: byFilter.value, label: byFilter.value.replace(/^name:/, "") }] : [])]);
  const viaOptions = computed(() => {
    const ways = byFilter.value ? people.value.find((p) => p.key === byFilter.value)?.ways ?? {} : Object.fromEntries(Object.keys(WAYS).map((w) => [w, 1]));
    return [{ value: "", label: "所有方式" }, ...Object.keys(WAYS).filter((w) => ways[w] || w === viaFilter.value).map((w) => ({ value: w, label: WAYS[w] }))];
  });
  /** The backend (AI profile) and, optionally, its model: `<profile>` or `<profile> · <model>`. */
  const aiFilter = ref("");
  const AI_SEP = " · ";
  /** `/api/runs/ais`: each backend and model with its name and filter value (model-names.ts modelOption on the server). */
  const ais = ref<{ profile: string; label?: string; runs: number; models: { model: string; label?: string; value?: string; runs: number }[] }[]>([]);
  const aiOptions = computed(() => {
    const opts = [{ value: "", label: "所有后端" } as { value: string; label: string; hint?: string; indent?: boolean }];
    for (const b of ais.value) {
      opts.push({ value: b.profile, label: b.label ?? b.profile, hint: `${b.profile} · 近 30 天 ${b.runs} 次` });
      // A backend that ran one model (and every run says so): its own row already covers it.
      if (b.models.length > 1 || (b.models[0] && b.models[0].runs < b.runs)) for (const m of b.models) {
          // An endpoint ID (Ark's `ep-…`) shows as the model behind it; the ID stays in the hint and in the filter.
          const o = { ...modelOption(m.model, b.profile), ...(m.value ? { value: m.value } : {}), ...(m.label ? { label: m.label } : {}) };
          // model-id-ok: 名字旁边另给原 ID，好分清同名的接入点
          opts.push({ value: o.value, label: o.label, hint: `${b.profile}${o.label !== m.model ? ` · ${m.model}` : ""} · ${m.runs} 次`, indent: true });
        }
    }
    if (aiFilter.value && !opts.some((o) => o.value === aiFilter.value)) {
      const at = aiFilter.value.indexOf(AI_SEP);
      opts.push({ value: aiFilter.value, label: at < 0 ? backendLabel(aiFilter.value) : modelLabel(aiFilter.value.slice(at + AI_SEP.length), aiFilter.value.slice(0, at)) });
    }
    return opts;
  });
  const loadAis = () => get<{ backends: typeof ais.value }>("/api/runs/ais").then((r) => (ais.value = r.backends)).catch(() => {});
  const loadPeople = () => get<{ people: { key: string; name: string; runs: number; ways: Record<string, number> }[] }>("/api/runs/triggerers").then((r) => (people.value = r.people)).catch(() => {});
  /** The filter's key for a run's person: one entry per person by name (run-trigger.ts triggerers), you as yourself. */
  const personKey = (by: { key: string; name: string }) => (by.key === "user:owner" ? by.key : `name:${by.name}`);
  function filterBy(key: string) {
    scope.value = "all";
    byFilter.value = key;
  }
  const statusOptions = [{ value: "" as const, label: "全部" }, { value: "queued" as const, label: "排队中" }, { value: "running" as const, label: "进行中" }, { value: "failed" as const, label: "失败" }];
  type Brief = { id: string; kind: string; title: string; status: string };
  type RunContextInfo = {
    items: { id: string; title: string; status: string }[];
    /** An ask turn's own messages, whole (its title is the start of them). */
    question?: string;
    reply?: RunReply;
    conversation: { id: string; title: string; channel: string; topic: boolean; work: boolean; parentId: string | null; parentTitle: string | null; own: boolean; turnCount: number; turns: { id: string; title: string; status: string; createdAt: string }[] } | null;
    parent: Brief | null;
    source: Brief | null;
    work: { id: string; title: string; rounds: { runId: string; agent: string; kind: string; status: string; title: string }[] } | null;
  };
  type ReplyOutcome = { label: string | null; text: string; dueAt: string; first: { label: string; confidence: number | null; by: string } | null; revised: { label: string; by: string; why: string } | null; checked?: { verdict: "confirmed" | "revised"; label: string; by: string; why: string; pick?: string } | null; evidence: { who: string; text: string }[]; missing?: string | null };
  const detail = ref<{ can?: { operate: boolean; edit: boolean; prompts?: boolean }; /** It used what someone keeps 仅私下: what it read and said is left out (src/kernel/agent/run/run-writes.ts runKeptFrom). */ kept?: boolean; run: Run; events: RunEvent[]; children: Run[]; board?: { workId: string; taskId?: string }; patches?: { space: string; patch: string }[]; context?: RunContextInfo; reply?: ReplyOutcome | null; cloudArtifacts?: CloudArtifact[] } | null>(null);
  /** What a reply came to, judged from what people said after it; the owner may overrule the label. */
  const REPLY_LABELS: Record<string, string> = { resolved: "解决了", next: "接着往下", supplement: "要补充", followup: "被追问", corrected: "被纠正", taken_over: "别人接手了", unrelated: "看不出", silent: "没人接话", unjudged: "没判" };
  const REVISABLE = ["resolved", "next", "supplement", "corrected", "taken_over", "unrelated"];
  const isOwner = computed(() => !state.me || state.me.role === "owner");
  /** 停止 / 重试 on the opened run (`can.operate`); an older server sends no `can`: shown as before. */
  const mayOperate = computed(() => detail.value?.can?.operate ?? true);
  async function reviseReply(label: string) {
    if (!detail.value) return;
    const why = await promptDialog(`改成“${REPLY_LABELS[label]}”`, { message: "写一句依据：后面哪句话说明了什么。可以不写。", okText: "改判" });
    if (why === null) return;
    try { detail.value.reply = await post<ReplyOutcome>(`/api/runs/${detail.value.run.id}/reply-outcome`, { label, why }); }
    catch (e) { toast((e as Error).message, "error"); }
  }
  const id = pageParam("runs");

  const listLoading = ref(true);
  const detailLoading = ref(false);
  let listSeq = 0;
  let detailSeq = 0;
  let loadedCount = 0;
  async function load() {
    clearTimeout(keywordTimer);
    const seq = ++listSeq;
    loadingMore.value = false;
    listLoading.value = true;
    runs.value = [];
    total.value = 0;
    loadedCount = 0;
    const query = pageQuery();
    const exactId = idQuery(keyword.value);
    try {
      if (exactId) {
        // An exact id finds any run, a coding round too (it opens as its work).
        const exact = new URLSearchParams(query);
        exact.delete("q");
        exact.delete("exclude");
        exact.set("id", exactId);
        const found = await get<{ runs: Run[]; total: number }>(`/api/runs?${exact}`).catch(() => ({ runs: [], total: 0 }));
        if (seq !== listSeq) return;
        runs.value = found.runs;
        total.value = found.total;
      }
      const page = await loadPage(0, query);
      if (seq !== listSeq) return;
      appendRuns(page.runs);
      loadedCount = page.runs.length;
      total.value = page.total;
    } finally {
      if (seq === listSeq) listLoading.value = false;
    }
  }
  function pageQuery() {
    const q = new URLSearchParams({ limit: String(PAGE), brief: "1", exclude: CODE_KINDS });
    // A guest's question runs in the group's space, a rule in the chat's: "所有空间" finds them from anywhere.
    if (scope.value === "space") q.set("space", state.space);
    if (keyword.value.trim()) q.set("q", idQuery(keyword.value) ?? keyword.value.trim());
    if (kindFilter.value.length) q.set("kind", kindFilter.value.join(","));
    if (showQuiet.value) q.set("all", "true");
    if (statusFilter.value) q.set("status", statusFilter.value);
    if (byFilter.value) q.set("by", byFilter.value);
    if (viaFilter.value) q.set("via", viaFilter.value);
    if (aiFilter.value) {
      const at = aiFilter.value.indexOf(AI_SEP);
      q.set("ai", at < 0 ? aiFilter.value : aiFilter.value.slice(0, at));
      if (at >= 0) q.set("model", aiFilter.value.slice(at + AI_SEP.length));
    }
    return q;
  }
  function loadPage(offset: number, query = pageQuery()) {
    const q = new URLSearchParams(query);
    q.set("offset", String(offset));
    return get<{ runs: Run[]; total: number }>(`/api/runs?${q}`);
  }
  function appendRuns(page: Run[]) {
    const known = new Set(runs.value.map((r) => r.id));
    runs.value.push(...page.filter((r) => !known.has(r.id)));
  }
  async function loadMore() {
    if (listLoading.value || loadingMore.value || loadedCount >= total.value) return;
    const seq = listSeq;
    loadingMore.value = true;
    try {
      const page = await loadPage(loadedCount);
      if (seq !== listSeq) return;
      appendRuns(page.runs);
      loadedCount += page.runs.length;
      total.value = page.total;
    } finally {
      if (seq === listSeq) loadingMore.value = false;
    }
  }
  async function loadDetail() {
    const seq = ++detailSeq, target = id.value;
    if (detail.value?.run.id !== target) detail.value = null;
    detailLoading.value = !!target && !detail.value;
    try {
      const result = target ? await get<NonNullable<typeof detail.value>>(`/api/runs/${target}`).catch(() => null) : null;
      if (seq === detailSeq && target === id.value) detail.value = result;
    } finally {
      if (seq === detailSeq && target === id.value) detailLoading.value = false;
    }
  }
  onMounted(() => {
    void get<{ name: string; description?: string }[]>("/api/agents").then((s) => (specs.value = s)).catch(() => {});
    void get<{ name: string; description?: string }[]>("/api/roles").then((r) => (roles.value = r)).catch(() => {});
    void load();
    void loadDetail();
  });
  const scope = ref<"space" | "all">("space");
  /** The filters behind 筛选 (the status stays out): how many differ from the default, and whether they are shown. */
  /** A round of the work: who did it, then its title — once, when the title already starts with the agent's name. */
  function roundLabel(w: { kind: string; agent: string; title: string }) {
    const who = w.kind === "agent-followup" ? "消化结论" : w.agent;
    const title = w.title.replace(new RegExp(`^(${w.agent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[·:：]\\s*)+`), "");
    return who ? `${who} · ${title}` : title;
  }
  /** A list row names only the backend; the model and effort are in its tooltip. */
  const aiShort = (r: Run) => r.ai?.profile ?? r.profileId ?? "";
  const moreFilters = computed(() => kindFilter.value.length + (byFilter.value ? 1 : 0) + (viaFilter.value ? 1 : 0) + (aiFilter.value ? 1 : 0) + (showQuiet.value ? 1 : 0) + (scope.value === "all" ? 1 : 0));
  const filtersOpen = ref(false);
  watch(scope, load);
  watch(kindFilter, load);
  watch(showQuiet, load);
  watch(statusFilter, load);
  watch(byFilter, load);
  watch(viaFilter, load);
  watch(aiFilter, load);
  onMounted(loadPeople);
  onMounted(loadAis);
  watch(() => state.space, load);
  let keywordTimer: ReturnType<typeof setTimeout> | undefined;
  watch(keyword, () => {
    clearTimeout(keywordTimer);
    // Invalidate both stages immediately, including during the text-search debounce.
    ++listSeq;
    runs.value = [];
    total.value = 0;
    listLoading.value = true;
    loadingMore.value = false;
    keywordTimer = setTimeout(() => void load(), idQuery(keyword.value) ? 0 : 250);
  });
  watch(id, loadDetail);
  // A delegation's round or a branch review is coding work: it opens under 编码 → 交办 (links and
  // notifications still point here).
  watch(() => detail.value?.run, (r) => { if (r?.kind === "code") void router.replace({ path: `/code/${r.id}`, query: route.query }); });
  const off = onServerEvent((e) => {
    if (e.type === "ask" || e.type === "ui" || e.type === "conversation") {
      const ctx = detail.value?.context;
      const sameThread = e.conversationId && e.conversationId === ctx?.conversation?.id;
      if ((e.type === "ask" && ctx?.reply?.asks.some(a => a.id === e.id)) ||
          (sameThread && (e.type !== "conversation" || detail.value?.run.status === "running"))) void loadDetail();
    }
    if (e.type === "run") {
      // Keep the list itself stable: only refresh when a new top-level run might appear
      // (or, filtered by status, when a run enters or leaves that status).
      if (e.status === "queued" || statusFilter.value) reloadSoon();
      if (detail.value && (e.runId === detail.value.run.id || detail.value.children.some((c) => c.id === e.runId))) void loadDetail();
    }
  });
  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  /** A burst of run events (a long queue draining) reloads the list once. */
  function reloadSoon() {
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => void load(), 400);
  }
  function onListScroll(ev: Event) {
    const el = ev.target as HTMLElement;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 400) void loadMore();
  }
  // Back from a hidden tab: runs started and finished meanwhile.
  const offResync = onServerResync(() => {
    reloadSoon();
    if (detail.value) void loadDetail();
  });
  onBeforeUnmount(() => { ++listSeq; ++detailSeq; off(); offResync(); clearTimeout(reloadTimer); clearTimeout(keywordTimer); });

  return {
    router, CODE_KINDS, PAIR_KINDS, isMerge, childKind, runs, total, loadingMore, kindFilter, specs, roles, keyword,
    showQuiet, statusFilter, byFilter, viaFilter, byOptions, viaOptions, aiFilter, aiOptions, personKey, filterBy,
    statusOptions, detail, REPLY_LABELS, REVISABLE, isOwner, mayOperate, reviseReply, id, listLoading,
    detailLoading, loadDetail, scope, roundLabel, aiShort, moreFilters, filtersOpen, onListScroll,
  };
}
