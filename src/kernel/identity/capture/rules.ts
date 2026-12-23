import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { capturePolicy, type CapturePolicy } from "../../../core/config.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { HttpError, json, newId, now } from "../../../core/util.ts";
import { conditionHolds } from "../../base/conditions.ts";
import { audit } from "../permissions.ts";

/**
 * What each person decided about their own captured material (docs/v2/context/capture-privacy.md 第 2、3 节): whether
 * it is kept and digested (`collect`) and who it is for (`scope`). A setting for the very chat or document goes
 * first, then their rules in order (each of the two takes the first rule that fills it in), then the default of its
 * kind, which the channel knows. The channel gives the facts: adapters/channels/lark/personal/chats.ts for chats,
 * docs/lark-doc-filter.ts for documents. This is only about their own copy.
 */
export const SCOPES = ["private", "mine", "shared"] as const;
export type CaptureScope = (typeof SCOPES)[number];
export const SCOPE_LABELS: Record<CaptureScope, string> = { private: "仅私下", mine: "跟着我", shared: "可以共享" };
export const COLLECT_LABELS: Record<CapturePolicy, string> = { skip: "不收", store: "只存", involved: "与我有关时整理", ingest: "都整理" };

export const CAPTURE_KINDS = { group: "群", topic: "话题群", p2p: "和同事的单聊", bot: "机器人发来的通知", doc: "文档", event: "日程", meeting: "妙记" } as const;
export type CaptureKind = keyof typeof CAPTURE_KINDS;
/**
 * Who a thing of this kind is for while nothing is said, which is what happens anyway: the owner's groups and everyone's
 * documents are judged for a team space, the rest stays with them.
 */
