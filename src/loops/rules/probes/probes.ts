import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one, run, dbTurn } from "../../../core/db.ts";
import { OWNER, userName } from "../../../core/users.ts";
import { audit, requirePerm } from "../../../kernel/identity/permissions.ts";
import { hostAccount, requireHostRun } from "../../../kernel/identity/space-jobs.ts";
import { runSubjects, runUser } from "../../../kernel/identity/run-subjects.ts";
import { COMMAND_OUTPUT_LIMIT, HttpError, now, sha256, truncate } from "../../../core/util.ts";
import { addRunEvent, createRun, getRun, setRunOutput, trackAbort, type Run } from "../../../kernel/agent/run/runs.ts";
import { fenced, type ScriptArgs, type ScriptRun, type ScriptTry, type TemporaryScript } from "../../../kernel/runs/script-watch.ts";
import { execScript, runtimeCommand } from "../script.ts";
import { PROBE_KEY } from "./probe-key.ts";
import { extend, extensions } from "../../../kernel/modules/extension-points.ts";
import { recordChoice, fingerprint } from "../../../context/items/choices.ts";

/**
 * 预查库 (docs/v2/loops/first-look.md): short read-only scripts the owner keeps by name — “查这个 UID 的账号状态”,
 * “看这个接口最近的报错数” — that run before an agent looks at a message, so the fast first look (and the
 * deeper run after it) starts with the facts in hand. Each probe has a name, one line on what it finds,
 * an optional regular expression (no match on the message: the probe is skipped; its groups go to the
 * script with the event), a runtime, its code, a timeout and `direct` (what it prints may be sent as is,
 * without a model).
 *
 * The safety line is the one rules with a script have (rules/script.ts): only the owner saves or changes
 * one, since it runs on this machine. It runs the same way — execScript: a directory of its own, a small
 * environment, the command rules in front of PATH, the event as JSON on stdin and in OMEM_EVENT (never
 * pasted into the code), output capped, killed at its timeout — and every run of one is a run of kind
 * `probe` (the first look's, or the rule's, as its parent). A probe failing or timing out never stops
 * what comes after: its result says so.
 *
 * Kept in `kv` under `rule-probe:<name>` (no table of its own: a few dozen at most).
 */

const KEY = PROBE_KEY;
/** What a probe's output may bring into a model's material or a message. */
export const PROBE_TEXT_LIMIT = 4000;
export const PROBE_TIMEOUT_MAX = 120;
/** The code a proposal may carry: the card shows all of it. */
export const PROPOSAL_CODE_MAX = 12_000;

const name = z.string().trim().min(1).max(40).regex(/^[\p{L}\p{N}_.-]+$/u, "名字只用文字、数字、下划线、点和短横线");
const regex = z.string().trim().max(500).refine((s) => {
  try {
    new RegExp(s, "iu");
    return true;
  } catch {
    return false;
  }
}, "匹配条件不是合法的正则表达式");

export const probeInputSchema = z.object({
  name,
  description: z.string().trim().min(1).max(200),
  match: regex.optional().transform((v) => v || undefined),
  runtime: z.enum(["node", "python", "bash"]),
  code: z.string().min(1).max(50_000),
  timeoutSec: z.number().int().min(1).max(PROBE_TIMEOUT_MAX).default(20),
  direct: z.boolean().default(false),
});
export type ProbeInput = z.input<typeof probeInputSchema>;
export type Probe = z.infer<typeof probeInputSchema> & { createdBy: string; createdAt: string; updatedAt: string; via?: string; proposedBy?: string };

export async function listProbes(app: App): Promise<Probe[]> {
  return (await all<{ value: string }>(app.db, "select value from kv where key like ? order by key", `${KEY}%`)).flatMap((r) => {
    try {
      return [JSON.parse(r.value) as Probe];
    } catch {
      return [];
    }
  });
}

export async function getProbe(app: App, probeName: string): Promise<Probe | null> {
  const row = await one<{ value: string }>(app.db, "select value from kv where key = ?", KEY + probeName);
  try {
    return row ? (JSON.parse(row.value) as Probe) : null;
  } catch {
    return null;
  }
}

