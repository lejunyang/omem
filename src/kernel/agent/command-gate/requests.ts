import { availableLogin, usableCredential } from "../credentials/credentials.ts";
import type { DescribedOperation } from "../commands/operation-facts.ts";
import { digest, executableName, type Operation } from "../commands/operation-policy.ts";
import type { App } from "../../../core/app.ts";
import type { CommandRule, OperationRule } from "../../../core/config.ts";
import { all, one, run } from "../../../core/db.ts";
import { now, truncate, webLink } from "../../../core/util.ts";
import { findUser, nameForOthers, OWNER } from "../../../core/users.ts";
import { citationUrl } from "../../channels/citations.ts";
import { canReadRun } from "../../identity/permissions.ts";
import { audit } from "../../identity/permissions.ts";
import { addRunEvent } from "../run/runs.ts";
import { createAsk, getAsk, type Ask } from "../../asks/asks.ts";
import type { ToolContext } from "../../tools/context.ts";
import { commandLine, fence, type Approver, type Remember, withEntry, rememberLabel } from "./policy.ts";

/** Grants are per conversation, else per chain of runs (a wake continues its parent's chain). */
export async function chainOf(app: App, runId: string | null): Promise<string> {
  if (!runId) return "none";
  let id = runId;
  for (let i = 0; i < 20; i++) {
    const r = await one<{ input: string; parent_id: string | null }>(app.db, "select input, parent_id from runs where id = ?", id);
    if (!r) break;
    const input = safeJson(r.input) as { conversationId?: string; threadId?: string };
    const conv = input.conversationId ?? input.threadId;
    if (conv) return `conv:${conv}`;
    if (!r.parent_id) break;
    id = r.parent_id;
  }
  return `run:${id}`;
}

export function safeJson(s: string | null | undefined): Record<string, unknown> {
  try {
    return (JSON.parse(s ?? "{}") as Record<string, unknown>) ?? {};
  } catch {
    return {};
  }
}

/** What an ask of this kind keeps in its context. */
export type OperationGrant = {
  browser?: BrowserGrant;
  judge?: string; judgeReason?: string; keyed?: boolean;
  /** The judge's "以后不再审批" and the choice that picks it (its index among the card's options). */
  remember?: Remember; rememberChoice?: number;
  operation?: DescribedOperation;
  effectChoices?: "guest" | "judge" | "owner-lend";
  /** The command's arguments as the approver sees them (secrets masked, command-args.ts). */
  shown?: string[];
  member: string;
  /** The requester before a borrowed browser applies its owner's rules. */
  beneficiaryId?: string;
  ruleId: string;
  egressFallback?: boolean;
  fieldSummary?: string;
  revision: number;
  kind: Operation["kind"];
  argsHash?: string;
  scope?: "once" | "run" | "always";
  runKey: string;
  ownerChoices: boolean;
  /** The owner may let the rest of this run's calls under the same rule through (a turn answering a colleague): no lasting rule change. */
  runChoice?: boolean;
  /** The plugin read these calls whole and found no write (`group` of its description): the approver may let the run's others through. */
  groupChoice?: boolean;
  /** Answered together with this ask (its "这一轮的同类查询都通过"): only that one tells the run. */
  withAsk?: string;
  /** On the caller's card: who already approved this command on a pre-request's card, and why it still comes to them. */
  preApproved?: string;
  /** Approving also lends the owner's login for this call (credential-execution.ts ownerLendLine): what the card says about it. */
  ownerLend?: string; ownerLendKey?: string;
  /** A write in a browser profile lent with each write asked (remote/lending.ts): its owner may let the rest of the run's through. */
  lendChoice?: boolean;
};
export type GateContext = Partial<OperationGrant> & {
  handler: "command-gate";
  key: string;
  chain: string;
  command: string;
  args: string[];
  cwd: string;
  rule: number;
  reuse: CommandRule["reuse"];
  expireHours: number;
  note: string;
  reason: string;
  approverName: string;
  approverWhy: string;
  lark: Approver["lark"];
  callerOnly?: boolean;
  ownerLark: string | null;
  /** Until when the card can be answered. */
  expiresAt: string;
  /** Until when an approval lets the command through (set when approved). */
  grantUntil?: string;
  retryRunId?: string;
  used?: number;
  /** An approval the agent asked for in advance, on a card in the business chat (request_command_approval). */
  pre?: PreRequest;
  /** On the pre-request's card once the command went through: whose login ran it, or where it went next. */
  outcome?: string;
  executionFailed?: number;
};

