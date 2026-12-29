// Calls into a credential plugin's own code around a command: the login it runs with, what it does, how it
// ended, who may read a resource. Each gets a read-only context and a time limit; the login's own life
// (signing in, renewing, checking, leaving) is credentials.ts.
import { seqMap } from "../../../core/seq.ts";
import type { CommandJudgeCall, CommandOutcomeCall, CommandOutcomeVerdict, CommandVerdict, CredentialCommand, CredentialContext } from "../../../../packages/plugin-sdk/credential.ts";
import type { App } from "../../../core/app.ts";
import { activeUser, findUser, OWNER } from "../../../core/users.ts";
import { untilAbort } from "../../../core/util.ts";
import { credentialMethod, credentialMethods, type CredentialMethod } from "./credential-registry.ts";
import { outcomeVerdictSchema, verdictSchema } from "./credential-schemas.ts";
import { availableLogin, credentialContext, credentialHold, timed, usableCredential } from "./credentials.ts";

// Plugins map a verified login account and the member’s sign-in or owner-supplied email to a
// resource principal for prechecks. Omit either identifier when unknown.
async function precheckSubject(app: App, user: string, kind: string) {
  const account = (await credentialHold(app, user, kind)).user;
  const email = (await findUser(app, user))?.email ?? undefined;
  return { ...(account ? { account } : {}), ...(email ? { email } : {}) };
}
/** Reading the two sets of settings can queue behind another database turn. Give
 * the plugin its own three seconds, without retrying it or reusing a past verdict. */
function checkCommand<T>(app: App, member: string, method: CredentialMethod, hook: (ctx: CredentialContext) => T | Promise<T>) {
  return timed(method, 20_000, async (signal, next) => {
    const ctx = await credentialContext(app, member, method, signal, "check");
    next(3000);
    return await hook(ctx);
  });
}

export async function judgeCredential(app: App, method: CredentialMethod, judge: NonNullable<CredentialCommand["judge"]>, call: CommandJudgeCall): Promise<CommandVerdict | null> {
  let stage = "读取设置";
  const failed = (why: string): CommandVerdict =>
    ({ action: "approve", title: "命令需要人工核对", reason: "插件判定失败（" + why + "）" });
  try {
    const result = await checkCommand(app, call.member, method, ctx => {
      stage = "回调";
      return judge(call, ctx);
    });
    const verdict = verdictSchema.safeParse(result);
    return verdict.success ? verdict.data : failed("返回值无效");
  } catch (error) {
    if (method.signal.aborted) return failed("插件已停止");
    return failed(stage + (error instanceof DOMException && error.name === "TimeoutError" ? "超时" : "异常"));
  }
}

export const commandLoginProvider = (holder: string, command: CredentialCommand) => holder === OWNER ? command.ownerCommandEnv : command.memberCommandEnv;
/** Resolve a trusted command's login only for its selected holder, immediately before spawn. */
export async function commandLogin(app: App, holder: string, method: CredentialMethod, command: CredentialCommand, argv: readonly string[], signal: AbortSignal) {
  const supply = commandLoginProvider(holder, command);
  if (!supply) return {};
  const live = async () => !signal.aborted && !method.signal.aborted && activeUser(await findUser(app, holder)) && await availableLogin(app, holder, method.kind);
  try {
    if (!await live()) throw new Error();
    const values = await timed(method, 3000, timeout => {
      const both = AbortSignal.any([timeout, signal]);
      return untilAbort(both, async () => supply(await credentialContext(app, holder, method, both, "check"), argv));
    });
    const keys = Object.keys(values);
    if (!await live() || !keys.length || keys.some(k => !command.loginEnv?.includes(k) || typeof values[k] !== "string" || !values[k] || values[k].length > 32768 || values[k].includes("\0"))) throw new Error();
    return Object.fromEntries(keys.map(k => [k, values[k]]));
  } catch {
    // Neither plugin exceptions nor rejected values belong in an audit, HTTP reply or run event.
    throw new Error("无法为这条命令提供持有人的登录凭据，未执行命令");
  }
}

export async function describeCredential(app: App, method: CredentialMethod, describe: NonNullable<CredentialCommand["describe"]>, call: CommandJudgeCall, strict = false) {
  try {
    return await checkCommand(app, OWNER, method, ctx => describe(call, ctx));
  } catch (error) {
    if (strict) throw error;
    return null;
  }
}

/** A plugin's call-time read-only decision (`readOnlyCall`), in the owner's context; anything but true is no. */
export async function readOnlyCredentialCall(app: App, method: CredentialMethod, decide: NonNullable<CredentialCommand["readOnlyCall"]>, call: CommandJudgeCall) {
  try {
    return (await checkCommand(app, OWNER, method, ctx => decide(call, ctx))) === true;
  } catch {
    return false;
  }
}

/**
 * A plugin's own judgement of a finished call (`outcome`), in the context of the login that ran it, run
 * like `judge` and `readOnlyCall`. Anything that goes wrong (an exception, a timeout, an invalid answer) is
 * no opinion: the declared outcomes and the agent's report still apply.
 */
export async function credentialOutcomeCall(app: App, method: CredentialMethod, hook: NonNullable<CredentialCommand["outcome"]>, call: CommandOutcomeCall): Promise<CommandOutcomeVerdict | null> {
  try {
    return await timed(method, 3000, async signal => outcomeVerdictSchema.parse(await hook(call, await credentialContext(app, call.holder, method, signal, "check"))) ?? null);
  } catch {
    return null;
  }
}

/**
 * The caller's login of one of a plugin's own credentials, for that plugin's tool (PluginContext.credential):
 * the same read-only context its callbacks get (the secret cannot be written), or null when this person has
 * no usable login of it.
 */
export async function toolCredentialContext(app: App, userId: string, kind: string): Promise<CredentialContext | null> {
  const m = credentialMethod(kind);
  if (!m || m.signal.aborted || !await usableCredential(app, userId, kind)) return null;
  return credentialContext(app, userId, m, m.signal, "check");
}

/**
 * What `ctx.credential(id)` gives a plugin's code during one call. Looked up beforehand: a plugin gets it at once, without waiting.
 */
export async function pluginLogins(app: App, userId: string, plugin: string): Promise<(id: string) => CredentialContext | null> {
  const own = new Map(await seqMap(credentialMethods().filter((m) => m.plugin === plugin), async (m) => [m.kind, await toolCredentialContext(app, userId, m.kind)]));
  return (id) => { const login = own.get(`${plugin}:${id}`); return login && !login.signal.aborted ? login : null; };
}

export async function precheckCredential(app: App, holder: string, m: CredentialMethod, resource: string, user: string, command?: { name: string; args: readonly string[] }) {
  const check = m.precheck!;
  const subject = await precheckSubject(app, user, m.kind);
  return timed(m, 20_000, async signal => check(await credentialContext(app, holder, m, signal, "check"), { resource, user, ...subject, ...(command ? { command } : {}) }));
}