export const kindScope = (host: boolean, kind: CaptureKind): CaptureScope => (kind === "doc" || (host && (kind === "group" || kind === "topic")) ? "shared" : "mine");
const CHAT_KINDS = ["group", "topic", "p2p", "bot"] as const satisfies CaptureKind[];
export const TARGET_KINDS = ["chat", "doc", "wiki", "folder", "space"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export const CAPTURE_FIELDS = {
  kind: "类型", target: "具体的会话、文档、知识库或文件夹", peer: "和谁的单聊", name: "名字", muted: "免打扰", external: "有外部成员",
  offHours: "工作时间以外", text: "内容里的词", sender: "谁说的",
} as const;
export type CaptureField = keyof typeof CAPTURE_FIELDS;
/** Known only once a message or a document has been read; of a message, not of the chat it is in. */
const OF_ONE_MESSAGE: CaptureField[] = ["text", "sender", "offHours"];
const FLAGS: CaptureField[] = ["muted", "external", "offHours"];

const word = z.string().trim().min(1).max(200);
/** `names`: what the ids in `value` are called, for showing the rule to its person; deciding does not look at it. */
type Leaf = { field: CaptureField; op: "equals" | "in" | "contains" | "startsWith" | "endsWith" | "is"; value: string | boolean | string[]; names?: Record<string, string> };
export type CaptureCondition = Leaf | { all: CaptureCondition[] } | { any: CaptureCondition[] } | { not: CaptureCondition };
const leaf = z.object({
  field: z.enum(Object.keys(CAPTURE_FIELDS) as [CaptureField, ...CaptureField[]]),
  op: z.enum(["equals", "in", "contains", "startsWith", "endsWith", "is"]),
  value: z.union([word, z.boolean(), z.array(word).min(1).max(100)]),
  names: z.record(z.string().max(200), z.string().max(500)).optional(),
}).superRefine((c, ctx) => {
  const wrong = (message: string) => ctx.addIssue({ code: "custom", message });
  if (FLAGS.includes(c.field) !== (c.op === "is") || (c.op === "is") !== (typeof c.value === "boolean")) return wrong("免打扰、有外部成员、工作时间以外用 is，值是 true 或 false；别的条件不用 is");
  if ((c.field === "kind" || c.field === "target") && !["equals", "in"].includes(c.op)) return wrong("类型和具体的会话用 equals 或 in");
  if (c.field === "kind" && [c.value].flat().some((v) => !Object.hasOwn(CAPTURE_KINDS, String(v)))) wrong(`类型只有：${JSON.stringify(CAPTURE_KINDS)}`);
});
const conditions: z.ZodType<CaptureCondition> = z.lazy(() => z.union([
  leaf, z.object({ all: z.array(conditions).min(1).max(30) }), z.object({ any: z.array(conditions).min(1).max(30) }), z.object({ not: conditions }),
]));
export const captureConditions = conditions.describe(`{field, op, value}，或 {all: […]}、{any: […]}、{not: …} 组合。field：${JSON.stringify(CAPTURE_FIELDS)}。kind 的取值：${JSON.stringify(CAPTURE_KINDS)}。target 填会话 id、文档或知识库的 token，names 写它们各叫什么（编号到名字，给他看规则时用）。文字类用 contains / equals / startsWith / endsWith / in，不分大小写`);

const collect = capturePolicy.nullable(), scope = z.enum(SCOPES).nullable();
const captureRuleSchema = z.object({ name: z.string().trim().min(1).max(60), conditions: captureConditions, collect: collect.default(null), scope: scope.default(null), enabled: z.boolean().default(true) });
/** What a call changes of a rule; a new one needs its name and conditions. */
export const captureRulePatch = z.object({ name: z.string().trim().min(1).max(60).optional(), conditions: captureConditions.optional(), collect: collect.optional(), scope: scope.optional(), enabled: z.boolean().optional() });
export const captureSettingSchema = z.object({ kind: z.enum(TARGET_KINDS), target: z.string().trim().min(1).max(200), name: z.string().max(500).optional(), url: z.string().max(1000).optional(), collect: collect.optional(), scope: scope.optional() });

export type CaptureRule = z.infer<typeof captureRuleSchema> & { id: string };
export type CaptureSetting = { kind: TargetKind; target: string; name: string; url: string; collect: CapturePolicy | null; scope: CaptureScope | null; updatedAt: string };

/** The fields a condition turns on. */
function captureFields(c: CaptureCondition): CaptureField[] {
  if ("all" in c || "any" in c) return ("all" in c ? c.all : c.any).flatMap(captureFields);
  return "not" in c ? captureFields(c.not) : [c.field];
}
const holds = (c: CaptureCondition, facts: CaptureFacts) => conditionHolds<CaptureField>(c, (field) => facts[field]);

// ---- what they set ------------------------------------------------------------------

export function captureSettings(app: App, userId: string, channel: string): CaptureSetting[] {
  return all<CaptureSetting>(app.db, `select target_kind kind, target, name, url, collect, scope, updated_at "updatedAt" from capture_settings
    where user_id = ? and channel = ? and (collect is not null or scope is not null) order by target_kind desc, updated_at, target`, userId, channel);
}

/** `patch`: only what it names changes, null takes that one back. The row stays, so that another device learns of it. `by`: whoever changes it. */
export function saveCaptureSetting(app: App, userId: string, channel: string, patch: z.infer<typeof captureSettingSchema>, by = userId): CaptureSetting {
  const key = [userId, channel, patch.kind, patch.target];
  const read = () => one<CaptureSetting>(app.db, `select target_kind kind, target, name, url, collect, scope, updated_at "updatedAt" from capture_settings
    where user_id = ? and channel = ? and target_kind = ? and target = ?`, ...key);
  const old = read();
  const next = { name: "", url: "", collect: null, scope: null, ...old, ...given(patch) };
  const values = [next.name, next.url, next.collect, next.scope, now(), by, ...key];
  if (old) run(app.db, "update capture_settings set name = ?, url = ?, collect = ?, scope = ?, updated_at = ?, updated_by = ? where user_id = ? and channel = ? and target_kind = ? and target = ?", ...values);
  else run(app.db, "insert into capture_settings(name, url, collect, scope, updated_at, updated_by, user_id, channel, target_kind, target) values(?,?,?,?,?,?,?,?,?,?)", ...values);
  audit(app, by, "capture.setting", `${channel}:${patch.target}`, { ...(by === userId ? {} : { userId }), name: next.name, from: { collect: old?.collect ?? null, scope: old?.scope ?? null }, to: { collect: next.collect, scope: next.scope } });
  return read()!;
}

export function captureRules(app: App, userId: string): CaptureRule[] {
  return all<{ id: string; name: string; conditions: string; collect: CapturePolicy | null; scope: CaptureScope | null; enabled: number }>(app.db,
    "select id, name, conditions, collect, scope, enabled from capture_rules where user_id = ? and deleted_at is null order by ord, id", userId)
    .map((r) => ({ ...r, conditions: json<CaptureCondition>(r.conditions, { any: [] }), enabled: !!r.enabled }));
}

function ownRule(app: App, userId: string, id: string): CaptureRule {
  const rule = captureRules(app, userId).find((r) => r.id === id);
  if (!rule) throw new HttpError(404, "没有这条采集规则，或它不是你的");
  return rule;
}

const given = <T extends object>(patch: T) => Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));

