import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { onBeforeRouteLeave, useRoute, useRouter } from "vue-router";
import { del, get, onServerEvent, post, put } from "../../../api";
import { situationBody, situationForm, type ListenDetail, type ListenView, type SituationFormValue } from "../../intake/lib/listen";
import { confirmDialog } from "../../../lib/dialog";
import { hasCap, hasPerm, moduleOn } from "../../../lib/caps";
import { firstLookOptions, type FirstLookFields as FirstLook, type FirstLookOptions } from "./first-look";
import { state, toast } from "../../../store";
import {
  type Reply, type Action, type QuietStats, type Rule, followOf, type Firing, type Options, type TestResult,
  ACTION_LABEL, type AgentAction, TRIGGERS,
} from "./rule-model";

export function useRuleEditor(follow: SituationFormValue) {
  const route = useRoute();
  const router = useRouter();
  const rules = ref<Rule[]>([]);
  const loading = ref(true);
  const options = ref<Options>({ fields: {}, ops: [], specs: [], chats: [], botReady: false, groups: [], conversations: [] });
  const selectedId = computed(() => (typeof route.query.id === "string" ? route.query.id : null));
  const creating = computed(() => route.query.new === "1");
  const form = ref<Rule | null>(null);
  const firings = ref<Firing[]>([]);
  /**
   * A firing's summary can be a whole card's JSON or a long link: three lines, then 展开全部. Wrapped
   * anywhere, so nothing reaches past the block.
   */
  const openFirings = ref(new Set<number>());
  const longSummary = (t: string) => t.length > 180 || t.split("\n").length > 3;
  function toggleFiring(id: number) {
    const next = new Set(openFirings.value);
    if (!next.delete(id)) next.add(id);
    openFirings.value = next;
  }
  /** Whose identity the rule's agent may use (src/loops/rules/run-as.ts): who can be listed, and each listed person's answer. */
  type RunAsPerson = { userId: string; name: string; status: "pending" | "granted" | "declined" | "revoked" | "unavailable"; reason: string | null };
  const runAsCandidates = ref<{ id: string; name: string; blocker: string | null }[]>([]);
  const runAsState = ref<RunAsPerson[]>([]);
  const RUN_AS_LABEL: Record<RunAsPerson["status"], string> = { pending: "等他同意", granted: "已同意", declined: "没同意", revoked: "撤回了", unavailable: "用不了" };
  const runAsOptions = computed(() => runAsCandidates.value.map((u) => ({ value: u.id, label: u.name, hint: u.blocker ?? undefined })));
  async function loadRunAs(id: string) {
    runAsState.value = [];
    if (form.value?.actions.some((a) => a.type === "agent" && (a.runAs?.length || a.runAsAnyone))) runAsState.value = await get<RunAsPerson[]>(`/api/rules/${id}/run-as`).catch(() => []);
  }
  const runAsOf = (userId: string) => runAsState.value.find((p) => p.userId === userId);
  /** Those listed, then (with 任何同意过的成员) everyone the rule has asked so far. */
  const runAsPeople = (a: { runAs?: string[]; runAsAnyone?: boolean }) =>
    [...new Set([...(a.runAs ?? []), ...(a.runAsAnyone ? runAsState.value.map((p) => p.userId) : [])])];
  async function reaskRunAs(userId: string) {
    try {
      runAsState.value = await post<RunAsPerson[]>(`/api/rules/${form.value!.id}/run-as/${userId}/ask`, {});
      toast("已经重新问他", "ok");
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }
  const dirty = ref(false);
  const saving = ref(false);
  const drafting = ref(false);

  const blank = (): Rule => ({ name: "", description: "", enabled: false, trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, conditions: null, judge: "code", judgeWith: "decision", actions: [{ type: "agent", spec: "assistant", task: "", ownTopic: false, reply: "none" }] });

  // ---- 持续跟进 ------------------------------------------------------------------------------
  /*
   * A rule whose action is 持续跟进 (docs/v2/loops/situations.md): the trigger, conditions and judging are edited
   * here like any rule's; the action is fixed, its settings (说明、处理者、空间、这一次的群里、快速通道) are the
   * follow-up's own (GET / PUT /api/listen/:contextId, kind situation). The one sentence (`description`) is a
   * way to generate the conditions; once they are set by hand, a new sentence leaves them alone.
   */
  /** A new rule the owner chose 持续跟进 for (or opened with ?follow=1). */
  const followNew = ref(false);
  const followSnap = ref("");
  /** Its lessons and cases (the 经验和案例 tab). */
  const followDetail = ref<ListenDetail | null>(null);
  const isFollow = computed(() => !!form.value && (!!followOf(form.value) || (!form.value.id && followNew.value)));
  const FOLLOW_TRIGGERS = ["message", "doc", "object", "omem"];
  /** What starts it, as saved (and as “生成条件” last gave it): sent again only when it changed. */
  const startOf = (r: Rule) => JSON.stringify({ trigger: r.trigger, conditions: r.conditions ?? null, judge: r.judge, judgeWith: r.judgeWith ?? "decision" });
  const startSnap = ref("");
  const generatedSnap = ref("");
  function setFollow(v: ListenView | null, defaults: Partial<SituationFormValue> = {}) {
    const f = situationForm(v, defaults);
    followSnap.value = JSON.stringify(f);
    Object.assign(follow, f);
  }
  watch(follow, () => { if (JSON.stringify(follow) !== followSnap.value) dirty.value = true; }, { deep: true });
  async function loadFollow(contextId: string, current: () => boolean) {
    const d = await get<ListenDetail>(`/api/listen/${encodeURIComponent(contextId)}`).catch(() => null);
    if (!current() || !d) return;
    followDetail.value = d;
    if (!dirty.value) setFollow(d.context);
  }
  /** Turn the new rule into a 持续跟进 one: its trigger has to be something that can start a follow-up. */
  function makeFollow() {
    const f = form.value;
    if (!f || f.id) return;
    followNew.value = true;
    if (!FOLLOW_TRIGGERS.includes(f.trigger.event)) f.trigger = { event: "message", once: "event", waitMinutes: 0, unless: [] };
    f.trigger.once = "event";
    f.trigger.waitMinutes = 0;
    f.trigger.unless = [];
    f.enabled = true;
    touch();
  }
  function unmakeFollow() {
    followNew.value = false;
    if (form.value && !form.value.actions.length) form.value.actions.push({ type: "agent", spec: "assistant", task: "", ownTopic: false, reply: "none" });
    touch();
  }
  type RuleTab = "settings" | "rounds" | "lessons" | "firings";
  const ruleTabs = computed<{ key: RuleTab; label: string }[]>(() => (isFollow.value && form.value?.id ? [
    { key: "settings", label: "设置" }, { key: "rounds", label: "各次" },
    { key: "lessons", label: `经验和案例${followDetail.value?.cases.length ? ` ${followDetail.value.cases.length}` : ""}` }, { key: "firings", label: "触发记录" },
  ] : []));
  const ruleTab = computed<RuleTab>(() => ruleTabs.value.find((t) => t.key === route.query.tab)?.key ?? "settings");
  const setTab = (key: RuleTab) => void router.replace({ query: { ...route.query, tab: key } });
  function onTabKey(e: KeyboardEvent) {
    const list = ruleTabs.value, i = list.findIndex((t) => t.key === ruleTab.value);
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step || i < 0) return;
    e.preventDefault();
    const next = list[(i + step + list.length) % list.length];
    setTab(next.key);
    void Promise.resolve().then(() => document.getElementById(`rtab-${next.key}`)?.focus());
  }
  /** The owner set the conditions by hand: a new sentence leaves them alone until 重新生成条件. */
  const manualStart = computed(() => !!followOf(form.value)?.manual && startOf(form.value!) === startSnap.value);
  async function saveFollow() {
    const f = form.value!;
    if (!f.name.trim()) return void toast("写一个名字", "error");
    if (!follow.note.trim()) return void toast("在“持续跟进”下面写说明：这类事发生时你在意什么", "error");
    const start = startOf(f), startChanged = start !== startSnap.value;
    const ctx = followOf(f)?.contextId;
    const sentenceChanged = !!ctx && f.description.trim() !== (startSnapDescription.value ?? "");
    const body = {
      name: f.name.trim(), recognize: f.description.trim(), ...situationBody(follow), status: f.enabled ? "active" : "paused",
      ...(startChanged ? { trigger: f.trigger, conditions: f.conditions, judge: f.judge, judgeWith: f.judgeWith ?? "decision", fromSentence: start === generatedSnap.value } : {}),
    };
    saving.value = true;
    try {
      const v = ctx ? await put<ListenView & { conditionsKept?: boolean }>(`/api/listen/${encodeURIComponent(ctx)}`, body) : await post<ListenView>("/api/listen", { kind: "situation", ...body });
      dirty.value = false;
      toast("conditionsKept" in v && v.conditionsKept ? "已保存。条件是你改过的，没有跟着这句话重新生成" : sentenceChanged && !startChanged && body.recognize ? "已保存，条件已按新的说法重新生成" : "已保存", "ok");
      await loadList();
      if (!ctx) await router.replace({ query: { id: `situation:${v.id}` } });
      else await loadCurrent();
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      saving.value = false;
    }
  }
  /** The sentence as saved, to tell whether saving will compile it again. */
  const startSnapDescription = ref<string | null>(null);
  /** “生成条件”: the model writes what starts it from the sentence; the action stays 持续跟进. */
  async function draftFollow() {
    const f = form.value;
    if (!f?.description.trim()) return toast("先写一句话描述什么时候开始跟进", "error");
    drafting.value = true;
    try {
      const r = await post<{ rule?: Rule; error?: string }>("/api/rules/draft", { description: f.description, follow: followOf(f)?.contextId ?? "new" });
      if (!r.rule) return toast(r.error ?? "没能生成", "error");
      if (!FOLLOW_TRIGGERS.includes(r.rule.trigger.event)) return toast("持续跟进要由新消息、文档变化、对象状态变化或 omem 里的事开始：换个说法再试", "error");
      f.trigger = { ...r.rule.trigger, once: "event", waitMinutes: 0, unless: [] };
      f.conditions = r.rule.conditions;
      f.judge = r.rule.judge;
      f.judgeWith = r.rule.judgeWith;
      if (!f.name.trim()) f.name = r.rule.name;
      generatedSnap.value = startOf(f);
      dirty.value = true;
      toast("已按这句话生成条件，核对后保存", "ok");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      drafting.value = false;
    }
  }

  /**
   * 看规则 without 改规则 (lib/caps.ts): the server gives each rule's name, description, trigger and
   * action kinds only (src/loops/rules/visibility.ts `ruleSummary`); the page is a read-only list of them.
   */
  const readOnly = computed(() => !hasCap("rules.edit"));
  type RuleSummary = { quietStats?: QuietStats; id: string; name: string; description: string; enabled: boolean; spaceId?: string | null; event?: string; actions?: { type: string }[]; origin?: Rule["origin"] };
  const summaries = ref<RuleSummary[]>([]);
  const shownSummary = computed(() => summaries.value.find((r) => r.id === selectedId.value) ?? null);
  const triggerLabel = (e?: string) => TRIGGERS.find((t) => t.value === e)?.label ?? e ?? "";
  const actionLabel = (t: string) => ACTION_LABEL[t as Action["type"]] ?? t;
  let listSeq = 0;
  async function loadList() {
    const seq = ++listSeq, space = state.space;
    if (readOnly.value) {
      try {
        const list = await get<RuleSummary[]>(`/api/rules?space=${encodeURIComponent(space)}`);
        if (seq === listSeq && space === state.space) summaries.value = list;
      } finally {
        if (seq === listSeq) loading.value = false;
      }
      return;
    }
    try {
      const result = await Promise.all([
        get<Rule[]>(`/api/rules?space=${encodeURIComponent(space)}`), get<Wake[]>("/api/wakes").catch(() => []),
        moduleOn("lark") && hasPerm("agents.manage") ? get<Watch[]>("/api/watches").catch(() => []) : [],
        moduleOn("mentions") && hasCap("settings.assistant.view") ? get<Mentions>("/api/mentions").catch(() => null) : null,
      ]);
      if (seq === listSeq && space === state.space) [rules.value, wakes.value, watches.value, mentions.value] = result;
    } finally {
      if (seq === listSeq) loading.value = false;
    }
  }
  // 有人找你: not a rule, the default after all of them for messages looking for the owner (settings → 渠道).
  type Mentions = { enabled: boolean; p2p: boolean; delayMinutes: number; perDay: { triage: number; handle: number }; today: { triage: number; handle: number } };
  const mentions = ref<Mentions | null>(null);
  // Wake-ups agents set for their own follow-up work: after a while, or on a message in a chat.
  type Wake = { id: string; kind: "timed" | "event"; note: string; at: string | null; expiresAt: string | null; setBy: { agent: string; runId: string | null }; target: { conversationId?: string; spec?: string }; detail: string };
  const wakes = ref<Wake[]>([]);
  // Groups the assistant (or an agent) keeps an eye on, in batches, until a time.
  /** An active 关注 on groups (src/adapters/channels/lark/messages/lark-watch.ts `listWatches`); its page is /listen/:contextId. */
  type Watch = { contextId: string; chatId: string; chats: string[]; name: string; conversationId: string | null; spec: string; note?: string; reply: Reply; batchMinutes?: number; expiresAt?: string };
  const watches = ref<Watch[]>([]);
  async function stopWatch(w: Watch) {
    if (!(await confirmDialog(`暂停关注「${w.name}」？`, { message: "它不再处理这些群的新消息；在关注页里可以再打开。", okText: "暂停" }))) return;
    await del(`/api/watches/${encodeURIComponent(w.contextId)}`);
    watches.value = watches.value.filter((x) => x.contextId !== w.contextId);
  }
  const selectedWake = computed(() => (typeof route.query.wake === "string" ? wakes.value.find((w) => w.id === route.query.wake) ?? null : null));
  // A wake on a message is a temporary rule: its conditions and firings come from the rule.
  const wakeRule = ref<(Rule & { firings: Firing[] }) | null>(null);
  watch(selectedWake, async (w) => {
    wakeRule.value = null;
    if (w?.kind === "event") wakeRule.value = await get<Rule & { firings: Firing[] }>(`/api/rules/${w.id}`).catch(() => null);
  });
  async function cancelWake(w: Wake) {
    if (!(await confirmDialog("取消这个唤醒？", { message: w.note, okText: "取消唤醒", danger: true }))) return;
    await del(`/api/wakes/${w.id}`);
    wakes.value = wakes.value.filter((x) => x.id !== w.id);
    if (route.query.wake === w.id) void router.replace({ query: {} });
  }
  let detailSeq = 0;
  async function loadCurrent(protectEdits = false) {
    if (protectEdits && dirty.value) return;
    const seq = ++detailSeq, selected = selectedId.value;
    const current = () => seq === detailSeq && selected === selectedId.value;
    test.value = null;
    firings.value = [];
    followDetail.value = null;
    generatedSnap.value = "";
    if (creating.value) {
      form.value = blank();
      followNew.value = false;
      // A new one keeps its items in the space being looked at (the personal space from 全部).
      setFollow(null, { spaceId: state.spaces.some((x) => x.id === state.space) ? state.space : "personal" });
      if (route.query.follow === "1" && moduleOn("situations") && moduleOn("intake")) makeFollow();
      startSnap.value = startOf(form.value);
      startSnapDescription.value = null;
      dirty.value = false;
      return;
    }
    if (!selectedId.value) return void (form.value = null);
    try {
      const r = await get<Rule & { firings: Firing[] }>(`/api/rules/${selectedId.value}`);
      if (!current() || (protectEdits && dirty.value)) return;
      firings.value = r.firings;
      form.value = { ...r };
      startSnap.value = startOf(r);
      startSnapDescription.value = r.description;
      const fo = followOf(r);
      // The fallback description (no sentence) is the name: show the sentence box empty then.
      if (fo && r.description === r.name) form.value.description = "";
      if (fo) startSnapDescription.value = form.value.description;
      dirty.value = false;
      if (fo && moduleOn("intake")) {
        setFollow(null);
        void loadFollow(fo.contextId, current);
      }
      perms.value = null;
      if (r.trigger.event === "meeting" || r.trigger.event === "doc") void checkPermissions(r.id!);
      void loadRunAs(r.id!);
    } catch (e) {
      if (current()) toast((e as Error).message, "error");
    }
  }
  onMounted(async () => {
    if (readOnly.value) return void (await loadList());
    await Promise.all([loadList(), get<Options>("/api/rule-options").then((o) => (options.value = o)).catch(() => {}),
      get<typeof runAsCandidates.value>("/api/rule-run-as-candidates").then((c) => (runAsCandidates.value = c)).catch(() => {}),
      firstLookOptions().then((o) => (flOptions.value = o)).catch(() => {})]);
    await loadCurrent();
  });
  watch(() => [route.query.id, route.query.new], () => void (readOnly.value || loadCurrent()));
  const off = onServerEvent((e) => {
    if (e.type !== "changed" || e.entity !== "rule") return;
    void loadList().catch(() => {});
    if (!readOnly.value && e.id === selectedId.value && !saving.value && !drafting.value) void loadCurrent(true);
  });
  onBeforeUnmount(() => { off(); ++listSeq; ++detailSeq; });
  onBeforeRouteLeave(async () => !dirty.value || (await confirmDialog("有未保存的修改，放弃吗？", { okText: "放弃修改", danger: true })));
  async function go(query: Record<string, string>) {
    if (dirty.value && !(await confirmDialog("有未保存的修改，放弃吗？", { okText: "放弃修改", danger: true }))) return;
    dirty.value = false;
    await router.replace({ query });
  }
  const touch = () => (dirty.value = true);
  /** 快速通道's defaults and the probe library (GET /api/first-look/options): the 预查 action's choices, the summaries. */
  const flOptions = ref<FirstLookOptions | null>(null);
  const probeOptions = computed(() => (flOptions.value?.probes ?? []).map((p) => ({ value: p.name, label: p.name, hint: p.description })));
  const probeOf = (name: string) => flOptions.value?.probes.find((p) => p.name === name);
  function setFirstLook(a: AgentAction, v: FirstLook) {
    delete a.firstLook;
    delete a.probes;
    delete a.firstTo;
    Object.assign(a, v);
    touch();
  }

  async function draft() {
    if (isFollow.value) return draftFollow();
    if (!form.value?.description.trim()) return toast("先写规则原话", "error");
    drafting.value = true;
    try {
      const current = { ...form.value };
      const r = await post<{ rule?: Rule; error?: string; summary?: string }>("/api/rules/draft", { description: form.value.description, current });
      if (!r.rule) return toast(r.error ?? "没能生成", "error");
      form.value = { ...form.value, ...r.rule, id: form.value.id, enabled: form.value.enabled, name: form.value.name || r.rule.name };
      dirty.value = true;
      toast("已从原话生成，核对后保存", "ok");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      drafting.value = false;
    }
  }
  async function save() {
    if (!form.value) return;
    if (isFollow.value) return saveFollow();
    const f = form.value;
    if (!f.name.trim()) f.name = f.description.slice(0, 12);
    saving.value = true;
    try {
      if (f.conversationId?.startsWith("group:")) {
        const t = await post<{ id: string }>("/api/rule-conversations", { chatId: f.conversationId.slice(6) });
        f.conversationId = t.id;
        options.value = await get<Options>("/api/rule-options");
      }
      const body = { spaceId: f.spaceId, conversationId: f.conversationId, name: f.name, description: f.description, enabled: f.enabled, trigger: f.trigger, conditions: f.conditions, judge: f.judge, judgeWith: f.judgeWith, actions: f.actions };
      const saved = f.id ? await put<Rule>(`/api/rules/${f.id}`, body) : await post<Rule>("/api/rules", body);
      dirty.value = false;
      toast("已保存", "ok");
      await loadList();
      if (!f.id) await router.replace({ query: { id: saved.id! } });
      else await loadCurrent();
      if (f.trigger.event === "meeting" || f.trigger.event === "doc") void checkPermissions(saved.id!);
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      saving.value = false;
    }
  }
  async function toggle(r: Rule) {
    try {
      await put(`/api/rules/${r.id}`, { spaceId: r.spaceId, conversationId: r.conversationId, name: r.name, description: r.description, enabled: !r.enabled, trigger: r.trigger, conditions: r.conditions, judge: r.judge, judgeWith: r.judgeWith, actions: r.actions });
      await loadList();
      if (form.value?.id === r.id && !dirty.value) await loadCurrent();
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }
  const contextOptions = computed(() =>
    (options.value.contexts ?? []).map((c) => ({ value: c.id, label: `${c.name}${c.kind === "item" ? "（事项）" : c.kind === "situation" ? "（持续跟进）" : `（${c.chats} 个群）`}${c.status === "active" ? "" : " · 已暂停"}` })),
  );
  /** A rule that hands a group's messages to an Agent: what a 关注 does with more context (rules/to-listen.ts). */
  const convertible = computed(() => moduleOn("intake") && !!form.value && form.value.trigger.event === "message" && form.value.actions.some((a) => a.type === "agent" || a.type === "watch"));
  async function toListen() {
    const f = form.value;
    if (!f?.id || !(await confirmDialog(`把规则「${f.name}」转成关注？`, { message: "建一个看同样几个群的关注（带上这条规则的要求），之后由它带着上下文、案例和经验处理。关注能做完规则做的全部事时规则停用，否则规则改成交给这个关注。", okText: "转成关注" }))) return;
    try {
      const r = await post<{ context: { id: string }; outcome: "disabled" | "switched"; reused?: boolean }>(`/api/rules/${f.id}/to-listen`, {});
      toast(r.outcome === "disabled" ? "已转成关注，规则停用了" : "已转成关注，规则改成交给这个关注", "ok");
      await router.push(`/listen/${r.context.id}`);
    } catch (e) {
      toast((e as Error).message, "error");
    }
  }
  async function remove() {
    const message = followOf(form.value) ? "正在进行的各次会立即结束（按最后的现状写小结）；已有的事项和经验文件留着。只想停一阵，关掉开关就行。" : undefined;
    if (!form.value?.id || !(await confirmDialog(`删除规则「${form.value.name}」？`, { message, okText: "删除", danger: true }))) return;
    await del(`/api/rules/${form.value.id}`);
    dirty.value = false;
    await router.replace({ query: {} });
    await loadList();
  }
  type Perms = { issues: { who: string; problem: string; scopes?: string[]; link?: string; linkText?: string }[]; notes: string[]; ok: string[] };
  const perms = ref<Perms | null>(null);
  const checking = ref(false);
  async function checkPermissions(id: string) {
    checking.value = true;
    try {
      const result = await get<Perms>(`/api/rules/${id}/permissions`);
      if (id === selectedId.value) perms.value = result;
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      checking.value = false;
    }
  }

  // ---- trying it ------------------------------------------------------------------------
  const test = ref<TestResult | null>(null);
  const testing = ref(false);
  const testChat = ref<string | null>(null);
  const testAi = ref(false);
  const chatOptions = computed(() => [{ value: null as string | null, label: "所有会话" }, ...options.value.chats.map((c) => ({ value: c.chat_id as string | null, label: c.name }))]);
  async function runTest() {
    if (!form.value) return;
    testing.value = true;
    try {
      const f = form.value;
      test.value = await post<TestResult>("/api/rules/test", { rule: { name: f.name || "试运行", description: f.description || "试运行", trigger: f.trigger, conditions: f.conditions, judge: f.judge, judgeWith: f.judgeWith, actions: f.actions }, chatId: testChat.value ?? undefined, ai: testAi.value });
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      testing.value = false;
    }
  }
  // The model checks (AI judging, or a "check" action) can go to the decision model.
  const usesModel = computed(() => !!form.value && (form.value.judge !== "code" || form.value.actions.some((a) => a.type === "check")));
  const judgeWithHint = computed(() => {
    if (!form.value) return "";
    if ((form.value.judgeWith ?? "decision") === "general") return "通用模型读完规则和讨论再判断，会写理由；慢一些、贵一些。";
    const d = options.value.decision;
    return d?.ready ? `用 ${d.detail}：只给出是 / 否和概率，快、便宜；出错时按 设置 → 后端与模型 → 决策 的设置处理。` : "还没有可用的决策模型（设置 → 后端与模型 → 决策），现在用通用模型判断。";
  });
  const judgeHint = computed(() =>
    !form.value ? "" : form.value.judge === "code" ? "只看条件：便宜、可预期。" : form.value.judge === "code+ai" ? "条件先缩小范围，命中的再请模型按原话确认。" : "每条事件都请模型按原话判断（每小时最多 60 次）。建议至少加一个群名之类的条件，改成“条件 + AI”。",
  );
  const EXAMPLES = [
    "值班群里我被 @ 时，立刻把机器人拉进群，并优先采集这个群",
    "报警群里小王或小李发报警卡片时，在卡片下开话题交给 alert-analyst 分析，需要关注就直接 @ 值班人",
    "群名包含“答疑”的群，把机器人拉进去，之后 @ 机器人的问题交给 support-agent，回复先给我看",
    "任何群里有人提到“合同到期”就通知我",
    "我加入标题带“评审”的会议时，问我要不要把机器人拉进去，记录会议，有人问到我时提醒我",
  ];
  function startFrom(text: string) {
    void router.replace({ query: { new: "1" } }).then(() => {
      if (form.value) form.value.description = text;
      void draft();
    });
  }

  return {
    router, rules, loading, options, selectedId, form, firings, openFirings, longSummary, toggleFiring,
    runAsCandidates, RUN_AS_LABEL, runAsOptions, runAsOf, runAsPeople, reaskRunAs, dirty, saving, drafting,
    followDetail, isFollow, FOLLOW_TRIGGERS, loadFollow, makeFollow, unmakeFollow, ruleTabs, ruleTab, setTab,
    onTabKey, manualStart, readOnly, summaries, shownSummary, triggerLabel, actionLabel, mentions, wakes, watches,
    stopWatch, selectedWake, wakeRule, cancelWake, go, touch, flOptions, probeOptions, probeOf, setFirstLook, draft,
    save, toggle, contextOptions, convertible, toListen, remove, perms, checking, checkPermissions, test, testing,
    testChat, testAi, chatOptions, runTest, usesModel, judgeWithHint, judgeHint, EXAMPLES, startFrom,
  };
}
