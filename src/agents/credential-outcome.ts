import { z } from "zod";
import type { App } from "../core/app.ts";
import { one, run } from "../core/db.ts";
import { COMMAND_OUTPUT_LIMIT, now } from "../core/util.ts";
import { applicationUrl, recordAccess } from "./credential-access.ts";
import { credentialMethods, type CredentialCommand, type CredentialOutcome } from "./credential-registry.ts";
import { canStartLogin, credentialHold, expireCommandCredential, renewableLogin, startCredentialLogin } from "./credentials.ts";
import { waitForCredential } from "./credential-wait.ts";
import { reportTrouble, undeclaredDenial } from "./run-trouble.ts";
import { digest, executableName, field } from "./operation-policy.ts";

import type { ToolContext } from "./tools.ts";
import { nameForOthers, OWNER, userName } from "../core/users.ts";

export function reportable(ctx: ToolContext) {
  return ctx.actor === "agent" && !!ctx.runId && !ctx.shadow && !ctx.boardAccess && !ctx.view && ctx.role !== "guest" && ctx.commandHomeUser !== null &&
    (ctx.commandHomeUser ?? OWNER) === (ctx.userId ?? OWNER);
}

/**
 * A turn of the owner's assistant answering a colleague who is not an omem user (a group the owner is in,
 * sessions.ts `guestTurn`): it has no command login of its own. A command a credential plugin declares
 * runs on the owner's login only after the owner approves that call (command-gate.ts).
 */
export function guestCredential(ctx: ToolContext, name: string, args: string[] = []) {
  if (ctx.commandHomeUser !== null || ctx.actor !== "agent" || !ctx.runId || ctx.role === "guest" || ctx.shadow || ctx.view || ctx.boardAccess ||
      (ctx.userId ?? OWNER) !== OWNER) return undefined;
  return credentialCommand(name, args);
}

/**
 * A member's run whose AI backend borrows the owner's login (the run is in the owner's HOME or sandbox):
 * the AI quota is the owner's, but a command a credential plugin declares still uses the requester's
 * own login, read or write, in his account sandbox. Without his login he is asked to log in; only a
 * read-only command with the owner fallback on may use the owner's.
 */
export function borrowedAiLogin(ctx: ToolContext) {
  const requester = ctx.userId ?? OWNER;
  return requester !== OWNER && ctx.commandHomeUser === OWNER && ctx.actor === "agent" && !!ctx.runId &&
    !ctx.shadow && !ctx.boardAccess && !ctx.view && ctx.role !== "guest";
}

export const outcomeSchema = z.object({
  command: z.string().min(1).max(100), args: z.array(z.string().max(100_000)).max(10_000),
  code: z.number().int(), output: z.string().max(COMMAND_OUTPUT_LIMIT),
}).strict();

/**
 * The declaration this invocation belongs to: same executable, and of those that name a subcommand
 * prefix the longest one the arguments start with; one without a prefix takes the rest.
 */
export function credentialCommand(name: string, args: string[] = []) {
  let best: { method: ReturnType<typeof credentialMethods>[number]; command: CredentialCommand } | undefined;
  let depth = -1;
  const parsed = credentialArgs(args);
  for (const method of credentialMethods()) {
    for (const command of method.provides.commands) {
      if (executableName(command.name) !== executableName(name)) continue;
      const d = command.subcommand?.length ?? 0;
      if (d <= depth || (command.subcommand && !parsed.matches({ subcommand: command.subcommand }))) continue;
      best = { method, command };
      depth = d;
    }
  }
  return best;
}

export function credentialArgs(args: string[]) {
  const options = new Map<string, string | true>();
  for (const [i, arg] of args.entries()) {
    if (arg === "--") break;
    const flag = /^--?([\w-]+)(?:=([\s\S]*))?$/.exec(arg);
    if (flag) {
      const next = args[i + 1];
      options.set(flag[1]!, flag[2] ?? (next !== undefined && !next.startsWith("-") ? next : true));
    }
  }
  // Words that are not options; `value` when the word may be the value of the option right before it.
  const words = args.flatMap((a, i) => a.startsWith("-") ? [] : [{ word: a, value: i > 0 && /^--?[\w-]+$/.test(args[i - 1]!) }]);
  /** The subcommand starts at the first word, or after global options and their values (`--site cn log …`). */
  function subcommandAt(sub: string[]) {
    for (let k = 0; k + sub.length <= words.length; k++) {
      if (sub.every((w, j) => words[k + j]!.word === w)) return true;
      if (!words[k]!.value) return false;
    }
    return false;
  }
  function matches(match: NonNullable<CredentialCommand["readOnly"]>[number]) {
    if (match.subcommand && !subcommandAt(match.subcommand)) return false;
    if (match.args && (match.args.length !== args.length || match.args.some((w,i) => w !== args[i]))) return false;
    return Object.entries(match.options ?? {}).every(([k,v]) => typeof v === "boolean" ? v === options.has(k) : v === options.get(k));
  }
  return { matches, options };
}

