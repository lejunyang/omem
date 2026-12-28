import { z } from "zod";
import { loanRequirements } from "../../modules/plugins/loans/schema.ts";
import type { CommandJudgeCall } from "../../../../packages/plugin-sdk/credential.ts";
import { audit } from "../../identity/permissions.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { OWNER } from "../../../core/users.ts";
import { HttpError, now } from "../../../core/util.ts";
import type { credentialCommand } from "../credentials/credential-outcome.ts";
import { credentialArgs } from "../credentials/credential-args.ts";
import { describeCredential, readOnlyCredentialCall } from "../credentials/credential-hooks.ts";
import { addRunEvent } from "../run/runs.ts";
import type { ToolContext } from "../../tools/context.ts";
import { commandInputs, type CommandInput } from "./command-inputs.ts";
import { digest } from "./operation-policy.ts";

type Entry = NonNullable<ReturnType<typeof credentialCommand>>;
export const operationPluginSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}:[a-z][a-z0-9-]{0,31}$/);
export const operationEffectSchema = z.enum(["read", "write"]);
const opSchema = z.string().min(1).max(300).refine(op => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(op), "操作键必须是单行且没有控制字符");
export const operationFactSchema = z.object({ plugin: operationPluginSchema, op: opSchema, effect: operationEffectSchema.nullable() }).strict();
const descriptionSchema = z.object({
  requires: loanRequirements.optional(),
  op: opSchema, effect: z.enum(["read", "write", "unknown"]), lendable: z.boolean().optional(),
  dynamic: z.literal(true).optional(),
  resource: z.string().min(1).max(1024).refine(key => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(key)).optional(),
  group: z.string().min(1).max(200).refine(key => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(key)).optional(),
  label: z.string().max(120).optional(), why: z.string().max(200).optional(),
}).strict().refine(value => value.resource === undefined || value.dynamic && value.effect === "read")
  .refine(value => value.group === undefined || value.dynamic && value.effect === "unknown");

type Effect = z.infer<typeof operationEffectSchema>;
type FactChange = z.infer<typeof operationFactSchema>;
type Fact = FactChange & {
  label: string | null; why: string | null; source: "card" | "settings" | null; by: string | null;
  ask_id: string | null; run_id: string | null; seen: number; last_seen_at: string | null;
  hits: number; last_hit_at: string | null; created_at: string; updated_at: string;
};
export type DescribedOperation = z.infer<typeof descriptionSchema> & {
  unavailable?: true; plugin: string; declared: z.infer<typeof descriptionSchema>["effect"]; source: "owner" | "plugin";
  /** Digest of the input files it was judged on (command-inputs.ts). */
  inputs?: string;
  /** It names a file that could not be read. */
  unread?: true;
};

/** The texts behind `inputs`, for the judge: kept beside the description so they never reach a card or the database. */
const inputsOf = new WeakMap<DescribedOperation, CommandInput[]>();

export const loanInputs = (operation?: DescribedOperation | null) => operation && inputsOf.get(operation)?.map(i => i.text) || [];

/** `ctx`: the run whose files the command line names; without it the plugin judges the arguments alone. */
export async function describeCall(app: App, entry: Entry, call: CommandJudgeCall, ctx?: Pick<ToolContext, "commandSandbox">): Promise<DescribedOperation | null> {
  const { inputs, unread } = ctx && entry.command.inputs ? commandInputs(ctx, entry.command, call.argv, call.cwd) : { inputs: [], unread: false };
  const described = await describeArgs(app, entry, inputs.length ? { ...call, inputs } : call);
  if (!described || !inputs.length && !unread) return described;
  const bound = { ...described, ...(inputs.length && { inputs: digest(inputs) }), ...(unread && { unread: true as const }) };
  inputsOf.set(bound, inputs);
  return bound;
}