export async function requireProbe(app: App, probeName: string) {
  const p = await getProbe(app, probeName);
  if (!p) throw new HttpError(404, `没有叫「${probeName}」的预查`);
  return p;
}

/** Only the owner saves or changes a probe: its code runs on this machine. `via`: how it came (an accepted proposal). */
export async function saveProbe(app: App, input: ProbeInput, actor: string, via?: string, proposedBy?: string): Promise<Probe> {
  if (actor !== OWNER) throw new HttpError(403, "预查只能由本人保存或修改：它的代码在这台机器上执行");
  const p = probeInputSchema.parse(input);
  runtimeCommand(p.runtime);
  const before = await getProbe(app, p.name);
  const saved: Probe = { ...p, ...((proposedBy ?? before?.proposedBy) && { proposedBy: proposedBy ?? before?.proposedBy }), createdBy: before?.createdBy ?? actor, createdAt: before?.createdAt ?? now(), updatedAt: now(), ...(via ?? before?.via ? { via: via ?? before?.via } : {}) };
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", KEY + p.name, JSON.stringify(saved));
  return saved;
}

export async function deleteProbe(app: App, probeName: string, actor: string) {
  if (actor !== OWNER) throw new HttpError(403, "预查只能由本人删除");
  if (!(await run(app.db, "delete from kv where key = ?", KEY + probeName)).changes) throw new HttpError(404, `没有叫「${probeName}」的预查`);
}

/** What a probe's regex took from the first message it matched: the whole match ("0"), numbered and named groups. */
export type Captures = Record<string, string>;
export function matchProbe(p: Pick<Probe, "match">, texts: string[]): { matched: boolean; captures: Captures; text: string | null } {
  if (!p.match) return { matched: true, captures: {}, text: texts[0] ?? null };
  const re = new RegExp(p.match, "iu");
  for (const t of texts) {
    const m = re.exec(t);
    if (!m) continue;
    const captures: Captures = {};
    m.forEach((v, i) => {
      if (v !== undefined) captures[String(i)] = v;
    });
    for (const [k, v] of Object.entries(m.groups ?? {})) if (v !== undefined) captures[k] = v;
    return { matched: true, captures, text: t };
  }
  return { matched: false, captures: {}, text: null };
}

/** One probe's result, as later steps (the first look, the deep run, a rule's next actions) read it. */
export type ProbeResult = {
  name: string;
  description: string;
  /** Not run: no match, or the probe is gone. */
  skipped?: string;
  ok: boolean;
  output: string;
  ms: number;
  timedOut?: boolean;
  exitCode?: number | null;
  direct: boolean;
  runId?: string;
};

/**
 * Run probes by name for one event: each that matches gets a run of its own (kind probe) and runs now,
 * all of them side by side; none blocks the others or what comes after. `texts`: the message texts the
 * regex is tried on (the triggering message, or a 关注's merged ones).
 */
export async function runProbes(app: App, o: { names: string[]; event: Record<string, unknown>; texts: string[]; parentId?: string | null; spaceId: string; userId?: string; signal?: AbortSignal; title?: string }): Promise<ProbeResult[]> {
  return Promise.all([...new Set(o.names)].map((n) => dbTurn(() => runOne(app, n, o))));
}

export const PROBE_NO_MATCH = "消息不匹配它的条件，没有执行";

async function runOne(app: App, probeName: string, o: Parameters<typeof runProbes>[1]): Promise<ProbeResult> {
  const p = await getProbe(app, probeName);
  if (!p) return { name: probeName, description: "", skipped: "预查库里没有这个名字（可能被删了）", ok: false, output: "", ms: 0, direct: false };
  const m = matchProbe(p, o.texts);
  if (!m.matched) return { name: p.name, description: p.description, skipped: PROBE_NO_MATCH, ok: false, output: "", ms: 0, direct: p.direct };
  const event = { ...o.event, captures: m.captures };
  const r = await createRun(app, {
    kind: "probe", taken: true,
    spaceId: o.spaceId,
    title: truncate(`预查「${p.name}」${o.title ? `：${o.title}` : ""}`, 80),
    input: { probe: p.name, runtime: p.runtime, timeoutSec: p.timeoutSec, captures: m.captures, matched: m.text ? truncate(m.text, 300) : null },
    parentId: o.parentId ?? null,
    userId: o.userId ?? (o.parentId ? await runUser(app, o.parentId) : (await hostAccount(app)).userId),
  });
  return execute(app, r, p, event, o.signal);
}