/** Who may answer a pre-request's card, where it was posted, and the calls one click approves (each runs once). */
export type PreRequest = {
  /** A visitor asked the assistant. Only the separate approval wake may consume this grant. */
  guestTurn?: true;
  guestSpec?: string;
  approvers: { userId: string; name: string; lark: string; larkIds: string[] }[];
  title: string;
  summary: string;
  chatId: string;
  bot: string | null;
  /** Absent on cards made before sets: the card's own command, args hash and directory are its one call. */
  commands?: PreCommand[];
  /** Kept out of the ordinary per-conversation grants, including for older readers. */
  followUp?: {
    afterMinutes: number; summary: string; commands: (PreCommand & { policyHash: string })[];
    /** A background agent without a conversation may only wake itself. */
    agentSpec?: string;
    approved?: boolean;
    wakeId?: string; at?: string; runId?: string;
  };
};
/** One call on a pre-request's card. `cwd` null: any directory (a script the agent starts may run it from wherever it is). */
export type PreCommand = {
  command: string; shown: string[]; argsHash: string; cwd: string | null; judgeReason?: string;
  executedByRun?: string; releasedAt?: string; used?: number; wrapperTurn?: string; outcome?: string; executionFailed?: number;
};
export type PreMatch = { id: string; index: number; follow?: boolean };

type BrowserGrant = {
  browserId: string; method: string; host: string; path: string; rule: string;
  body?: string; reason?: string; requestKey: string; rulesVersion: string; allowRule: OperationRule;
};
export type BrowserCheck = { body?: string; browserId: string; present: boolean; requestKey: string; askId?: string; expiresAt: number; /** Only the host's claimed replay task supplies this. */ skill?: string };
export type Decision = { reason?: "rule" | "presence" | "approval" | "default"; rule?: string; skill?: string; decision: "allow" | "deny" | "pending"; message?: string; /** The approval being waited for, when pending. */ askId?: string;
  /** The host runs this call on the holder's login. A guest loan uses sharing instead of card approval. */
  holder?: string; guestLoan?: string;
  /** Only the actual wrapper call that consumed a single-use combined approval can present this to the host. */
  ownerWrite?: { key: string; until: string; registration: AbortSignal };
  /** Host-only receipt for a consumed business card grant. Never supplied by or returned to the wrapper. */
  preApproval?: { approvedBy: string; finish(failure?: string): Promise<void> } };

// Two concurrent requests can both find no card before either insert finishes.
// Share only the final lookup and delivery, never the decision or use of a grant.
const openingCards = new WeakMap<App, Map<string, Promise<Ask>>>();
export async function openCommandCardOnce(app: App, runId: string | null, chain: string, key: string, open: () => Promise<Ask>) {
  const cards = openingCards.get(app) ?? new Map<string, Promise<Ask>>();
  openingCards.set(app, cards);
  const id = JSON.stringify([runId, chain, key]);
  const current = cards.get(id);
  if (current) return current;
  const creating = open();
  cards.set(id, creating);
  try { return await creating; }
  finally { cards.delete(id); }
}

/** Gate requests waiting for an ask's answer (in this process). */
const waiting = new Map<string, Set<(a: Ask) => void>>();

export function signalDecision(ask: Ask) {
  const set = waiting.get(ask.id);
  if (!set?.size) return false;
  for (const wake of [...set]) wake(ask);
  return true;
}

/** A new card can be answered as soon as it is saved. Start listening before that, but only time the wait after delivery. */
export function listenForDecision(app: App, id: string, signal?: AbortSignal) {
  const stop = new AbortController();
  const until = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  // Cancellation closes a card without running its answer handler. An approval still waits for that handler.
  const cancelled = (ask: Ask) => { if (ask.id === id && ask.status === "cancelled") signalDecision(ask); };
  const answer = new Promise<Ask | null>((resolve) => {
    const set = waiting.get(id) ?? new Set();
    waiting.set(id, set);
    const done = (a: Ask | null) => {
      app.events.off("outlet-close", cancelled);
      until.removeEventListener("abort", abort);
      set.delete(done);
      if (!set.size) waiting.delete(id);
      resolve(a);
    };
    const abort = () => done(null);
    set.add(done);
    app.events.on("outlet-close", cancelled);
    if (until.aborted) abort();
    else until.addEventListener("abort", abort, { once: true });
  });
  return { answer, close: () => stop.abort() };
}

