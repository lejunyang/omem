import { seqMap } from "../../../core/seq.ts";
import { credentialCommand } from "../credentials/credential-outcome.ts";
import { judgeCredential } from "../credentials/credential-hooks.ts";
import { describeCall, describedCall, type DescribedOperation } from "../commands/operation-facts.ts";
import { decide, operationWho, type Operation } from "../commands/operation-policy.ts";
import type { App } from "../../../core/app.ts";
import type { CommandRule, OperationRule } from "../../../core/config.ts";
import { all } from "../../../core/db.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { findUser, identityOwner, listUsers, OWNER, userName } from "../../../core/users.ts";
import { norm } from "./wrapper.ts";

/** The first rule for this call, by order; none means it runs. */
export function matchCommandRule(rules: CommandRule[], command: string, args: string[]): { rule: CommandRule; index: number } | null {
  const line = args.join(" ");
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (norm(r.command) !== norm(command)) continue;
    let ok = !r.args;
    if (r.args) {
      try {
        ok = new RegExp(r.args).test(line);
      } catch {
        ok = true; // A pattern that no longer compiles guards everything rather than nothing.
      }
    }
    if (ok) return { rule: r, index: i };
  }
  return null;
}

export const commandLine = (command: string, args: string[]) => [command, ...args.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`))].join(" ");
export function legacyArgs(args: string[]) {
  let sensitive = false;
  return args.slice(0, 16).map(arg => {
    const hideValue = sensitive;
    sensitive = /^--?(?:.*[-_])?(?:token|password|secret|authorization|cookie|key)$/i.test(arg);
    return hideValue || (!sensitive && !/^(?:--?)?[a-zA-Z][\w-]{0,15}$/.test(arg)) ? "…" : arg;
  });
}

export function safeReason(reason?: string) {
  return truncate((reason ?? "").replace(/(?:bearer\s+|(?:token|password|secret|key)\s*[=:]\s*)[^\s,;]+/gi, "…"), 300);
}

export type Approver = { userId: string; lark: { id: string; idType: "open_id" | "user_id" } | null; name: string; why: string };

/** The omem user an approver entry names, by entry, id or name. */
export async function entryMatches(app: App, entry: string, wanted: string) {
  const w = wanted.trim().toLowerCase();
  if (entry.toLowerCase() === w) return true;
  const [kind, ...rest] = entry.split(":");
  const value = rest.join(":").trim().toLowerCase();
  if (kind === "owner") return w === "owner" || w === "本人" || w === (await userName(app, OWNER)).toLowerCase();
  if (value === w) return true;
  if (kind === "user") {
    const u = await findUser(app, rest.join(":"));
    return !!u && (u.name.toLowerCase() === w || (u.email ?? "").toLowerCase() === w);
  }
  return false;
}

/** What a plugin's judge offers for "以后不再审批": one of its own text settings and the entry to add to it. */
export type Remember = { setting: string; value: string; label?: string };
export type PolicyDecision = ReturnType<typeof decide> & { plugin?: string; judgeKey?: string; reason?: string; remember?: Remember; askEffect?: boolean; factAllowed?: boolean; dynamic?: true };

export async function commandPolicy(app: App, op: Operation, who: Awaited<ReturnType<typeof operationWho>>, description?: DescribedOperation | null): Promise<PolicyDecision> {
  const first = decide(app, op, who);
  if (first.action === "deny" || op.kind !== "command") return first;
  const entry = credentialCommand(op.executable, op.argv);
  if (!entry) return first;
  const { method, command } = entry;
  if (!op.argv || !op.cwd) return command.strictDescribe ? { action: "deny", reason: "缺少判定此次调用所需的参数或目录" } : first;
  const call = { command: op.executable, argv: [...op.argv], cwd: op.cwd, member: who.member, runId: who.runId ?? null };
  if (description === undefined) description = await describeCall(app, entry, call);
  if (description?.unavailable) return { action: "deny", plugin: method.kind, reason: description.why };
  if (!description?.dynamic && (first.rule && !who.guestSpec || !command.judge)) return first;
  const verdict = command.judge ? await judgeCredential(app, method, command.judge, describedCall(call, description)) : null;
  if (description?.dynamic) {
    // A pass rule is not evidence of the current arguments' effect. Keep restrictions,
    // even when a command-wide allow appears before them in the configured rule list.
    const restriction = decide(app, op, who, true);
    if (restriction.action === "deny" || restriction.action === "unavailable") return { ...restriction, action: "deny" };
    if (method.signal.aborted || verdict?.action === "deny") return { action: "deny", plugin: method.kind, reason: safeReason(verdict?.reason) };
    if (restriction.rule) return { ...restriction, dynamic: true };
    if (description.effect === "read" && verdict?.action !== "approve") return { action: "allow", dynamic: true };
    const rule: OperationRule = {
      id: "invocation/" + method.kind + "/" + command.name, enabled: true, revision: 1, action: "approve",
      match: { kind: "command", executable: command.name }, title: verdict?.title || "按这次命令的完整参数确认",
      approval: { approver: verdict?.approver ?? "owner", reuse: "once" },
    };
    return { rule, action: "approve", dynamic: true, plugin: method.kind, reason: safeReason(verdict?.reason) };
  }
  const current = decide(app, op, who);
  if (current.rule && (!who.guestSpec || current.action === "deny" || verdict?.action !== "deny")) return current;
  if (method.signal.aborted) return { action: "deny" };
  if (!verdict) return { ...first, plugin: method.kind };
  const factAllowed = verdict.action === "approve" && verdict.askEffect && (verdict.approver !== "caller" || who.member === OWNER) &&
    description?.source === "owner" && description.effect === "read" && description.lendable !== false;
  if (factAllowed) return { action: "allow", plugin: method.kind, factAllowed, reason: safeReason(verdict.reason) };
  const rule: OperationRule = {
    id: "credential/" + method.kind + "/" + entry.command.name, enabled: true, revision: 1,
    match: { kind: "command", executable: entry.command.name }, action: verdict.action,
    title: verdict.title, approval: { approver: verdict.approver ?? "owner" },
  };
  return { rule, action: verdict.action, plugin: method.kind, judgeKey: verdict.key, reason: safeReason(verdict.reason), remember: verdict.remember, askEffect: verdict.askEffect };
}

export const guestReadsAllowed = (app: App) => app.config.credentials.ownerFallback && app.config.credentials.lending === "auto";

/** The omem member a name, email, id or Feishu id on an approval card names; null when none. */
export async function findMember(app: App, raw: string): Promise<string | null> {
  const w = raw.trim().replace(/^@/, "");
  if (!w) return null;
  if (w === "owner" || w === "本人") return OWNER;
  if (await findUser(app, w)) return w;
  const hits = (await listUsers(app)).filter((u) => u.kind === "person" && (u.name === w || (!!u.email && u.email.toLowerCase() === w.toLowerCase())));
  if (hits.length > 1) throw new HttpError(400, `「${w}」有 ${hits.length} 位同名的成员，用邮箱指定是哪一位`);
  if (hits[0]) return hits[0].id;
  const ids = /^o[un]_/.test(w) ? [w] : (await all<{ a: string | null; b: string | null; c: string | null }>(app.db,
    "select bot_open_id a, cli_open_id b, user_id c from lark_people where name = ? or lower(email) = lower(?)", w, w)).flatMap((r) => [r.a, r.b, r.c]);
  const owners = new Set((await seqMap(ids.filter((id): id is string => !!id), (id) => identityOwner(app, "lark", id))).filter((u): u is string => !!u));
  if (owners.size > 1) throw new HttpError(400, `「${w}」对应了几位成员，用邮箱指定是哪一位`);
  return [...owners][0] ?? null;
}

/** A list setting with one more entry on its own line; null when it is there already (entries split on spaces, commas and newlines). */
export function withEntry(current: string, value: string): string | null {
  if (current.split(/[\s,，、]+/).includes(value)) return null;
  return [current.trimEnd(), value].filter(Boolean).join("\n");
}
export const rememberLabel = (r: Remember) => r.label ?? "以后不再审批";

export const fence = (s: string) => s.replace(/```/g, "ʼʼʼ");
/** `POST api.example.com/v1/orders`: what a request is called on cards and in the audit trail. */
export function requestLine(op: Extract<Operation, { kind: "http" }>) {
  const u = new URL(op.url);
  return truncate(`${op.method.toUpperCase()} ${u.host}${u.pathname}`, 300);
}

/** Who can be picked as an approver on the settings page. */
export async function approverChoices(app: App) {
  return (await listUsers(app))
    .filter((u) => u.kind === "person" && !u.disabledAt && u.status !== "pending")
    .map((u) => ({ value: u.id === OWNER ? "owner" : `user:${u.id}`, label: u.id === OWNER ? `本人（${u.name}）` : u.name }));
}