/** Why a script failed, in one line: a stack trace has it after the source line (node) or at the end (python), not at the start. */
const reasonOf = (text: string) => text.split("\n").findLast((l) => /^\s*[\w.]*(Error|Exception)\b.*:/.test(l))?.trim() ?? text;

type RunnableProbe = Pick<Probe, "name" | "description" | "runtime" | "code" | "timeoutSec" | "direct" | "proposedBy"> & { temporary?: true };

/** Inline code never acquires the permissions or identity of a saved probe. */
async function timedProbe(app: App, name: string, temporary?: TemporaryScript): Promise<RunnableProbe> {
  if (!temporary) return requireProbe(app, name);
  return { name, description: "临时观测", runtime: temporary.runtime, code: temporary.code,
    timeoutSec: temporary.timeout_sec, direct: false, temporary: true };
}

/** The code itself, inside a run that is already there. */
async function runCode(app: App, at: { runId: string; spaceId: string; signal?: AbortSignal; outputLimit?: number }, p: RunnableProbe, event: Record<string, unknown>) {
  if (p.temporary) {
    const account = await requireHostRun(app, at.runId);
    const subjects = await runSubjects(app, at.runId);
    if (subjects.identityId !== account.userId || subjects.beneficiaryId !== account.userId || account.runSpace !== at.spaceId)
      throw new HttpError(403, "临时观测的账号或空间已变化");
  }
  if (p.proposedBy) {
    const requester = await runUser(app, at.runId);
    if (requester !== p.proposedBy && requester !== (await hostAccount(app)).userId)
      throw new HttpError(403, "这项预查由其他成员提议，不能在你的账号里执行");
  }
  const stdin = JSON.stringify(event);
  const out = await execScript(app, {
    ...at, observationOnly: p.temporary, runtime: p.runtime, code: p.code, timeoutSec: p.timeoutSec, stdin,
    env: { OMEM_EVENT: stdin, OMEM_CAPTURES: JSON.stringify(event.captures ?? {}), OMEM_ARGS: JSON.stringify(event.args ?? {}), OMEM_PROBE: p.name },
  });
  const ok = out.code === 0 && !out.timedOut && !at.signal?.aborted;
  const error = ok ? null : out.timedOut ? `超过 ${p.timeoutSec} 秒没结束，已停止` : at.signal?.aborted ? "已取消" : `退出码 ${out.code}：${truncate(reasonOf(out.stderr.trim() || out.stdout.trim()), 300)}`;
  return { out, ok, error };
}

/**
 * A probe run created just now (`taken`: the worker never sees it waiting), run here, closed here.
 * `whole`: takes an output longer than a run keeps (`outputLimit`); the run then has its beginning.
 */