/**
 * The answer to a command's card, whether it is there already or still to come; null when it did not come in time.
 * It starts to wait before it reads: an answer given while the card is being read is not missed. An answered card
 * counts once its handler has written down what was granted, which is a moment after its status says so.
 */
export async function answerOf(app: App, id: string, ms: number, signal?: AbortSignal, opening?: ReturnType<typeof listenForDecision>): Promise<Ask | null> {
  if (signal?.aborted) return null;
  const listener = opening ?? listenForDecision(app, id, signal);
  const timer = setTimeout(listener.close, ms).unref();
  try {
    const ask = await getAsk(app, id);
    if (signal?.aborted) return null;
    if (ask.status === "cancelled") return ask;
    // A new card's handler may be deferred even after a refusal was saved. It needs to see this caller
    // still waiting, or it would also wake the conversation as though the command had timed out.
    if (opening || ask.status === "pending") return await listener.answer;
    const c = await contextOf(app, id);
    const written = !c.ruleId || !!c.grantUntil || !ask.approved && !c.pre;
    return signal?.aborted ? null : written ? ask : await listener.answer;
  } finally {
    clearTimeout(timer);
    listener.close();
  }
}

export async function record(app: App, runId: string | null, actor: string, action: string, c: { command: string; args: string[]; cwd: string; approver?: string; result: string; rule?: number; askId?: string; argsHash?: string }) {
  const grant = c.askId ? safeJson((await one<{context:string}>(app.db,"select context from asks where id=?",c.askId))?.context) as GateContext : undefined;
  await audit(app, actor, action.replace(/^command\./,(grant?.kind ?? "command")+"."), c.command, { kind: grant?.kind ?? "command", member: grant?.member ?? actor, ruleId: grant?.ruleId, revision: grant?.revision, command: c.command, argsHash: c.argsHash ?? grant?.argsHash ?? digest(c.args), cwd: c.cwd, runId, approver: c.approver ?? null, result: c.result, rule: c.rule ?? null, askId: c.askId ?? null });
  if (runId && await one(app.db, "select 1 from runs where id = ?", runId))
    await addRunEvent(app, runId, "status", { text: `命令拦截：${grant?.pre?.guestSpec ? c.command : truncate(commandLine(c.command, c.args), 200)} → ${c.result}`, commandGate: { command: c.command, action, approver: c.approver ?? null, askId: c.askId ?? null } });
}

/** Reserve a one-shot for this prompt or consume it at the final check. */
export async function useGrant(app: App, id: string, wrapperTurn: string | null, reserveForTurn?: string) {
  const g = safeJson((await one<{ context: string }>(app.db, "select context from asks where id = ?", id))?.context) as GateContext;
  if (g.reuse === "window") return true;
  if (reserveForTurn)
    return (await run(app.db, `update asks set context=json_set(context,'$.wrapperTurn',?) where id=?
      and json_extract(context,'$.wrapperTurn') is null and coalesce(json_extract(context,'$.used'),0)=0`, reserveForTurn, id)).changes > 0;
  return (await run(app.db, `update asks set context=json_set(context,'$.used',1) where id=?
    and (json_extract(context,'$.wrapperTurn') is null or json_extract(context,'$.wrapperTurn')=?)
    and coalesce(json_extract(context,'$.used'),0)=0`, id, wrapperTurn)).changes > 0;
}

// ---- approvals asked for in advance (request_command_approval) ----------------------------------