/** Switches that take no value in most command-line tools: the word after one is not its value. */
const SWITCHES = new Set(["json", "j", "debug", "verbose", "quiet", "yes", "dry-run", "no-color", "pretty", "nomask"]);

/**
 * The first `n` words of the subcommand, for showing a call to people (`bytedcli --site cn --json tcc config get`
 * shows as `tcc config`): option values are left out, a word after a common switch is kept.
 */
export function commandWords(args: string[], n = 2) {
  const end = args.indexOf("--");
  const list = end < 0 ? args : args.slice(0, end);
  const words = list.filter((a, i) => {
    if (a.startsWith("-")) return false;
    const flag = i > 0 ? /^--?([\w-]+)$/.exec(list[i - 1]!) : null;
    return !flag || SWITCHES.has(flag[1]!);
  });
  return (words.length ? words : list.filter((a) => !a.startsWith("-"))).slice(0, n);
}

export function commandResource(command: CredentialCommand, args: string[], { matches, options } = credentialArgs(args)) {
  for (const { match, key } of command.resource ?? []) {
    if (!matches(match)) continue;
    let complete = true;
    const resource = key.replace(/\{option\.([\w-]+)\}/g, (_, opt: string) => {
      const value = options.get(opt);
      if (typeof value === "string" && value) return value;
      complete = false;
      return "";
    });
    if (complete && resource.length <= 1024) return resource;
  }
}