async function describeArgs(app: App, { method, command }: Entry, call: CommandJudgeCall): Promise<DescribedOperation | null> {
  const failure: DescribedOperation | null = command.strictDescribe ? {
    plugin: method.kind, op: command.name, source: "plugin", effect: "unknown", declared: "unknown",
    dynamic: true, lendable: false, unavailable: true, why: "插件未能核对这次调用",
  } : null;
  const hook = command.describe;
  if (!hook || method.signal.aborted) return failure;
  let described;
  try {
    described = await describeCredential(app, method, async (input, ctx) => {
      const value = await hook(input, ctx);
      return value === null ? null : descriptionSchema.parse(value);
    }, { ...call, argv: [...call.argv] }, command.strictDescribe);
  } catch { return failure; }
  if (method.signal.aborted) return failure;
  if (!described) return null;
  const { op, effect: declared, label, why } = described, plugin = method.kind;
  if (described.dynamic) return { ...described, plugin, declared, source: "plugin" };
  const fact = await one<Fact>(app.db, "select * from operation_facts where plugin=? and op=?", plugin, op);
  const at = now(), cutoff = new Date(Date.parse(at) - 60_000).toISOString();
  // Read facts on every call. Throttle only observation writes, without delaying an owner edit.
  if ((fact || declared === "unknown") && (!fact?.last_seen_at || fact.last_seen_at <= cutoff)) {
    await withinTx(app.db, async () => {
      const changed = (await run(app.db, `update operation_facts set label=?, why=?, seen=seen+1, last_seen_at=?
        where plugin=? and op=? and (last_seen_at is null or last_seen_at<=?)`, label ?? null, why ?? null, at, plugin, op, cutoff)).changes;
      if (!changed && !fact) await run(app.db, `insert into operation_facts(plugin,op,label,why,seen,last_seen_at,created_at,updated_at)
        select ?,?,?,?,1,?,?,? where not exists (select 1 from operation_facts where plugin=? and op=?)`,
      plugin, op, label ?? null, why ?? null, at, at, at, plugin, op);
    });
  }
  return { ...described, plugin, declared, effect: fact?.effect ?? declared, source: fact?.effect ? "owner" : "plugin" };
}

export function describedCall<T extends CommandJudgeCall>(call: T, description: DescribedOperation | null): T {
  if (!description) return call;
  const { op, effect, source } = description, inputs = inputsOf.get(description);
  return { ...call, ...(inputs && { inputs }), described: { op, effect, source, ...(description.dynamic && { dynamic: true }) } };
}

export async function credentialReadOnly(app: App, { method, command }: Entry, call: CommandJudgeCall,
  description: DescribedOperation | null, legacy = true) {
  if (description?.dynamic) return { read: description.effect === "read" && description.lendable !== false, declared: undefined };
  const parsed = credentialArgs(call.argv, command);
  if (parsed.resourceConflict) return { read: false, declared: undefined, uncertain: true };
  const declared = command.readOnly?.find(parsed.matches);
  if (description?.source === "owner")
    return { read: description.effect === "read" && description.lendable !== false, declared };
  // A broad declaration can cover an unclassified call, but not an explicit write.
  if (declared) return { read: description?.effect !== "write", declared };
  const read = description ? description.effect === "read" && description.lendable !== false
    : legacy && !!command.readOnlyCall && await readOnlyCredentialCall(app, method, command.readOnlyCall, { ...call, argv: [...call.argv], cwd: "" });
  const uncertain = !read && (!description || description.effect === "unknown") && !!command.readOnly?.some(parsed.possible);
  return { read, declared, ...(uncertain && { uncertain }) };
}

export async function listOperationFacts(app: App, by: string, filters: { plugin?: string; effect?: Effect | "pending" } = {}) {
  if (by !== OWNER) throw new HttpError(403, "操作认定只有本人能查看");
  const { plugin, effect } = filters;
  return all<Fact>(app.db, `select * from operation_facts
    where plugin=coalesce(?,plugin) and (coalesce(?,'all')='all' or coalesce(effect,'pending')=?)
    order by plugin, op`, plugin ?? null, effect ?? null, effect ?? null);
}