export type CommandOp = { kind: "command"; executable: string; argv: string[]; cwd: string };
/** Only these turns can consume a group approval or bind a wake, even if a visitor requested it. */
export const preEligible = (ctx: ToolContext) => !!ctx.runId && ctx.actor === "agent" && ctx.role !== "guest" && ctx.commandHomeUser !== null && !ctx.shadow && !ctx.view && !ctx.boardAccess;
/** The working directory as an approval binds it (a trailing slash does not make it another one). */
export const cwdKey = (cwd: string) => cwd.trim().replace(/[\\/]+$/, "") || cwd.trim();
export const contextOf = async (app: App, id: string) => safeJson((await one<{ context: string }>(app.db, "select context from asks where id = ?", id))?.context) as GateContext;

/** The same one-shot command list is used for a request in advance and for guest approvals. */
export async function createPreAsk(app: App, runId: string, userId: string, context: GateContext) {
  const { title, summary, guestSpec } = context.pre!;
  const commands = context.pre!.commands!;
  const follow = context.pre!.followUp;
  const section = (calls: PreCommand[]) => {
    const lines = calls.map((p) => commandLine(p.command, p.shown)).join("\n");
    const dirs = [...new Set(calls.map((p) => p.cwd ?? "不限"))].join("、");
    return [`\`\`\`\n${fence(truncate(lines, 4000))}\n\`\`\``, `目录：${dirs}`,
      ...[...new Set(calls.flatMap((p) => p.judgeReason ? [p.judgeReason] : []))].map((r) => `插件判定：${r}`)];
  };
  const scope = follow ? "每条只放行一次" : `${guestSpec ? "" : "卡片发在群里，"}一次批准这${commands.length > 1 ? ` ${commands.length} 条命令，每条` : "条命令，"}只放行一次`;
  const question = [`${title}\n\n${summary}`, ...(follow ? ["**本次执行**"] : []), ...section(commands),
    ...(follow ? [`**${followTime(follow.afterMinutes)}后唤醒**　${follow.summary}`, ...section(follow.commands), followTerms] : []),
    `可以批准：${context.approverName}（${scope}）`].join("\n\n");
  const shown = (p: PreCommand) => ({ command: p.command, args: p.shown, cwd: p.cwd });
  return createAsk(app, { runId, conversationId: null, userId, kind: "approval", question,
    options: follow ? commandChoices(context).map(({ label }) => ({ label })) : [{ label: "批准" }],
    tool: "command", args: { commands: commands.map(shown), ...(follow && { follow_up: { after_minutes: follow.afterMinutes, commands: follow.commands.map(shown) } }) }, context, allowText: true });
}

export const followTime = (minutes: number) => minutes % 60 ? `${minutes} 分钟` : `${minutes / 60} 小时`;
export const followTerms = "只批本次，到时再确认。一起批准时，后续命令仅限本任务到期唤醒的那一轮，每条一次，最迟到期后 1 小时失效。";

/** The approval rule a policy decision stands for, in the shape the cards and grants keep. */
export function approvalRule(policy: OperationRule, command: string): CommandRule {
  return { command, args: "", note: policy.title ?? "", action: "approve",
    approver: policy.approval?.approver ?? "owner", approvers: policy.approval?.approvers ?? [],
    expireHours: (policy.approval?.expiresSeconds ?? 86400) / 3600, waitSeconds: policy.approval?.waitSeconds ?? 90, reuse: policy.approval?.reuse ?? "once" };
}

/** The calls a pre-request's card approves; a card from before sets is its own one call (index -1). */
export function preCommands(c: GateContext): (PreCommand & { index: number; follow?: boolean; policyHash?: string })[] {
  if (c.pre?.commands) return [
    ...c.pre.commands.map((p, index) => ({ ...p, index })),
    ...(c.pre.followUp?.commands ?? []).map((p, index) => ({ ...p, index, follow: true })),
  ];
  return [{ command: c.command, shown: c.shown ?? c.args, argsHash: c.argsHash ?? "", cwd: c.cwd, judgeReason: c.judgeReason, used: c.used, wrapperTurn: (c as { wrapperTurn?: string }).wrapperTurn, outcome: c.outcome, executionFailed: c.executionFailed, index: -1 }];
}
const preMatches = (p: PreCommand, op: CommandOp) =>
  p.command === executableName(op.executable) && p.argsHash === digest(op.argv) && (p.cwd === null || p.cwd === cwdKey(op.cwd));

