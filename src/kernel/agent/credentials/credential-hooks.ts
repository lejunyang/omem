// Calls into a credential plugin's own code around a command: the login it runs with, what it does, how it
// ended, who may read a resource. Each gets a read-only context and a time limit; the login's own life
// (signing in, renewing, checking, leaving) is credentials.ts.
import type { CommandJudgeCall, CommandOutcomeCall, CommandOutcomeVerdict, CommandVerdict, CredentialCommand, CredentialContext } from "../../../../packages/plugin-sdk/credential.ts";
import type { App } from "../../../core/app.ts";
import { activeUser, findUser, OWNER } from "../../../core/users.ts";
import { untilAbort } from "../../../core/util.ts";
import { credentialMethod, credentialMethods, type CredentialMethod } from "./credential-registry.ts";
import { outcomeVerdictSchema, verdictSchema } from "./credential-schemas.ts";
import { availableLogin, credentialContext, credentialHold, timed, usableCredential } from "./credentials.ts";

// Plugins map a verified login account and the member’s sign-in or owner-supplied email to a
// resource principal for prechecks. Omit either identifier when unknown.
function precheckSubject(app: App, user: string, kind: string) {
  const account = credentialHold(app, user, kind).user;
  const email = findUser(app, user)?.email ?? undefined;
  return { ...(account ? { account } : {}), ...(email ? { email } : {}) };
}
export async function judgeCredential(app: App, method: CredentialMethod, judge: NonNullable<CredentialCommand["judge"]>, call: CommandJudgeCall): Promise<CommandVerdict | null> {
  try {
    return await timed(method, 3000, async signal =>
      verdictSchema.parse(await judge(call, credentialContext(app, call.member, method, signal, "check"))));
  } catch {
    return { action: "approve", title: "命令需要人工核对", reason: "插件判定失败（异常、超时或返回值无效）" };
  }
}

export const commandLoginProvider = (holder: string, command: CredentialCommand) => holder === OWNER ? command.ownerCommandEnv : command.memberCommandEnv;
/** Resolve a trusted command's login only for its selected holder, immediately before spawn. */
export async function commandLogin(app: App, holder: string, method: CredentialMethod, command: CredentialCommand, argv: readonly string[], signal: AbortSignal) {
  const supply = commandLoginProvider(holder, command);
  if (!supply) return {};
  const live = () => !signal.aborted && !method.signal.aborted && activeUser(findUser(app, holder)) && availableLogin(app, holder, method.kind);
  try {
    if (!live()) throw new Error();
    const values = await timed(method, 3000, timeout => {
      const both = AbortSignal.any([timeout, signal]);
      return untilAbort(both, () => supply(credentialContext(app, holder, method, both, "check"), argv));
    });
    const keys = Object.keys(values);
    if (!live() || !keys.length || keys.some(k => !command.loginEnv?.includes(k) || typeof values[k] !== "string" || !values[k] || values[k].length > 32768 || values[k].includes("\0"))) throw new Error();
    return Object.fromEntries(keys.map(k => [k, values[k]]));
  } catch {
    // Neither plugin exceptions nor rejected values belong in an audit, HTTP reply or run event.
    throw new Error("无法为这条命令提供持有人的登录凭据，未执行命令");
  }
}

export async function describeCredential(app: App, method: CredentialMethod, describe: NonNullable<CredentialCommand["describe"]>, call: CommandJudgeCall, strict = false) {
  try {
    return await timed(method, 3000, async signal => await describe(call, credentialContext(app, OWNER, method, signal, "check")));
  } catch (error) {
    if (strict) throw error;
    return null;
  }
}

/** A plugin's call-time read-only decision (`readOnlyCall`), in the owner's context; anything but true is no. */
export async function readOnlyCredentialCall(app: App, method: CredentialMethod, decide: NonNullable<CredentialCommand["readOnlyCall"]>, call: CommandJudgeCall) {
  try {
    return await timed(method, 3000, async signal => (await decide(call, credentialContext(app, OWNER, method, signal, "check"))) === true);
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
    return await timed(method, 3000, async signal => outcomeVerdictSchema.parse(await hook(call, credentialContext(app, call.holder, method, signal, "check"))) ?? null);
  } catch {
    return null;
  }
}

/**
 * The caller's login of one of a plugin's own credentials, for that plugin's tool (PluginContext.credential):
 * the same read-only context its callbacks get (the secret cannot be written), or null when this person has
 * no usable login of it.
 */
export function toolCredentialContext(app: App, userId: string, kind: string): CredentialContext | null {
  const m = credentialMethod(kind);
  if (!m || m.signal.aborted || !usableCredential(app, userId, kind)) return null;
  return credentialContext(app, userId, m, m.signal, "check");
}

/**
 * What `ctx.credential(id)` gives a plugin's code during one call. Looked up beforehand: a plugin gets it at once, without waiting.
 */
export function pluginLogins(app: App, userId: string, plugin: string): (id: string) => CredentialContext | null {
  const own = new Map(credentialMethods().filter((m) => m.plugin === plugin).map((m) => [m.kind, toolCredentialContext(app, userId, m.kind)]));
  return (id) => { const login = own.get(`${plugin}:${id}`); return login && !login.signal.aborted ? login : null; };
}

export function precheckCredential(app: App, holder: string, m: CredentialMethod, resource: string, user: string, command?: { name: string; args: readonly string[] }) {
  const check = m.precheck!;
  const subject = precheckSubject(app, user, m.kind);
  return timed(m, 20_000, signal => check(credentialContext(app, holder, m, signal, "check"), { resource, user, ...subject, ...(command ? { command } : {}) }));
}