function parseObject(s: string): object | undefined {
  try {
    const data: unknown = JSON.parse(s);
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch { /* The command may also print human-readable diagnostics. */ }
}
// A line that wraps the JSON in text, as some tools print errors: `错误: {...} (errno=401)`.
function embeddedObject(line: string) {
  const start = line.indexOf("{"), end = line.lastIndexOf("}");
  return start >= 0 && end > start ? parseObject(line.slice(start, end + 1)) : undefined;
}
const matches = (json: object, p: CredentialOutcome) => {
  const value = field(json, p.json);
  if ("contains" in p) return typeof value === "string" && value.includes(p.contains);
  return "present" in p ? value !== undefined && value !== null && value !== "" : value === p.equals;
};
/**
 * A refusal any tool may print in its error JSON, read when the plugin declared nothing that matched: the
 * error's own message field says "permission denied" or the like (`{"error":{"message":"X API error:
 * Permission Denied"}}`). Only the fields that name the failure, never data the command printed (log lines
 * holding those words), and never a missing login (401 / unauthorized goes to the plugin's declarations).
 */
const GENERIC_DENIAL = /permission[ _-]?denied|access[ _-]?denied|\bforbidden\b|no[ _-]permission|not[ _-]authori[sz]ed|insufficient[ _-]permission|没有权限|无权限|权限不足|无访问权限|没有访问权限/i;
const ERROR_TEXT = ["message", "msg", "errmsg", "err_msg", "error_msg", "errorMessage", "error_message"];
function genericDenial(json: Record<string, unknown>) {
  const texts: unknown[] = [];
  const error = json.error ?? json.err;
  if (typeof error === "string") texts.push(error);
  else if (error && typeof error === "object") for (const key of ERROR_TEXT) texts.push((error as Record<string, unknown>)[key]);
  // A top-level message only with a failure beside it: success JSON may carry a message too.
  const failed = error != null || json.success === false || json.ok === false || /^(error|fail(ed|ure)?)$/i.test(String(json.status ?? ""));
  if (failed) for (const key of ERROR_TEXT) texts.push(json[key]);
  return texts.some(t => typeof t === "string" && t.length <= 2000 && GENERIC_DENIAL.test(t));
}

/** `failed`: the command exited non-zero, so a refusal shaped like any tool's also counts (genericDenial). */
export function classifyFailure(command: CredentialCommand, output: string, failed = false) {
  let json = parseObject(output);
  if (!json) {
    const lines = output.split("\n").reverse();
    for (const line of lines) if ((json = parseObject(line))) break;
    if (!json) for (const line of lines) if ((json = embeddedObject(line))) break;
  }
  if (json && command.outcomes) {
    for (const reason of Object.keys(command.outcomes) as (keyof typeof command.outcomes)[]) {
      if (reason === "applyUrl" || !command.outcomes[reason]?.some(p => matches(json!, p))) continue;
      // Several places where the tool may put the link (one per kind of failure): the first that holds one.
      const paths = [command.outcomes.applyUrl ?? []].flat();
      let applyUrl: string | null = null;
      for (const path of paths) if ((applyUrl = applicationUrl(field(json, path)))) break;
      return { reason, applyUrl };
    }
  }
  if (failed && json && genericDenial(json as Record<string, unknown>)) return { reason: "denied" as const, applyUrl: null };
  return { reason: "failed" as const, applyUrl: null };
}

/**
 * A member's write command his own login had no permission for, by member, command kind and exact
 * arguments, for a day: running the very same command again asks the owner whether it may run on his
 * login this once (credential-execution.ts ownerWriteExecution). Kept in memory: after a restart the
 * member's login is simply tried first again.
 */
const deniedWrites = new Map<string, number>();
const DENIED_WRITE_MS = 86_400_000;
const deniedKey = (user: string, kind: string, args: string[]) => [user, kind, digest(args)].join("\n");
export function deniedWrite(user: string, kind: string, args: string[]) {
  const at = deniedWrites.get(deniedKey(user, kind, args));
  return !!at && Date.now() - at < DENIED_WRITE_MS;
}
export function clearDeniedWrite(user: string, kind: string, args: string[]) { deniedWrites.delete(deniedKey(user, kind, args)); }

/** Why a credential command failed, as the plugin's outcomes or the agent's report (report_command_trouble) say. */
export type CommandTrouble = { reason: "denied" | "expired" | "unauthenticated"; applyUrl: string | null };

/**
 * The last few credential commands of a run: whose login ran them, how they ended and the tail of what they
 * printed. The agent may say why one failed (report_command_trouble), and the host checks that against
 * these. In memory: a report is about a command the run has just run, and a restart starts a new run.
 */
export type ExecutedCommand = { holder: string; command: string; args: string[]; key: string; code: number; output: string;
  reason?: ReturnType<typeof classifyFailure>["reason"]; at: number; remind: boolean; onBehalf: boolean; reported?: boolean };
const executed = new Map<string, ExecutedCommand[]>();
const EXECUTED_KEEP = 8, EXECUTED_MS = 30 * 60_000, EXECUTED_RUNS = 1000;
const baseName = (command: string) => executableName(command.split(/[\\/]/).pop() ?? command);
function rememberExecuted(runId: string, e: ExecutedCommand) {
  const list = (executed.get(runId) ?? []).filter(x => Date.now() - x.at < EXECUTED_MS);
  executed.delete(runId);
  executed.set(runId, [...list, e].slice(-EXECUTED_KEEP));
  // Oldest runs first (Map keeps insertion order, and a run moves to the end on each command).
  for (const id of executed.keys()) { if (executed.size <= EXECUTED_RUNS) break; executed.delete(id); }
}
/** What this run recently ran, newest first; only `command` and `args` exactly as run when given. */
export function executedCommands(runId: string, command?: string, args?: string[]) {
  const key = args && digest(args);
  return (executed.get(runId) ?? []).filter(e => Date.now() - e.at < EXECUTED_MS &&
    (command === undefined || baseName(e.command) === baseName(command)) && (key === undefined || e.key === key)).reverse();
}
/** The hint under a credential command that failed for a reason omem did not recognize. */
export const TROUBLE_HINT = "这条命令失败了，omem 没认出原因。输出如果说的是没登录、登录过期或没有权限（包括给了申请链接），调用 omem 工具 report_command_trouble 报告，命令和参数照抄刚才运行的；omem 会发登录或申请链接，按设置换有权限的登录重查。";

/**
 * onBehalf: the run works as this person with their consent (rules/run-as.ts): their login is waited for like one's own.
 * `verdict`: the agent's reading of a failure omem did not recognize (credential-report.ts), acted on as if the
 * plugin's outcomes had said so; the execution itself was recorded when it ended.
 */
export async function credentialOutcome(app: App, user: string, runId: string, req: z.infer<typeof outcomeSchema>, remind = true, onBehalf = false,
  verdict?: CommandTrouble): Promise<{ reason?: ReturnType<typeof classifyFailure>["reason"]; applyUrl?: string | null; notice?: string }> {
  const entry = credentialCommand(req.command, req.args);
  if (!entry) return {};
  const { method, command } = entry;
  const resource = commandResource(command, req.args);
  const record = (reason?: ExecutedCommand["reason"]) => rememberExecuted(runId, { holder: user, command: req.command, args: [...req.args], key: digest(req.args),
    code: req.code, output: req.output, reason, at: Date.now(), remind, onBehalf });
  // A tool that exits 0 but whose JSON matches a declared denial (an access check refused the call) did not succeed.
  const refused = !verdict && req.code === 0 && !!req.output && classifyFailure(command, req.output).reason === "denied";
  if (!verdict && req.code === 0 && !refused) {
    record();
    if (resource) recordAccess(app, method.kind, resource, user, true, runId);
    run(app.db, "update credential_holds set last_used_at=? where user_id=? and kind=?", now(), user, method.kind);
    return {};
  }
  const result = verdict ?? classifyFailure(command, req.output, true);
  if (!verdict) record(result.reason);
  if (result.reason === "failed") {
    const trouble = undeclaredDenial(command.name, commandWords(req.args, 4), req.output);
    if (trouble) reportTrouble(app, runId, trouble);
    return { ...result, notice: TROUBLE_HINT };
  }
  let notice: string | undefined;
  if (result.reason === "expired" || result.reason === "unauthenticated") {
    // A conversation is stuck on it: omem starts the login now (the card carries the official link)
    // and the conversation goes on once it works (credential-wait.ts). Otherwise only a reminder.
    const requester = one<{ user_id: string | null }>(app.db, "select user_id from runs where id = ?", runId)?.user_id ?? user;
    const renews = renewableLogin(user, method, credentialHold(app, user, method.kind));
    // Only one's own login (or the owner's): a lender is not asked to log in because a borrower's command failed.
    const waits = remind && (user === requester || user === OWNER || onBehalf) && canStartLogin(app, user, method) && waitForCredential(app, user, method.kind, runId, requester);
    await expireCommandCredential(app, user, method, remind && (!waits || renews));
    if (renews) {
      if (remind) notice = `${method.name}的访问令牌不可用，omem 会先自动续签。不要让对方重新登录；只有续签凭据确认失效才会发授权通知。`;
    } else if (waits) {
      startCredentialLogin(app, user, method.kind, `运行 ${command.name} 时${method.name}报告${result.reason === "expired" ? "登录过期" : "没有登录"}。`)
        .catch(() => { /* Reported to them by the login itself. */ });
      notice = `已把${method.name}的登录链接发给${userName(app, user)}，授权完成后这段对话会自动接着做。不要自己发起登录，也不要为等授权设唤醒或轮询；先把这次没查到的告诉对方。`;
    }
  }
  if (resource && result.reason === "denied") recordAccess(app, method.kind, resource, user, false, runId, result.applyUrl ?? undefined);
  // A member's own write (not a declared read) that his login may not do: the owner can be asked to run it once.
  if (result.reason === "denied" && remind && user !== OWNER && app.config.credentials.ownerFallback &&
      !command.readOnly?.find(credentialArgs(req.args).matches)) {
    for (const [key, at] of deniedWrites) if (Date.now() - at >= DENIED_WRITE_MS) deniedWrites.delete(key);
    deniedWrites.set(deniedKey(user, method.kind, req.args), Date.now());
    notice = (notice ? notice + " " : "") + `这是写操作。可以先让${userName(app, user)}自己申请权限；要请${nameForOthers(app, OWNER)}用他的${method.name}执行这一次，就原样再运行同一条命令，omem 会发卡片请他批准（只对这一次有效）。`;
  }
  return notice ? { ...result, notice } : result;
}