/** A group shares one conversation chain. Only the original requester can reuse its card or consume its grant. */
export async function latestPre(app: App, chain: string, member: string, op: CommandOp, exactDirectory = false, runId?: string | null, guestRequest = false): Promise<PreMatch | undefined> {
  const at = now();
  const rows = await all<{ id: string; run_id: string; status: string; context: string }>(app.db, `select id, run_id, status, context from asks where json_extract(context,'$.handler')='command-gate'
    and json_extract(context,'$.pre') is not null and json_extract(context,'$.chain')=?
    and json_extract(context,'$.member')=?
    and ((status='pending' and json_extract(context,'$.expiresAt') > ?) or (status='answered' and json_extract(context,'$.grantUntil') > ?))
    order by case when json_extract(context,'$.pre.followUp.runId')=? then 0 else 1 end, created_at desc limit 50`, chain, member, at, at, runId ?? null);
  for (const r of rows) {
    const c = safeJson(r.context) as GateContext, f = c.pre?.followUp;
    if (guestRequest && !c.pre?.guestTurn) continue;
    if (c.pre?.guestTurn) {
      if (!runId) continue;
      if (r.status === "pending" ? r.run_id !== runId : c.retryRunId !== runId && f?.runId !== runId) continue;
    }
    const hit = preCommands(c).find(p => {
      if (p.follow) {
        if (!runId || !f?.approved || f.runId !== runId || !f.at || f.at > at || r.status !== "answered") return false;
      } else if (f && runId && r.run_id !== runId && c.retryRunId !== runId) return false;
      return (!exactDirectory || p.cwd !== null) && preMatches(p, op) && (r.status === "pending" || !p.used);
    });
    if (hit) return { id: r.id, index: hit.index, follow: hit.follow };
  }
}

const prePath = ({ index, follow }: PreMatch) => index < 0 ? "$" : `$.pre.${follow ? "followUp." : ""}commands[${index}]`;

/** Reserve one call of a card for this prompt, or use it up at the final check (useGrant, for one call of the set). */
export async function usePreCommand(app: App, match: PreMatch, wrapperTurn: string | null, reserveForTurn?: string) {
  const { id, index } = match;
  if (index < 0) return useGrant(app, id, wrapperTurn, reserveForTurn);
  const at = prePath(match);
  if (reserveForTurn)
    return (await run(app.db, `update asks set context=json_set(context,'${at}.wrapperTurn',?) where id=?
      and json_extract(context,'${at}.wrapperTurn') is null and coalesce(json_extract(context,'${at}.used'),0)=0`, reserveForTurn, id)).changes > 0;
  return (await run(app.db, `update asks set context=json_set(context,'${at}.used',1) where id=?
    and (json_extract(context,'${at}.wrapperTurn') is null or json_extract(context,'${at}.wrapperTurn')=?)
    and coalesce(json_extract(context,'${at}.used'),0)=0
    and json_extract(context,'$.grantUntil')>?`, id, wrapperTurn, now())).changes > 0;
}

/** Note on the card what became of one call; `use` also uses it up (it went on to another card). Whether anything changed. */
export async function markPre(app: App, match: PreMatch, outcome: string, opts: { use?: boolean; failed?: boolean; executedByRun?: string } = {}) {
  const at = prePath(match);
  const release = opts.executedByRun ? `,'${at}.executedByRun',?,'${at}.releasedAt',?` : "";
  const used = opts.use ? `,'${at}.used',1` : "";
  const failed = opts.failed ? `,'${at}.executionFailed',1` : "";
  return (await run(app.db, `update asks set context=json_set(context,'${at}.outcome',?${release}${used}${failed})
    where id=?${opts.use ? ` and coalesce(json_extract(context,'${at}.used'),0)=0` : ""}`,
    outcome, ...(opts.executedByRun ? [opts.executedByRun, now()] : []), match.id)).changes > 0;
}

/** Whether `holder`'s own login for this command can be used here (the owner's is this machine's). */
export async function holderLogin(app: App, holder: string, kind: string) {
  if (holder !== OWNER) return usableCredential(app, holder, kind);
  return await availableLogin(app, OWNER, kind) && app.config.agents.accountIsolation !== "require" && app.config.security.egress.mode !== "all-sandboxed";
}

export const shownName = (app: App, user: string) => nameForOthers(app, user);