async function execute(app: App, r: Run, p: RunnableProbe, event: Record<string, unknown>, signal?: AbortSignal, whole?: { outputLimit: number; stdout: string }): Promise<ProbeResult> {
  await app.emit({ type: "run", runId: r.id, status: "running" });
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener("abort", stop, { once: true });
  const untrack = trackAbort(r.id, controller);
  let result: ProbeResult;
  try {
    const { out, ok, error } = await runCode(app, { runId: r.id, spaceId: r.spaceId ?? "personal", signal: controller.signal, outputLimit: whole?.outputLimit }, p, event);
    if (whole) whole.stdout = out.stdout;
    const text = (ok ? out.stdout : out.stderr || out.stdout).trim();
    result = { name: p.name, description: p.description, ok, output: truncate(text, PROBE_TEXT_LIMIT), ms: out.ms, timedOut: out.timedOut, exitCode: out.code, direct: p.direct, runId: r.id };
    await setRunOutput(app, r.id, { exitCode: out.code, timedOut: out.timedOut, ms: out.ms, stdout: truncate(out.stdout, COMMAND_OUTPUT_LIMIT), stderr: out.stderr });
    const status = controller.signal.aborted ? "cancelled" : ok ? "done" : "failed";
    await addRunEvent(app, r.id, ok ? "status" : "error", ok ? { text: `预查完成（${out.ms} 毫秒）` } : { message: error });
    await run(app.db, "update runs set status = ?, error = ?, finished_at = ? where id = ?", status, error, now(), r.id);
    await app.emit({ type: "run", runId: r.id, status });
  } catch (e) {
    const message = (e as Error).message;
    result = { name: p.name, description: p.description, ok: false, output: truncate(message, 500), ms: 0, direct: p.direct, runId: r.id };
    await addRunEvent(app, r.id, "error", { message });
    await run(app.db, "update runs set status = 'failed', error = ?, finished_at = ? where id = ?", message, now(), r.id);
    await app.emit({ type: "run", runId: r.id, status: "failed" });
  } finally {
    signal?.removeEventListener("abort", stop);
    untrack();
  }
  return result;
}

/** A probe run the worker found queued (a restart cut it off): its caller starts it again, this one ends. */
export function orphanProbe(r: Run) {
  return { skipped: `预查「${String(r.input.probe ?? "")}」在服务重启时中断；用到它的那一步会重新跑` };
}

/** Try a probe (saved or not yet) on a sample event: what it prints and how long it took. Owner only, checked by the caller. */
export async function tryProbe(app: App, input: ProbeInput, event: Record<string, unknown>, texts: string[]) {
  const { userId, spaceId } = await hostAccount(app);
  const p = { ...probeInputSchema.parse(input), createdBy: userId, createdAt: now(), updatedAt: now() } satisfies Probe;
  const m = matchProbe(p, texts);
  if (!m.matched) return { matched: false, captures: {}, ok: false, output: "", stderr: "", exitCode: null, timedOut: false, ms: 0, runId: null };
  const r = await createRun(app, { kind: "probe", taken: true, spaceId, title: truncate(`试跑预查「${p.name}」`, 80), input: { probe: p.name, runtime: p.runtime, timeoutSec: p.timeoutSec, captures: m.captures, trial: true }, userId });
  const res = await execute(app, r, p, { ...event, captures: m.captures });
  const out = (await getRun(app, r.id)).output as { stdout?: string; stderr?: string };
  return { matched: true, captures: m.captures, ok: res.ok, output: out.stdout ?? "", stderr: out.stderr ?? "", exitCode: res.exitCode ?? null, timedOut: !!res.timedOut, ms: res.ms, runId: r.id };
}

/** Probe results as material: each with what it is for, its output, or why there is none. */
export function probesText(results: ProbeResult[], limit = PROBE_TEXT_LIMIT) {
  return results
    .map((r) => `- 预查「${r.name}」（${r.description || "没有说明"}）：${r.skipped ? r.skipped : r.ok ? `${r.ms} 毫秒\n${fenced(r.output || "（没有输出）", limit)}` : `${r.timedOut ? "超时" : "失败"}${r.output ? `\n${fenced(r.output, 600)}` : ""}`}`)
    .join("\n");
}

// ------------------------------------------------------------------ run on a timer (a wake's on_script, a metric taken by a script)

const timed = (args: ScriptArgs, via: ScriptTry["via"] = "wake") => ({ kind: "watch", via, at: now(), args, captures: {} });

/** One of a wake's repeated checks, inside the wake's own run. `match` is about messages: not looked at here. */
export async function checkProbe(app: App, probeName: string, args: ScriptArgs, at: { runId: string; spaceId: string; signal?: AbortSignal }, temporary?: TemporaryScript): Promise<ScriptRun> {
  const { out, ok, error } = await runCode(app, at, await timedProbe(app, probeName, temporary), timed(args));
  return { ok, output: out.stdout.trim(), ms: out.ms, ...(error ? { error } : {}) };
}