export function saveCaptureRule(app: App, userId: string, patch: z.infer<typeof captureRulePatch>, id?: string): CaptureRule {
  const old = id ? ownRule(app, userId, id) : undefined;
  if (!old && (!patch.name || !patch.conditions)) throw new HttpError(400, "新规则要有名字和条件");
  const r = captureRuleSchema.parse({ ...old, ...given(patch) });
  if (!r.collect && !r.scope) throw new HttpError(400, "收集和范围至少填一个，不然这条规则什么也不改");
  const depth = (c: CaptureCondition): number => 1 + Math.max(0, ..."all" in c ? c.all.map(depth) : "any" in c ? c.any.map(depth) : "not" in c ? [depth(c.not)] : [0]);
  if (depth(r.conditions) > 8) throw new HttpError(400, "条件嵌套不能超过 8 层");
  // A chat is one piece of material: it cannot be 仅私下 for one sentence and 跟着我 for the next.
  if (r.scope && captureFields(r.conditions).some((f) => OF_ONE_MESSAGE.includes(f)) && CHAT_KINDS.some((kind) => holds(r.conditions, { kind }) !== false))
    throw new HttpError(400, "聊天的范围按整个会话算，不看单独一句话：给范围的规则不能用“内容里的词”“谁说的”“工作时间以外”，除非同时限定类型是文档、日程或妙记");
  const to = id ?? newId("cr");
  const values = [r.name, JSON.stringify(r.conditions), r.collect, r.scope, Number(r.enabled), now(), userId, to, userId];
  if (old) run(app.db, "update capture_rules set name = ?, conditions = ?, collect = ?, scope = ?, enabled = ?, updated_at = ?, updated_by = ? where id = ? and user_id = ?", ...values);
  else run(app.db, `insert into capture_rules(name, conditions, collect, scope, enabled, updated_at, updated_by, id, user_id, ord)
    values(?,?,?,?,?,?,?,?,?,(select coalesce(max(ord), 0) + 1 from capture_rules where user_id = ?))`, ...values, userId);
  audit(app, userId, old ? "capture.rule.change" : "capture.rule.add", to, { ...(old ? { from: old } : {}), to: r });
  return { ...r, id: to };
}

export function removeCaptureRule(app: App, userId: string, id: string): CaptureRule {
  const old = ownRule(app, userId, id);
  run(app.db, "update capture_rules set deleted_at = ?, updated_at = ?, updated_by = ? where id = ?", now(), now(), userId, id);
  audit(app, userId, "capture.rule.remove", id, { from: old });
  return old;
}