export function commandChoices(c: GateContext) {
  if (c.pre?.followUp) return [{ label: "只批本次", action: "approve" }, { label: "本次和后续一起批", action: "approve-follow" }];
  const once = { label: "只这一次", action: "approve" };
  if (c.operation?.dynamic) return c.groupChoice ? [once, { label: "这一轮的同类查询都通过", action: "run" }] : [once];
  const run = { label: "这次运行里的同类操作", action: "run" };
  if (c.effectChoices === "guest") return [
    { label: "只读，以后这类直接跑", action: "effect-read" },
    { label: "会改东西，这次可以", action: "effect-write" },
    ...(c.runChoice ? [{ label: "这次运行里都可以", action: "run" }] : []),
  ];
  if (c.effectChoices === "owner-lend") return [
    { label: "只读，以后直接用我的登录", action: "effect-read" },
    { label: "是写操作，只这一次", action: "effect-write" },
  ];
  const choices = [once];
  if (c.browser) {
    if (c.ownerChoices) choices.push({ label: "以后不再审批", action: "always" });
  } else if (c.judge) {
    if (c.keyed) choices.push({ label: "本轮对同一对象放行", action: "run" });
    if (c.remember && c.rememberChoice) choices.push({ label: rememberLabel(c.remember), action: c.rememberChoice === 1 ? "run" : "always" });
  } else if (c.lendChoice) {
    choices.push({ label: "这次运行里一律放行", action: "run" });
  } else {
    if (c.ownerChoices || c.runChoice) choices.push(run);
    if (c.ownerChoices) choices.push({ label: "以后按这条规则放行", action: "always" });
  }
  if (c.effectChoices === "judge") choices.push(
    { label: "只读，以后这类不用问", action: "effect-read" },
    { label: "是写操作", action: "effect-write" },
  );
  return choices;
}

export const effectChoice = (c: GateContext, index: number | null | undefined) => {
  if (!c.effectChoices || index == null) return;
  const action = commandChoices(c)[index]?.action;
  return action === "effect-read" ? "read" : action === "effect-write" ? "write" : undefined;
};
/** The judge's "以后不再审批": add its entry to the plugin's own text setting of the person whose call it judged. */
export async function rememberJudged(app: App, c: GateContext, by: string, runId: string | null) {
  const r = c.remember!, pluginId = c.judge!.split(":")[0], user = c.member ?? OWNER;
  const { getPlugin } = await import("../../modules/plugins/registry.ts");
  const { savePluginSettings } = await import("../../modules/plugins/settings.ts");
  const p = getPlugin(pluginId);
  const field = p.manifest.settings.find(x => x.key === r.setting);
  if (!field || field.type !== "text") throw new Error(`插件 ${pluginId} 没有文字设置 ${r.setting}`);
  const current = String((await p.env.settings(app, user))[r.setting] ?? "");
  const next = withEntry(current, r.value);
  if (next !== null) {
    await savePluginSettings(app, pluginId, p.manifest.settings, user, p.manifest.space?.id ?? "personal", { [r.setting]: next });
    await app.emit({ type: "plugin", plugin: pluginId, conversationId: "", settings: true });
  }
  await audit(app, by, "operation.remember", c.command, { plugin: pluginId, setting: r.setting, value: r.value, member: user, runId });
}

export async function runInfo(app: App, runId: string | null) {
  if (!runId) return null;
  const r = await one<{ title: string; kind: string; input: string }>(app.db, "select title, kind, input from runs where id = ?", runId);
  if (!r) return null;
  const input = safeJson(r.input) as { spec?: string; role?: string; rule?: { name?: string } };
  return { title: r.title, who: input.spec ?? input.role ?? r.kind, rule: input.rule?.name ?? null, link: await sourceLink(app, runId) };
}

/**
 * Where the approver sees what started a run: the Feishu message it answers (a wake or a background agent
 * takes its parent's), else its omem conversation, else the run itself.
 */