export async function setOperationFact(app: App, by: string, change: FactChange,
  evidence?: { askId: string; runId: string | null; label?: string; why?: string }) {
  if (by !== OWNER) throw new HttpError(403, "操作认定只有本人能修改");
  const { plugin, op, effect } = operationFactSchema.parse(change);
  await withinTx(app.db, async () => {
    const before = await one<Pick<Fact, "effect" | "label" | "why">>(app.db, "select effect, label, why from operation_facts where plugin=? and op=?", plugin, op);
    const at = now(), source = evidence ? "card" : "settings";
    if (before) {
      await run(app.db, `update operation_facts set effect=?,label=?,why=?,source=?,by=?,ask_id=?,run_id=?,updated_at=? where plugin=? and op=?`,
        effect, evidence ? evidence.label ?? null : before.label, evidence ? evidence.why ?? null : before.why,
        source, by, evidence?.askId ?? null, evidence?.runId ?? null, at, plugin, op);
    } else if (effect !== null) {
      await run(app.db, `insert into operation_facts(plugin,op,effect,label,why,source,by,ask_id,run_id,created_at,updated_at)
        values(?,?,?,?,?,?,?,?,?,?,?)`,
      plugin, op, effect, evidence?.label ?? null, evidence?.why ?? null, source, by, evidence?.askId ?? null, evidence?.runId ?? null, at, at);
    }
    await audit(app, by, "operation.fact", plugin, { plugin, op, from: before?.effect ?? null, to: effect, source,
      askId: evidence?.askId ?? null, runId: evidence?.runId ?? null });
  });
}

export async function clearOperationFact(app: App, by: string, key: Pick<FactChange, "plugin" | "op">) {
  await setOperationFact(app, by, { ...key, effect: null });
}

export async function noteOperationFactHit(app: App, runId: string | null, description: DescribedOperation | null) {
  if (description?.dynamic || description?.source !== "owner" || description.effect !== "read" || description.lendable === false) return;
  const { plugin, op } = description;
  const hit = await run(app.db, "update operation_facts set hits=hits+1, last_hit_at=? where plugin=? and op=? and effect='read'", now(), plugin, op);
  if (hit.changes && runId) await addRunEvent(app, runId, "status", { text: `按本人的认定：只读（${op}）`, plugin, op });
}

export function operationFactText(description: DescribedOperation) {
  const { op, label, effect, source } = description;
  const known = `${source === "owner" ? "本人已认定为" : "插件判断为"}${effect === "read" ? "只读" : "写操作"}`;
  return [`操作：${label || op}`, effect === "unknown" ? "" : known,
    ...(description.dynamic ? [description.group ? "“只这一次”只批准这次的完整参数；“这一轮的同类查询都通过”不含会写数据的命令。预览会遮住凭据、截短过长的参数。"
      : "只批准这次的完整参数；预览会遮住凭据、截短过长的参数。"] : [])].filter(Boolean).join("\n");
}

export async function answerOperationFact(app: App, description: DescribedOperation, effect: Effect, by: string, askId: string, runId: string | null) {
  if (description.dynamic) return;
  const { plugin, op, label, why } = description;
  await setOperationFact(app, by, { plugin, op, effect }, { askId, runId, label, why });
  const writeVerb = /(?:^|[^a-z0-9])(?:create|update|delete|send|remove|insert|write|modify|patch|publish|submit|deploy)(?=$|[^a-z0-9])/i;
  if (effect !== "read" || !writeVerb.test(op.replace(/([a-z0-9])([A-Z])/g, "$1 $2"))) return;
  const warning = "操作键含有常见的写操作动词，已按你的选择记为只读，请核对。";
  if (runId) await addRunEvent(app, runId, "status", { text: warning, plugin, op, askId });
  return warning;
}