export function orderCaptureRules(app: App, userId: string, ids: string[]): CaptureRule[] {
  const rules = captureRules(app, userId);
  if (ids.length !== rules.length || rules.some((r) => !ids.includes(r.id))) throw new HttpError(409, "采集规则已经变了，请刷新后再排序");
  tx(app.db, () => ids.forEach((id, i) => run(app.db, "update capture_rules set ord = ?, updated_at = ?, updated_by = ? where id = ?", i + 1, now(), userId, id)));
  audit(app, userId, "capture.rule.order", userId, { ids });
  return captureRules(app, userId);
}

// ---- deciding -----------------------------------------------------------------------

/**
 * What is known of a piece of material; what is not known leaves a condition on it undecided. `target`: its own id
 * first, then what it is in (the pages above it, its folder, its knowledge base).
 */
export type CaptureFacts = {
  kind: CaptureKind; target?: string[]; peer?: string[]; name?: string; muted?: boolean; external?: boolean; offHours?: boolean; text?: string; sender?: string[];
};
export type Origin = { by: "setting" | "default" } | { by: "rule"; rule: string; name: string };
export type Decided<T> = { value: T } & Origin;
/** Not kept because they said so, not by the default of its kind. */
export const refused = (d: Decided<CapturePolicy>) => d.value === "skip" && d.by !== "default";

/** One person's settings and rules, read once for a pass over many chats or documents. */
export function captureBook(app: App, userId: string, channel: string) {
  const settings = new Map(captureSettings(app, userId, channel).map((s) => [s.target, s]));
  const rules = captureRules(app, userId).filter((r) => r.enabled);
  function decide<K extends "collect" | "scope">(knob: K, facts: CaptureFacts, fallback: NonNullable<CaptureRule[K]>): Decided<NonNullable<CaptureRule[K]>> {
    type V = NonNullable<CaptureRule[K]>;
    for (const target of facts.target ?? []) {
      const own = settings.get(target)?.[knob];
      if (own) return { value: own as V, by: "setting" };
    }
    const rule = rules.find((r) => r[knob] && holds(r.conditions, facts));
    return rule ? { value: rule[knob] as V, by: "rule", rule: rule.id, name: rule.name } : { value: fallback, by: "default" };
  }
  return {
    settings,
    rules: rules.length,
    /** Changes with the rules and with what is said of a document: what was left out for its content is looked at again then. */
    version: one<{ at: string | null }>(app.db, `select max(at) at from (select max(updated_at) at from capture_rules where user_id = ?
      union all select max(updated_at) at from capture_settings where user_id = ? and channel = ? and target_kind <> 'chat') said`, userId, userId, channel)?.at ?? "",
    /** Whether any rule turns on this. */
    uses: (field: CaptureField) => rules.some((r) => captureFields(r.conditions).includes(field)),
    /** The ids rules name as `target`, for telling which of them a document is in. */
    targets: () => rules.flatMap((r) => targetsOf(r.conditions)),
    collect: (facts: CaptureFacts, fallback: CapturePolicy) => decide("collect", facts, fallback),
    scope: (facts: CaptureFacts, fallback: CaptureScope) => decide("scope", facts, fallback),
    /** Whether some of it might be kept once it has been read: a rule that waits for the content counts as if it held. */
    mayKeep(facts: CaptureFacts, fallback: CapturePolicy): boolean {
      const own = (facts.target ?? []).map((t) => settings.get(t)?.collect).find(Boolean);
      if (own) return own !== "skip";
      for (const r of rules) {
        const held = r.collect ? holds(r.conditions, facts) : false;
        if (held !== false && r.collect !== "skip") return true;
        if (held) return false;
      }
      return fallback !== "skip";
    },
  };
}
const targetsOf = (c: CaptureCondition): string[] =>
  "all" in c || "any" in c ? ("all" in c ? c.all : c.any).flatMap(targetsOf) : "not" in c ? targetsOf(c.not) : c.field === "target" ? [c.value].flat().map(String) : [];