export async function sourceLink(app: App, runId: string): Promise<string> {
  let id: string | null = runId, conversation: string | undefined;
  for (let i = 0; id && i < 20; i++) {
    const r: { input: string; parent_id: string | null } | undefined = await one(app.db, "select input, parent_id from runs where id = ?", id);
    if (!r) break;
    const input = safeJson(r.input) as { conversationId?: string; threadId?: string; messageIds?: string[] };
    for (const m of [...(input.messageIds ?? [])].reverse()) {
      const url = await citationUrl(app, `msg:${m}`);
      if (url) return url;
    }
    conversation ??= input.conversationId ?? input.threadId;
    id = r.parent_id;
  }
  return webLink(app, conversation ? `#/ask/${encodeURIComponent(conversation)}` : `#/runs/${runId}`);
}

export async function settled(app: App, ask: Ask) {
  const by = ask.answeredBy ? (await findUser(app, ask.answeredBy) ? await nameForOthers(app, ask.answeredBy) : ask.answeredBy) : undefined;
  return ask.status === "cancelled" ? { kind: "expired" as const } : { kind: ask.approved ? ("approved" as const) : ("declined" as const), by, text: [ask.answer, ask.result].filter(Boolean).join("。") };
}

/** A late decision goes back to the requesting run or its original beneficiary. */
export async function tellRun(app: App, ask: Ask, c: GateContext, note: string) {
  const runId = ask.runId;
  const { notify } = await import("../../asks/notify.ts");
  const r = runId ? await one<{ input: string; user_id: string | null }>(app.db, "select input,user_id from runs where id = ?", runId) : undefined;
  const userId = c.beneficiaryId ?? r?.user_id ?? c.member ?? ask.userId;
  if (runId && (!r || !await canReadRun(app, userId, runId))) {
    return notify(app, { userId, title: "命令审批有了结果", body: "这次审批已结束，原运行的详情不可见。", urgency: "silent" });
  }
  const fallback = () => notify(app, { userId, title: "命令审批有了结果", body: note, link: runId ? `#/runs/${runId}` : "#/", urgency: c.approverName === "本人" ? "silent" : "later" });
  if (!r || !runId || (r.user_id && r.user_id !== userId)) return fallback();
  const input = safeJson(r.input) as { conversationId?: string; threadId?: string; spec?: string; itemStepApproval?: string };
  // An approval received while the original request is waiting still goes through signalDecision.
  // Once it is no longer waiting, don't start an untracked second attempt at this one-shot step.
  if (input.itemStepApproval) return notify(app, { userId, title: "事项步骤的命令审批有了结果",
    body: "原执行轮已不在等这项审批，不会自动再执行。请先核对步骤结果。", link: `#/runs/${runId}` });
  const conversationId = input.conversationId ?? input.threadId;
  const target = conversationId ? { conversationId } : input.spec ? { spec: input.spec, resumeRunId: runId } : null;
  if (!target) return fallback();
  try {
    const { fireWake } = await import("../../../loops/supervise/wakes.ts");
    const w = await fireWake(app, { note, target, setBy: { runId, agent: "命令审批" }, setAt: ask.createdAt, ...((c.pre?.followUp || c.pre?.guestTurn) && { separate: true }) });
    if (w.runId && ask.approved) await run(app.db, "update asks set context=json_set(context,'$.retryRunId',?) where id=?", w.runId, ask.id);
    if (w.skipped) await fallback();
  } catch (e) {
    console.warn(`[omem] 命令审批后唤醒运行 ${runId} 失败：${(e as Error).message}`);
    await fallback();
  }
}

/**
 * The owner told the conversation that this turn may use their login: the cards it is waiting on for calls made
 * for a colleague are approved as the owner, for the rest of the run where the card offers that. Cards for
 * calls a rule or the plugin holds (writes) stay.
 */
export async function releaseGuestCards(app: App, runId: string) {
  const { answerAsk } = await import("../../asks/asks.ts");
  const waiting = await all<{ id: string; context: string }>(app.db, `select id, context from asks where status='pending' and run_id=?
    and json_extract(context,'$.handler')='command-gate' and json_extract(context,'$.ruleId') like 'guest/%'`, runId);
  let released = 0;
  for (const row of waiting) {
    const c = safeJson(row.context) as GateContext;
    await answerAsk(app, row.id, { approved: true, by: OWNER, choice: c.runChoice ? (c.effectChoices === "guest" ? 2 : 1) : c.effectChoices === "guest" ? undefined : 0 }).then(() => { released++; }, () => { /* Expired or answered meanwhile. */ });
  }
  return released;
}