/** One run of it as a probe run of its own: the check made while a wake is being set, a metric's numbers. */
export async function tryProbeOnce(app: App, probeName: string, args: ScriptArgs, at: ScriptTry, temporary?: TemporaryScript): Promise<ScriptRun & { runId: string }> {
  const p = await timedProbe(app, probeName, temporary);
  const r = await createRun(app, { kind: "probe", taken: true, spaceId: at.spaceId, title: truncate(at.title, 80), input: { probe: p.name, runtime: p.runtime, timeoutSec: p.timeoutSec, args }, parentId: at.parentId, userId: at.userId });
  const whole = { outputLimit: at.outputLimit ?? COMMAND_OUTPUT_LIMIT, stdout: "" };
  const result = await execute(app, r, p, timed(args, at.via), undefined, whole);
  return { ok: result.ok, output: whole.stdout.trim(), ms: result.ms, runId: r.id, ...(result.ok ? {} : { error: (await getRun(app, r.id)).error ?? "没有跑成" }) };
}

// ------------------------------------------------------------------ proposals

/** A proposal the owner has not answered: a wake may already wait on the script (`on_script`). */
const PROPOSED = "rule-probe-proposed:";
export const probeProposed = async (app: App, probeName: string) => !!await one(app.db, "select 1 from kv where key = ?", PROPOSED + probeName);

export const proposalSchema = z.object({
  name,
  description: z.string().trim().min(1).max(200),
  match: regex.optional(),
  runtime: z.enum(["node", "python", "bash"]),
  code: z.string().min(1).max(PROPOSAL_CODE_MAX),
  why: z.string().trim().min(1).max(600),
  timeout_sec: z.number().int().min(1).max(PROBE_TIMEOUT_MAX).optional(),
  direct: z.boolean().optional(),
  /** New code for a probe already in the library; `base` (set by the host): the saved version it was written against. */
  replace: z.boolean().optional(),
  base: z.string().optional(),
});
export type Proposal = z.infer<typeof proposalSchema> & { proposedBy?: string };

export type ProposalDecision = { saved: boolean; by: string; at: string; note: string };
export type ProbeProposalChannel = {
  send(app: App, from: { runId: string | null; conversationId?: string | null }, proposal: Proposal): Promise<{ inGroup: boolean }>;
};
declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { probeProposalCards: ProbeProposalChannel }
}
export const probeProposalChannel = () => extensions("probeProposalCards")[0];
export function registerProbeProposalChannel(module: string, channel: ProbeProposalChannel) {
  extend(module, "probeProposalCards", channel);
}

/** `propose_probe`: the assistant suggests a probe; the owner gets a card with all its code. */
export async function proposeProbe(app: App, from: { runId: string | null; conversationId?: string | null }, raw: unknown) {
  const { base: _, ...asked } = proposalSchema.parse(raw);
  const requester = await runUser(app, from.runId);
  await requirePerm(app, requester, "rules.probes.suggest");
  const member = requester !== (await hostAccount(app)).userId;
  if (member) {
    const subjects = from.runId && await runSubjects(app, from.runId);
    if (!subjects || subjects.identityId !== requester || subjects.beneficiaryId !== requester)
      throw new HttpError(403, "代办任务不能提议预查");
    // Separate members' names even when the visible part must be shortened.
    asked.name = asked.name.slice(0, 23) + "-" + sha256(JSON.stringify([requester, asked.name])).slice(0, 16);
    asked.why = `提议人 ${(await userName(app, requester)).slice(0, 60)}。保存不代表同意执行。${asked.why}`.slice(0, 600);
  }
  const known = await getProbe(app, asked.name);
  if (member && known && known.proposedBy !== requester) throw new HttpError(403, "只能提议修改自己提交的脚本");
  // What a change does not mention stays as it was saved.
  const p: Proposal = known && asked.replace ? { ...asked, match: asked.match ?? known.match, timeout_sec: asked.timeout_sec ?? known.timeoutSec, direct: asked.direct ?? known.direct, base: known.updatedAt } : asked;
  if (known && !p.replace) throw new HttpError(409, `预查库里已经有「${p.name}」：换个名字；要改它的代码，传 replace: true`);
  if (!known && p.replace) throw new HttpError(404, `预查库里没有「${p.name}」，新的不用传 replace`);
  const { fingerprint, mayPropose } = await import("../../../context/items/choices.ts");
  const may = await mayPropose(app, OWNER, "probe", fingerprint(p.name));
  if (!may.ok) throw new HttpError(409, `不再提这个预查：${may.why}`);
  // Checked before it reaches the owner: a proposal that cannot be saved is no proposal.
  probeInputSchema.parse({ ...p, timeoutSec: p.timeout_sec });
  runtimeCommand(p.runtime);
  const channel = probeProposalChannel();
  if (!channel) throw new HttpError(400, "主机器人还不知道你是谁，没法发只给你看的卡片");
  if (member) p.proposedBy = requester;
  const sent = await channel.send(app, from, p);
  await audit(app, requester, "probe.propose", p.name, { runId: from.runId, replace: !!known });
  if (!known) await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", PROPOSED + p.name, now());
  if (from.runId) await addRunEvent(app, from.runId, "status", { text: `提议了预查「${p.name}」，等本人在卡片上决定` });
  if (member) return `已将预查「${p.name}」的完整代码交给本机账号持有人确认。仅提交草稿，没有执行。`;
  return `已把预查「${p.name}」连同完整代码发给本人（${sent.inGroup ? "群里只有本人看得到的卡片" : "私聊卡片"}）。本人点“保存”后${known ? "才换成新代码，之前照旧代码跑；点“不要”就保留旧的" : "它才进预查库；点“不要”以后不再提同名的。要靠它定时查的，现在就可以用 wake 的 on_script 设上，保存以后开始查"}。`;
}

