import { credentialReadOnly, describeCall, describedCall, type DescribedOperation } from "../commands/operation-facts.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { run } from "../../../core/db.ts";
import { COMMAND_FULL_OUTPUT_LIMIT, COMMAND_OUTPUT_LIMIT, now } from "../../../core/util.ts";
import { applicationUrl, recordAccess } from "./credential-access.ts";
import { credentialMethods, type CredentialCommand, type CredentialOutcome } from "./credential-registry.ts";
import { canStartLogin, credentialHold, credentialOutcomeCall, expireCommandCredential, startCredentialLogin } from "./credentials.ts";
import { baseName, failureHint, rememberExecuted, type OutcomeReason } from "../commands/command-record.ts";
import { commandRateLimited, commandFailedElsewhere, commandSucceeded, learnedTrouble, pluginRecognized } from "../../../loops/improve/command-learning.ts";
import type { CommandOutcomeCall } from "../../../../packages/plugin-sdk/credential.ts";
import { alreadyResumed, waitForCredential } from "./credential-wait.ts";
import { reportTrouble, undeclaredDenial } from "../run/run-trouble.ts";
import { digest, executableName, field, operationWho } from "../commands/operation-policy.ts";

import type { ToolContext } from "../../tools/context.ts";
import { nameForOthers, OWNER, userName } from "../../../core/users.ts";
import { beneficiaryFor, runBeneficiary } from "../../identity/run-subjects.ts";

export function reportable(ctx: ToolContext) {
  return ctx.actor === "agent" && !!ctx.runId && !ctx.shadow && !ctx.boardAccess && !ctx.view && ctx.role !== "guest" && ctx.commandHomeUser !== null &&
    (ctx.commandHomeUser ?? OWNER) === beneficiaryFor(ctx);
}

/**
 * A turn of the owner's assistant answering a colleague who is not an omem user (a group the owner is in,
 * sessions.ts `guestTurn`): it has no command login of its own. A command a credential plugin declares
 * runs on the owner's login only after the owner approves that call (command-gate.ts).
 */
export function guestCredential(ctx: ToolContext, name: string, args: string[] = []) {
  if (ctx.commandHomeUser !== null || ctx.actor !== "agent" || !ctx.runId || (ctx.role === "guest" && !operationWho(ctx).guestSpec) || ctx.shadow || ctx.view || ctx.boardAccess ||
      beneficiaryFor(ctx) !== OWNER) return undefined;
  return credentialCommand(name, args);
}

/**
 * A member's run whose AI backend borrows the owner's login (the run is in the owner's HOME or sandbox):
 * the AI quota is the owner's, but a command a credential plugin declares still uses the requester's
 * own login, read or write, in his account sandbox. Without his login he is asked to log in; only a
 * read-only command with the owner fallback on may use the owner's.
 */
export function borrowedAiLogin(ctx: ToolContext) {
  const requester = beneficiaryFor(ctx);
  return requester !== OWNER && ctx.commandHomeUser === OWNER && ctx.actor === "agent" && !!ctx.runId &&
    !ctx.shadow && !ctx.boardAccess && !ctx.view && ctx.role !== "guest";
}

