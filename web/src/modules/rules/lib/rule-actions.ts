import { fullAccessHint, seedProbe } from "../../agent/lib/probes";
import { computed, ref } from "vue";
import { state } from "../../../store";
import { type Action, type Options, ACTION_LABEL, type AgentAction, TRIGGERS } from "./rule-model";
import type { useRuleEditor } from "./rule-editor";
import { metricOps } from "./space-rule";

export function useRuleActions(editor: ReturnType<typeof useRuleEditor>) {
  const { options, form, touch, makeFollow, flOptions, isFollow, FOLLOW_TRIGGERS } = editor;

  const replyOptions = [
    { value: "none", label: "只告诉我" },
    { value: "draft", label: "先给我看" },
    { value: "auto", label: "直接回复" },
  ];
  const agentReplyOptions = [...replyOptions, { value: "silent", label: "静默排查" }];
  const REPLY_HINT: Record<string, string> = {
    none: "结论只发给你，群里不出现任何东西。",
    draft: "它要在群里说的话先变成给你确认的草稿。",
    auto: "直接在群里（或它的话题里）回复，思考气泡可见。",
    silent: "群里看不到过程；它读完讨论自己判断要不要发、要不要追问缺的信息，有结论才在话题里发，之后跟进这个话题，你一插话它就停。",
  };
  /** Where a rule belongs: a space's name, or 全局 for one that belongs to none (listed in every space). */
  const spaceName = (id?: string) => (id ? (state.spaces.find((s) => s.id === id)?.name ?? id) : "全局");
  const spaceOptions = (none: string) => [{ value: "", label: none }, ...state.spaces.map((s) => ({ value: s.id, label: s.name }))];
  // A whole group's conversation is shown as the group itself (its title is often just the first message there).
  const groupIds = computed(() => new Set((options.value.groups ?? []).map((g) => g.chat_id)));
  const groupConversation = (c: Options["conversations"][number]) => c.channel.startsWith("lark") && !!c.external_id && groupIds.value.has(c.external_id);
  const destinationValue = computed(() => {
    const id = form.value?.conversationId ?? "";
    const c = options.value.conversations.find((x) => x.id === id);
    return c && groupConversation(c) ? `group:${c.external_id}` : id;
  });
  const conversationOptions = computed(() => [
    { value: "", label: "选择会话或群聊" },
    ...(options.value.groups ?? []).map((c) => ({ value: `group:${c.chat_id}`, label: c.name || c.chat_id, hint: "飞书群聊 · 新群消息" })),
    ...options.value.conversations.filter((c) => !groupConversation(c)).map((c) => ({ value: c.id, label: c.title || "未命名会话", hint: `${c.channel === "web" ? "网页" : c.channel.startsWith("lark") ? "飞书" : c.channel} · ${state.spaces.find((x) => x.id === c.space_id)?.name ?? c.space_id}` })),
  ]);
  /** A draft needs a Feishu chat to go to after confirmation; a web conversation only the owner reads. */
  const larkDestination = computed(() => {
    if (form.value?.conversationId?.startsWith("group:")) return true;
    const c = options.value.conversations.find((x) => x.id === form.value?.conversationId);
    return !c || c.channel.startsWith("lark");
  });
  const scheduleReplyOptions = computed(() => replyOptions.filter((o) => o.value !== "draft" || larkDestination.value));
  const specOptions = computed(() => options.value.specs.map((s) => ({ value: s.name, label: s.name === "assistant" ? "主助手" : s.name, hint: s.description })));
  /** The backend a profile runs on when the rule does not pick one. */
  const specAgent = (spec: string) => options.value.specs.find((s) => s.name === spec)?.agent ?? "";
  /** Whether the backend this action runs on can do 完全访问 (by its last detection). */
  function accessHint(a: { spec: string; ai?: { profile: string } }) {
    const id = a.ai?.profile || specAgent(a.spec);
    const backends = options.value.backends ?? [];
    for (const b of backends) seedProbe(b.id, b.probe);
    return fullAccessHint(id ? backends.find((b) => b.id === id) : undefined) + (id ? "" : "（用的是档案或助手的默认后端）");
  }
  function categoryOptions(spec: string) {
    const categories = options.value.categories ?? [];
    const declared = options.value.specs.find(s => s.name === spec)?.category;
    const auto = categories.find(c => declared ? c.id === declared : form.value?.trigger.event === "schedule" ? c.scheduled : c.event);
    return [
      { value: "", label: "自动" + (auto ? " · " + auto.name : ""), hint: declared ? "跟随档案" : "按触发方式归类" },
      ...categories.map(c => ({ value: c.id, label: c.name, hint: c.description })),
    ];
  }
  function toggleAI(a: AgentAction, on: boolean) {
    a.ai = on ? { profile: specAgent(a.spec) || options.value.backends?.find((b) => b.installed)?.id || "" } : undefined;
    touch();
  }
  function setAI(a: AgentAction, v: { agent?: string; model?: string; effort?: string }) {
    a.ai = { profile: v.agent || specAgent(a.spec), ...(v.model ? { model: v.model } : {}), ...(v.effort ? { effort: v.effort } : {}) };
  }
  const addPick = ref<string | null>(null);
  function addAction(type: string | null) {
    addPick.value = null;
    if (!form.value || !type) return;
    if (type === "follow") return makeFollow();
    const spec = type === "agent" ? "assistant" : options.value.specs.find(s => s.name !== "assistant")?.name ?? "";
    const a: Action =
      type === "agent" ? { type, spec, task: "", ownTopic: false, reply: "none" }
      : type === "watch" ? { type, spec, on: "mention", reply: "draft" }
      : type === "context" ? { type, context: options.value.contexts?.find((c) => c.status === "active")?.id ?? "" }
      : type === "notify" ? { type, urgent: false }
      : type === "forward" ? { type, to: { chatId: "", name: "", kind: "group" }, note: "" }
      : type === "wait-message" ? { type, chatId: "", name: "", minutes: 5, contains: "", matches: "", onTimeout: "notify" }
      : type === "meeting-bot" ? meetingAction()
      : type === "delay" ? { type, minutes: 30 }
      : type === "check" ? { type, question: "" }
      : type === "create-item" ? { type, title: "" }
      : type === "start-flow" ? { type, flow: "" }
      : type === "script" ? { type, runtime: "node", code: SCRIPT_SAMPLE, timeoutSec: 60, approval: { by: "owner" } }
      : type === "probe" ? { type, name: flOptions.value?.probes[0]?.name ?? "" }
      : ({ type } as Action);
    form.value.actions.push(a);
    touch();
  }
  function moveAction(i: number, d: number) {
    const list = form.value!.actions;
    const j = i + d;
    if (j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
    touch();
  }
  const scheduleOnly = computed(() => form.value?.trigger.event === "schedule");
  const meetingRule = computed(() => form.value?.trigger.event === "meeting");
  const docRule = computed(() => form.value?.trigger.event === "doc");
  const objectRule = computed(() => form.value?.trigger.event === "object");
  const omemRule = computed(() => form.value?.trigger.event === "omem");
  /** A 持续跟进 rule starts from what can start a follow-up: a message, a document, an object, something in omem. */
  const triggerOptions = computed(() => (isFollow.value ? TRIGGERS.filter((t) => FOLLOW_TRIGGERS.includes(t.value)) : TRIGGERS));
  /** No chat of its own (a schedule, a document or object change, something inside omem): replies go to the chat chosen in 发到. */
  const destRule = computed(() => scheduleOnly.value || docRule.value || objectRule.value || omemRule.value);
  const isOwner = computed(() => state.me?.role === "owner");
  /** What a new script starts as: reading the event it gets. */
  const SCRIPT_SAMPLE = [
    "// 触发这条规则的事件在 process.env.OMEM_EVENT（JSON），也从标准输入传进来。",
    "const event = JSON.parse(process.env.OMEM_EVENT);",
    "console.log(event.doc?.title ?? event.chat?.name, event.change?.text ?? event.message?.text);",
  ].join("\n");
  const SCRIPT_HINT: Record<string, string> = { node: "Node（用 omem 自己的 Node 运行）", python: "Python 3", bash: "Bash" };
  const approvalOptions = [{ value: "owner", label: "我批准" }, { value: "person", label: "指定的人批准" }, { value: "ai", label: "AI 判断谁批准" }, { value: "none", label: "不用批准" }];
  /** Minutes shown in the largest whole unit: 90 → 90 分钟, 120 → 2 小时, 1440 → 1 天. */
  const delayUnit = (m: number) => (m % 1440 === 0 ? 1440 : m % 60 === 0 ? 60 : 1);
  function setDelay(a: Extract<Action, { type: "delay" }>, n: number, unit: number) {
    a.minutes = Math.max(1, Math.round((Number.isFinite(n) ? n : 1) * unit));
    touch();
  }
  const docLinks = (v: string) => v.split("\n").map((x) => x.trim()).filter(Boolean);
  /** A whole number from a number input, kept in range (on change: typing "6" toward "60" is not 10 yet). */
  function clampInt(e: Event, min: number, max: number) {
    const input = e.target as HTMLInputElement;
    const n = Math.min(max, Math.max(min, Math.round(Number(input.value) || min)));
    input.value = String(n);
    return n;
  }
  const meetingAction = (): Action => ({ type: "meeting-bot", bots: options.value.bots?.length ? [options.value.bots[0].id] : [], confirm: true, record: true, spec: "", task: "", answer: false, answerFrom: "all", answerMode: "draft", answerMax: 5, answerSpoken: false, answerBy: "assistant", answerNames: [], proactive: false, proactiveMax: 5, meetingKind: "auto", importShared: true, leaveWithOwner: true, notifyJoinFail: true, listen: "window", listenEvery: 5, listenLines: 60, listenPrefilter: true, listenRollover: 8 });
  const meetingKindOptions = [{ value: "auto", label: "自己判断会议性质" }, { value: "problem", label: "解决问题（查逻辑、代码、数据）" }, { value: "review", label: "需求评审（查现状、提设计问题）" }, { value: "other", label: "同步、周会（一般不主动查）" }];
  /** “助理, omem” → the rule's other names for the bot (two characters at least, five at most). */
  const setCallNames = (a: Extract<Action, { type: "meeting-bot" }>, text: string) => {
    a.answerNames = [...new Set(text.split(/[,，、\s]+/).map((x) => x.trim()).filter((x) => x.length >= 2))].slice(0, 5);
  };
  const confirmOptions = [{ value: "always", label: "始终询问" }, { value: "never", label: "直接加入" }, { value: "condition", label: "满足条件时询问" }];
  function setConfirmation(a: Extract<Action, { type: "meeting-bot" }>, mode: string) {
    a.confirm = mode === "always" ? true : mode === "never" ? false : { field: "meeting.invitedCount", op: "gte", value: "30" };
    touch();
  }
  /** Captured chats a rule can forward to: groups, and people's private chats (a group is made for those). */
  const targetChats = computed(() => options.value.chats.map((c) => ({ value: c.chat_id, label: `${c.chat_mode === "p2p" ? "私聊" : "群"} · ${c.name}` })));
  const ORIGIN = "__origin";
  const forwardOptions = computed(() => [{ value: ORIGIN, label: "回到触发的会话（等到消息后）" }, ...targetChats.value]);
  function setForwardTarget(a: Extract<Action, { type: "forward" }>, chatId: string) {
    if (chatId === ORIGIN) a.to = { chatId: "", name: "", kind: "origin" };
    else {
      const c = options.value.chats.find((x) => x.chat_id === chatId);
      a.to = { chatId, name: c?.name ?? "", kind: c?.chat_mode === "p2p" ? "p2p" : "group" };
    }
    touch();
  }
  function setWaitChat(a: Extract<Action, { type: "wait-message" }>, chatId: string) {
    a.chatId = chatId;
    a.name = options.value.chats.find((x) => x.chat_id === chatId)?.name ?? "";
    touch();
  }
  const addOptions = computed(() =>
    (Object.keys(ACTION_LABEL) as Action["type"][])
      .filter((t) => (meetingRule.value ? ["meeting-bot", "notify"].includes(t) : t !== "meeting-bot"))
      // Without a chat (a schedule, a document or object change) only what needs none.
      .filter((t) => !destRule.value || ["agent", "context", "notify", "delay", "check", "script", "probe", "create-item", "start-flow"].includes(t))
      // 交给关注 needs a 关注 to hand to.
      .filter((t) => t !== "context" || !!options.value.contexts?.length)
      // Forwarding needs a message to forward.
      .filter((t) => !["forward", "wait-message"].includes(t) || form.value?.trigger.event === "message")
      .map((t) => ({ value: t as string | null, label: ACTION_LABEL[t], hint: (t === "invite-bot" || t === "forward") && !options.value.botReady ? "需要先配置飞书机器人" : t === "script" && !isOwner.value ? "只有本人能保存带脚本的规则" : t === "probe" && !flOptions.value?.probes.length ? "预查库还是空的" : "" }))
      // A new rule may be a 持续跟进 one instead (it replaces the steps): only what can start a follow-up.
      .concat(!form.value?.id && isOwner.value && FOLLOW_TRIGGERS.includes(form.value?.trigger.event ?? "") ? [{ value: "follow", label: "持续跟进", hint: "换掉上面的动作：命中后开一次跟进" }] : []),
  );

  // ---- meetings ---------------------------------------------------------------------------
  /** The condition fields that make sense for this trigger: a meeting has no chat or message. */
  const condFields = computed(() => {
    const keys = options.value.eventFields?.[meetingRule.value ? "meeting" : docRule.value ? "doc" : objectRule.value ? "object" : omemRule.value ? "omem" : "message"];
    return keys ? Object.fromEntries(keys.map((k) => [k, options.value.fields[k]])) : options.value.fields;
  });
  // ---- plugin objects -----------------------------------------------------------------------
  /** The object kinds of the plugins enabled now, and a kind a saved rule names that is gone (still shown, so saving does not drop it silently). */
  const objectKindOptions = computed(() => {
    const kinds = options.value.objectKinds ?? [];
    const named = form.value?.trigger.objectKind;
    return [
      { value: "", label: "任意类型" },
      ...kinds.map((k) => ({ value: k.kind, label: k.label, hint: k.kind })),
      ...(named && !kinds.some((k) => k.kind === named) ? [{ value: named, label: named, hint: "插件没有启用" }] : []),
    ];
  });
  const objectStatuses = computed(() => {
    const k = options.value.objectKinds?.find((x) => x.kind === form.value?.trigger.objectKind);
    return k ? Object.entries(k.statuses).map(([id, label]) => ({ id, label, final: k.final.includes(id) })) : [];
  });
  function setObjectKind(v: string) {
    const f = form.value;
    if (!f) return;
    if (v) f.trigger.objectKind = v;
    else delete f.trigger.objectKind;
    // States belong to a kind: a new kind starts from “any state”.
    delete f.trigger.objectStatuses;
    touch();
  }
  /** Status changes (the default), new revisions with the status unchanged, objects just come in; at least one of them. */
  function toggleObjectChange(id: "status" | "updated" | "new", on: boolean) {
    const f = form.value;
    if (!f) return;
    const list = new Set(f.trigger.objectChanges ?? ["status"]);
    if (on) list.add(id);
    else list.delete(id);
    if (!list.size) list.add(id === "status" ? "updated" : "status");
    f.trigger.objectChanges = list.size === 1 && list.has("status") ? undefined : (["status", "updated", "new"] as const).filter((x) => list.has(x));
    touch();
  }
  function toggleOmemType(id: string, on: boolean) {
    const f = form.value;
    if (!f) return;
    const list = new Set(f.trigger.omemTypes ?? []);
    if (on) list.add(id);
    else list.delete(id);
    f.trigger.omemTypes = (options.value.omemTypes ?? []).map((t) => t.type).filter((t) => list.has(t));
    touch();
  }
  function toggleObjectStatus(id: string, on: boolean) {
    const f = form.value;
    if (!f) return;
    const list = new Set(f.trigger.objectStatuses ?? []);
    if (on) list.add(id);
    else list.delete(id);
    if (list.size) f.trigger.objectStatuses = [...list];
    else delete f.trigger.objectStatuses;
    touch();
  }
  const fieldOps = { "meeting.participantCount": ["gte", "lte", "equals"], ...metricOps };
  const meetingSpecOptions = computed(() => [{ value: "", label: "不旁听" }, ...specOptions.value]);
  /** Switching to or from the meeting trigger: keep the actions that still fit, add or drop the meeting one. */
  function onTrigger() {
    const f = form.value;
    if (!f) return;
    if (f.trigger.event === "meeting") {
      f.actions = f.actions.filter((a) => a.type === "notify" || a.type === "meeting-bot");
      if (!f.actions.some((a) => a.type === "meeting-bot")) f.actions.unshift(meetingAction());
      f.trigger.waitMinutes = 0;
      f.trigger.unless = [];
    } else f.actions = f.actions.filter((a) => a.type !== "meeting-bot");
    if (f.trigger.event === "object" || f.trigger.event === "omem") {
      // Like a document change: no chat, no discussion to wait on; the agent reports, or posts into 发到.
      f.actions = f.actions.filter((a) => ["agent", "notify", "delay", "check", "script", "probe", "create-item", "start-flow"].includes(a.type));
      for (const a of f.actions) if (a.type === "agent") Object.assign(a, { reply: a.reply === "silent" ? "none" : a.reply, ownTopic: false });
      f.trigger.waitMinutes = 0;
      f.trigger.unless = [];
    }
    if (f.trigger.event !== "object") {
      delete f.trigger.objectKind;
      delete f.trigger.objectStatuses;
      delete f.trigger.objectChanges;
    }
    if (f.trigger.event === "omem") f.trigger.omemTypes ??= [];
    else delete f.trigger.omemTypes;
    if (f.trigger.event === "doc") {
      // A document change has no chat: the agent only reports to the owner, and nothing waits on a discussion.
      f.actions = f.actions.filter((a) => ["agent", "notify", "delay", "check", "script", "probe", "create-item", "start-flow"].includes(a.type));
      // It may still post into one chosen chat (发到, like a schedule); no topic, no silent investigation.
      for (const a of f.actions) if (a.type === "agent") Object.assign(a, { reply: a.reply === "silent" ? "none" : a.reply, ownTopic: false });
      f.trigger.waitMinutes = 0;
      f.trigger.unless = [];
      f.trigger.docs ??= [];
    } else {
      delete f.trigger.docs;
      delete f.trigger.pollMinutes;
    }
    if (!f.actions.length) f.actions.push({ type: "agent", spec: "assistant", task: "", ownTopic: false, reply: "none" });
    touch();
  }
  function toggleBot(a: Extract<Action, { type: "meeting-bot" }>, id: string, on: boolean) {
    a.bots = on ? [...new Set([...a.bots, id])] : a.bots.filter((b) => b !== id);
    if (!a.bots.length) a.answer = false;
    touch();
  }

  return {
    replyOptions, agentReplyOptions, REPLY_HINT, spaceName, spaceOptions, destinationValue, conversationOptions,
    scheduleReplyOptions, specOptions, specAgent, categoryOptions, accessHint, toggleAI, setAI, addPick, addAction, moveAction,
    meetingRule, docRule, objectRule, omemRule, triggerOptions, destRule, isOwner, SCRIPT_HINT, approvalOptions,
    delayUnit, setDelay, docLinks, clampInt, meetingKindOptions, setCallNames, confirmOptions, setConfirmation,
    targetChats, ORIGIN, forwardOptions, setForwardTarget, setWaitChat, addOptions, condFields, objectKindOptions,
    objectStatuses, setObjectKind, toggleObjectChange, toggleOmemType, toggleObjectStatus, fieldOps,
    meetingSpecOptions, onTrigger, toggleBot,
  };
}