/** The owner pressed 保存 or 不要 on a proposal card (lark-actions.ts). Returns the card to show instead. */
export async function decideProposal(app: App, payload: { proposal: Proposal }, act: string, by: string): Promise<ProposalDecision> {
  const p = proposalSchema.parse(payload.proposal);
  const { proposedBy } = payload.proposal;
  const holder = (await hostAccount(app)).userId;
  if (act === "save" && proposedBy) await requirePerm(app, proposedBy, "rules.probes.suggest");
  const at = now();
  await run(app.db, "delete from kv where key = ?", PROPOSED + p.name);
  const current = await getProbe(app, p.name);
  if (act === "save" && (current?.updatedAt !== p.base || (proposedBy && current && current.proposedBy !== proposedBy)))
    return { saved: false, by, at, note: "提出以后这个脚本又改过或删了，没有覆盖；要用这版就让助手重新提" };
  if (act === "save") {
    await saveProbe(app, { name: p.name, description: p.description, match: p.match, runtime: p.runtime, code: p.code, timeoutSec: p.timeout_sec, direct: p.direct }, holder, "proposal", proposedBy);
    await audit(app, holder, "probe.save", p.name, { proposedBy });
    return { saved: true, by, at, note: p.replace ? "已换成新代码" : "已进预查库" };
  }
  if (p.replace) return { saved: false, by, at, note: "保留原来的代码" };
  await recordChoice(app, { userId: OWNER, kind: "probe", target: fingerprint(p.name), choice: "drop", via: "lark-card", reason: truncate(p.description, 200) });
  return { saved: false, by, at, note: "以后不再提同名的预查" };
}

// ------------------------------------------------------------------ a rule's step outputs

/** What a probe or a script step of a rule printed, for the actions after it (rules/actions.ts). */
export type StepOutput = { from: "probe" | "script"; name: string; ok: boolean; text: string; skipped?: string; ms?: number; runId?: string };

/** Step outputs as material or a message body: fenced, cut to `limit` each, never raw HTML or Markdown. */
export function stepOutputsText(outs: StepOutput[], limit = PROBE_TEXT_LIMIT) {
  return outs
    .map((o) => `- ${o.from === "probe" ? "预查" : "脚本"}「${o.name}」：${o.skipped ? o.skipped : `${o.ok ? "完成" : "失败"}${o.ms !== undefined ? `（${o.ms} 毫秒）` : ""}\n${fenced(o.text || "（没有输出）", limit)}`}`)
    .join("\n");
}