export const outcomeSchema = z.object({
  command: z.string().min(1).max(100), args: z.array(z.string().max(100_000)).max(10_000),
  code: z.number().int(), output: z.string().max(COMMAND_OUTPUT_LIMIT), cwd: z.string().max(4000).optional(),
  stdout: z.string().max(Math.ceil(COMMAND_FULL_OUTPUT_LIMIT / 3) * 4).optional(),
  stderr: z.string().max(Math.ceil(COMMAND_FULL_OUTPUT_LIMIT / 3) * 4).optional(),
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

export function credentialArgs(args: readonly string[]) {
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
 * The first `n` words of the subcommand, for showing a call to people (`acme-cli --site cn --json config get`
 * shows as `config get`): option values are left out, a word after a common switch is kept.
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
      const credential = reason === "denied" ? undefined : command.outcomes[reason]!.find(p => matches(json!, p))!.credential;
      return { reason, applyUrl, ...(credential && { credential }) };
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

/**
 * The owner approved, on the command gate's card that already said so (command-gate.ts ownerLend), that this
 * call of a member's run uses his login: ownerWriteExecution takes that yes instead of a second card. In
 * memory, once, for half an hour; after a restart the owner is simply asked on the lending card.
 */
const lentOnGate = new Map<string, number>();
const lentKey = (runId: string, argsHash: string) => [runId, argsHash].join("\n");
/** `argsHash`: the gate's digest of the argv (the card keeps no arguments in the clear). */
export function noteOwnerLent(runId: string, argsHash: string) { lentOnGate.set(lentKey(runId, argsHash), Date.now()); }
export function takeOwnerLent(runId: string, args: string[]) {
  const key = lentKey(runId, digest(args)), at = lentOnGate.get(key);
  lentOnGate.delete(key);
  return !!at && Date.now() - at < 30 * 60_000;
}

/** Why a credential command failed, as the plugin (its outcome hook or declared outcomes) or the agent's report (report_command_trouble) say. */
export type CommandTrouble = { reason: "denied" | "expired" | "unauthenticated"; applyUrl: string | null; resource?: string; credential?: string };

type Method = ReturnType<typeof credentialMethods>[number];
/**
 * The login a failure is about: the command's own credential, or another credential of the same plugin the
 * outcome names (a tool's second sign-in for some features). An unknown id falls back to the command's own.
 */
export function troubleLogin(method: Method, trouble: { reason?: string; credential?: string }): Method {
  if (!trouble.credential || (trouble.reason !== "unauthenticated" && trouble.reason !== "expired")) return method;
  return credentialMethods().find(m => m.plugin === method.plugin && m.kind === `${m.plugin}:${trouble.credential}`) ?? method;
}
export { executedCommands, type ExecutedCommand } from "../commands/command-record.ts";

/**
 * The plugin's own code on a finished call (`outcome`), when it has the hook: its answer, or null for none.
 * `reported`: the agent's reading of it (report_command_trouble), for the plugin to confirm or correct.
 */
export async function pluginOutcome(app: App, entry: NonNullable<ReturnType<typeof credentialCommand>>, call: { holder: string; runId: string; command: string; args: string[]; cwd?: string; code: number; output: string },
  reported?: NonNullable<CommandOutcomeCall["reported"]>, description?: DescribedOperation | null) {
  const { method, command } = entry;
  if (!command.outcome) return null;
  const member = runBeneficiary(app, call.runId);
  const input = { command: call.command, argv: [...call.args], cwd: call.cwd ?? "", member, runId: call.runId,
    code: call.code, output: call.output, holder: call.holder, ...(reported ? { reported } : {}) };
  const described = description === undefined ? await describeCall(app, entry, input) : description;
  const verdict = await credentialOutcomeCall(app, method, command.outcome, describedCall(input, described));
  if (!verdict || method.signal.aborted) return null;
  return { ...verdict, applyUrl: verdict.reason === "denied" ? applicationUrl(verdict.applyUrl) : null,
    credential: verdict.reason === "expired" || verdict.reason === "unauthenticated" ? verdict.credential : undefined };
}

/**
 * onBehalf: the run works as this person with their consent (rules/run-as.ts): their login is waited for like one's own.
 * `verdict`: the agent's reading of a failure omem did not recognize (credential-report.ts), acted on as if the
 * plugin had said so (the plugin's hook was asked about the report first); the execution itself was recorded when it ended.
 */
export async function credentialOutcome(app: App, user: string, runId: string, req: z.infer<typeof outcomeSchema>, remind = true, onBehalf = false,
  verdict?: CommandTrouble, reported = Date.now()): Promise<{ reason?: OutcomeReason; applyUrl?: string | null; notice?: string; why?: string; unrecognized?: boolean;
    /** The login the failure is about when it is not the command's own credential (troubleLogin). */
    login?: Method }> {
  const entry = credentialCommand(req.command, req.args);
  if (!entry) return {};
  const { method, command } = entry;
  const record = (reason?: OutcomeReason) => rememberExecuted(runId, { holder: user, command: req.command, args: req.args, cwd: req.cwd ?? "",
    code: req.code, output: req.output, plugin: method.kind, sandbox: false, reason, remind, onBehalf });
  const canAskOwner = remind && user !== OWNER && app.config.credentials.ownerFallback;
  const member = command.describe ? runBeneficiary(app, runId) : user;
  const call = { command: req.command, argv: req.args, cwd: req.cwd ?? "", member, runId };
  const described = !verdict && command.outcome ? await describeCall(app, entry, call) : undefined;
  // The plugin's code first; without an answer from it, the declared JSON fields.
  const hook = verdict ? null : await pluginOutcome(app, entry, { holder: user, runId, command: req.command, args: req.args, cwd: req.cwd, code: req.code, output: req.output }, undefined, described);
  const seen = { plugin: method.kind, program: baseName(req.command), argsHash: digest(req.args), holder: user, runId };
  if (hook && hook.reason !== "ok" && hook.reason !== "failed") pluginRecognized(app, seen.plugin, seen.program, req.output);
  // The plugin's code said nothing: an output the agent's reports taught omem before (command-learning.ts), never on exit 0.
  if (!verdict && !hook && req.code !== 0 && commandRateLimited(req.output)) {
    record("failed");
    return { reason: "failed", notice: "服务限流，稍后再试。保留当前登录和权限记录。" };
  }
  const learned = verdict || hook ? null : learnedTrouble(app, { ...seen, code: req.code, output: req.output });
  // A tool that exits 0 but whose JSON matches a declared denial (an access check refused the call) did not succeed.
  const refused = !verdict && !hook && req.code === 0 && !!req.output && classifyFailure(command, req.output).reason === "denied";
  const succeeded = !verdict && (hook ? hook.reason === "ok" : req.code === 0 && !refused);
  const resource = (verdict ?? hook)?.resource ?? commandResource(command, req.args);
  if (succeeded) {
    record();
    if (resource) recordAccess(app, method.kind, resource, user, true, runId);
    run(app.db, "update credential_holds set last_used_at=? where user_id=? and kind=?", now(), user, method.kind);
    commandSucceeded(app, seen, (holder) => !["expired", "missing"].includes(credentialHold(app, holder, method.kind).state));
    return {};
  }
  const result: { reason: OutcomeReason; applyUrl: string | null; why?: string; credential?: string } = verdict ?? (hook && hook.reason !== "ok" ? { reason: hook.reason, applyUrl: hook.applyUrl, why: hook.why, credential: hook.credential }
    : learned ? { reason: learned.kind, applyUrl: learned.applyUrl, why: learned.why } : classifyFailure(command, req.output, true));
  const recorded = verdict ? undefined : record(result.reason);
  if (!verdict) commandFailedElsewhere(app, seen, req.output);
  if (result.reason === "failed") {
    const trouble = !hook && undeclaredDenial(command.name, commandWords(req.args, 4), req.output);
    if (trouble) reportTrouble(app, runId, trouble);
    // A plugin can explain a local failure without expiring the shared credential. Keep a lender's
    // diagnostics out of the requester's command output, even on the fallback path.
    if (hook?.reason === "failed" && hook.why)
      return user === runBeneficiary(app, runId) ? { ...result, notice: hook.why } : { reason: "failed" };
    const hint = failureHint(runId, req.command);
    // An explicit plugin verdict is authoritative, even when its exit code says otherwise.
    return { ...result, ...(!hook && { unrecognized: true }), ...(hint && { notice: hint }) };
  }
  let notice: string | undefined;
  const login = troubleLogin(method, result);
  const { credential: _, ...shown } = result;
  if (result.reason === "expired" || result.reason === "unauthenticated") {
    const method = login;
    // A conversation is stuck on it: omem starts the login now (the card carries the official link)
    // and the conversation goes on once it works (credential-wait.ts). Otherwise only a reminder.
    const requester = runBeneficiary(app, runId);
    const stop = (notice: string) => {
      if (recorded) { recorded.reason = "failed"; recorded.reported = true; }
      return { reason: "failed" as const, notice };
    };
    if (result.credential && result.credential !== method.id)
      return stop("插件指定的独立登录没有登记。本次命令失败，没有改动其他账号，也不自动重跑。");
    if (alreadyResumed(app, user, method.kind, runId, requester))
      return stop(`${method.name}恢复后，命令仍报未认证。这项请求已停止自动续跑；请核对命令实际使用的登录环境。`);
    let waits = false, renews = false;
    const status = await expireCommandCredential(app, user, method, (renewable) => {
      renews = renewable;
      // Do not create a continuation, even temporarily, for a command-only rejection.
      waits = remind && (user === requester || user === OWNER || onBehalf) && canStartLogin(app, user, method) && waitForCredential(app, user, method.kind, runId, requester);
      return remind && (!waits || renews);
    }, reported);
    if (status !== "confirmed") {
      const detail = status === "valid" ? `${method.name}刚检查过登录，是有效的。本次命令被拒绝，不是登录过期的充分依据。`
        : status === "unknown" ? `${method.name}的登录检查没有确认账号失效。` : `${method.name}正在更新登录或已发生变化。`;
      return stop((user === requester ? detail : "") + "本次命令仍然失败，保留原始错误；不重新登录，也不自动重跑。");
    }
    if (renews) {
      if (remind) notice = `${method.name}的访问令牌不可用，omem 会先自动续签。不要让对方重新登录；只有续签凭据确认失效才会发授权通知。`;
    } else if (waits) {
      startCredentialLogin(app, user, method.kind, `运行 ${command.name} 时${method.name}报告${result.reason === "expired" ? "登录过期" : "没有登录"}。`)
        .catch(() => { /* Reported to them by the login itself. */ });
      notice = `已把${method.name}的登录链接发给${userName(app, user)}，授权完成后这段对话会自动接着做。不要自己发起登录，也不要为等授权设唤醒或轮询；先把这次没查到的告诉对方。`;
    }
  }
  if (resource && result.reason === "denied") recordAccess(app, method.kind, resource, user, false, runId, result.applyUrl ?? undefined);
  if (result.reason === "denied" && canAskOwner) {
    const description = described === undefined ? await describeCall(app, entry, call) : described;
    const { read } = await credentialReadOnly(app, entry, call, description, false);
    if (!read && description?.lendable !== false) {
      for (const [key, at] of deniedWrites) if (Date.now() - at >= DENIED_WRITE_MS) deniedWrites.delete(key);
      deniedWrites.set(deniedKey(user, method.kind, req.args), Date.now());
      const effect = description?.effect === "unknown" ? "还未认定这条命令的性质。" : "这是写操作。";
      notice = (notice ? notice + " " : "") + `${effect}可以先让${userName(app, user)}自己申请权限；要请${nameForOthers(app, OWNER)}用他的${method.name}执行这一次，就原样再运行同一条命令，omem 会发卡片请他批准（只对这一次有效）。`;
    }
  }
  const said = [learned?.notice, notice].filter(Boolean).join(" ");
  const out = { ...shown, ...(login !== method && { login }) };
  return said ? { ...out, notice: said } : out;
}