/** Which of these a rule would match: `maybe` when it takes the content to tell. */
export function tryCondition(c: CaptureCondition, facts: CaptureFacts): "yes" | "maybe" | "no" {
  const held = holds(c, facts);
  return held ? "yes" : held === undefined && captureFields(c).some((f) => OF_ONE_MESSAGE.includes(f)) ? "maybe" : "no";
}

// ---- around the capture code --------------------------------------------------------

/** What the person something is captured for said about it, asked by address before it is read and again with what it says. */
export type CaptureFilter = {
  /** Why it is left out, null to keep it. */
  skip(url: string, read?: { title: string; text: string }): Promise<string | null>;
  /** Who it is for, null when they said nothing. */
  scope(url: string, read: { title: string; text: string }): Promise<CaptureScope | null>;
};
/** Read, and left out for what it says: nothing of it is stored. */
export class LeftOut extends HttpError { constructor(why: string) { super(422, why); } }

/** Putting a scope on stored sources, which the sources themselves do (context/sources/intake/capture-scope.ts). */
export type CaptureScopes = {
  keepPrivate(app: App, userId: string, id: string): Promise<void>;
  chooseScope(app: App, userId: string, id: string, scope: CaptureScope | null): Promise<void>;
};
declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints { captureScopes: CaptureScopes }
}

// ---- why something was not kept -----------------------------------------------------

const KEEP_DAYS = 90;
type NotKept = { channel: string; kind: TargetKind | "event" | "meeting"; target: string; messageId?: string; name?: string };

/** Which chat, document or message was not kept, and why: never what it said. A chat left out at every poll has one line, written again once a day. */
export function noteNotKept(app: App, userId: string, what: NotKept, why: Origin) {
  const key = [userId, what.channel, what.kind, what.target, what.messageId ?? ""], rule = why.by === "rule" ? why.rule : null;
  const last = one<{ by: string; rule: string | null; at: string }>(app.db, `select decided_by "by", rule_id "rule", at from material_decisions
    where user_id = ? and channel = ? and target_kind = ? and target = ? and message_id = ?`, ...key);
  if (last && last.by === why.by && last.rule === rule && Date.now() - Date.parse(last.at) < 86400_000) return;
  if (last) run(app.db, "update material_decisions set result = 'skip', detail = '[]', name = ?, decided_by = ?, rule_id = ?, at = ? where user_id = ? and channel = ? and target_kind = ? and target = ? and message_id = ?", what.name ?? "", why.by, rule, now(), ...key);
  else run(app.db, "insert into material_decisions(name, result, decided_by, rule_id, at, user_id, channel, target_kind, target, message_id) values(?,'skip',?,?,?,?,?,?,?,?)", what.name ?? "", why.by, rule, now(), ...key);
}

export type NotKeptRow = { kind: string; target: string; messageId: string; name: string; by: Origin["by"]; rule: string | null; ruleName: string | null; at: string };
export function notKept(app: App, userId: string, channel: string, opts: { limit: number; before?: string }): NotKeptRow[] {
  return all<NotKeptRow>(app.db, `select d.target_kind kind, d.target, d.message_id "messageId", d.name, d.decided_by "by", d.rule_id "rule", r.name "ruleName", d.at
    from material_decisions d left join capture_rules r on r.id = d.rule_id where d.user_id = ? and d.channel = ? and d.decided_by in ('setting', 'rule', 'default') and d.at < ? order by d.at desc limit ?`,
    userId, channel, opts.before ?? "9999", opts.limit);
}

/** Hourly, with the other logs (main.ts). */
export function pruneNotKept(app: App, at = Date.now()) {
  return Number(run(app.db, "delete from material_decisions where at < ?", new Date(at - KEEP_DAYS * 86400_000).toISOString()).changes);
}
