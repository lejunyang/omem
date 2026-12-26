import { seqEach } from "../../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { capturePolicy, type CapturePolicy } from "../../../core/config.ts";
import { all, one, run, tx, withinTx } from "../../../core/db.ts";
import { HttpError, json, newId, now } from "../../../core/util.ts";
import { conditionHolds } from "../../base/conditions.ts";
import { audit } from "../permissions.ts";

/**
 * What each person decided about their own captured material (docs/v2/context/capture-privacy.md 第 2、3 节): whether
 * it is kept and digested (`collect`) and who it is for (`scope`). A setting for the very chat or document goes
 * first, then their rules in order (each of the two takes the first rule that fills it in), then what they chose for its
 * kind, then the rules the owner wrote for everyone, then the default of its kind, which the channel knows. The channel
 * gives the facts: adapters/channels/lark/personal/chats.ts for chats, docs/lark-doc-filter.ts for documents. This is
 * only about their own copy.
 */
export const SCOPES = ["private", "mine", "shared"] as const;
export type CaptureScope = (typeof SCOPES)[number];
export const SCOPE_LABELS: Record<CaptureScope, string> = { private: "仅私下", mine: "跟着我", shared: "可以共享" };
export const COLLECT_LABELS: Record<CapturePolicy, string> = { skip: "不采集", store: "只保存", involved: "与我有关才整理", ingest: "保存并整理" };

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
  offHours: "工作时间以外", text: "内容里的词", sender: "谁说的", about: "一句话说明，模型看内容判断符不符合",
} as const;
export type CaptureField = keyof typeof CAPTURE_FIELDS;
/** Known only once a message or a document has been read; of a message, not of the chat it is in. */
const OF_ONE_MESSAGE: CaptureField[] = ["text", "sender", "offHours", "about"];
const FLAGS: CaptureField[] = ["muted", "external", "offHours"];

const word = z.string().trim().min(1).max(200);
/** How long the one sentence of a rule may be. */
export const SENTENCE = 400;
/**
 * `names`: what the ids in `value` are called, for showing the rule to its person; deciding does not look at it.
 * `unsure`, on what a model judges: what it could not tell is not kept until it can.
 */
type Leaf = { field: CaptureField; op: "equals" | "in" | "contains" | "startsWith" | "endsWith" | "is"; value: string | boolean | string[]; names?: Record<string, string>; unsure?: "hold" };
export type CaptureCondition = Leaf | { all: CaptureCondition[] } | { any: CaptureCondition[] } | { not: CaptureCondition };
const leaf = z.object({
  field: z.enum(Object.keys(CAPTURE_FIELDS) as [CaptureField, ...CaptureField[]]),
  op: z.enum(["equals", "in", "contains", "startsWith", "endsWith", "is"]),
  value: z.union([z.string().trim().min(1).max(SENTENCE), z.boolean(), z.array(word).min(1).max(100)]),
  names: z.record(z.string().max(200), z.string().max(500)).optional(),
  unsure: z.literal("hold").optional(),
}).superRefine((c, ctx) => {
  const wrong = (message: string) => ctx.addIssue({ code: "custom", message });
  if (c.field === "about") { if (c.op !== "equals" || typeof c.value !== "string") wrong("一句话说明用 equals，值是那句话"); return; }
  if (typeof c.value === "string" && c.value.length > 200) return wrong("最多 200 个字");
  if (c.unsure) return wrong("只有一句话说明能写 unsure");
  if (FLAGS.includes(c.field) !== (c.op === "is") || (c.op === "is") !== (typeof c.value === "boolean")) return wrong("免打扰、有外部成员、工作时间以外用 is，值是 true 或 false；别的条件不用 is");
  if ((c.field === "kind" || c.field === "target") && !["equals", "in"].includes(c.op)) return wrong("类型和具体的会话用 equals 或 in");
  if (c.field === "kind" && [c.value].flat().some((v) => !Object.hasOwn(CAPTURE_KINDS, String(v)))) wrong(`类型只有：${JSON.stringify(CAPTURE_KINDS)}`);
});
const conditions: z.ZodType<CaptureCondition> = z.lazy(() => z.union([
  leaf, z.object({ all: z.array(conditions).min(1).max(30) }), z.object({ any: z.array(conditions).min(1).max(30) }), z.object({ not: conditions }),
]));
export const captureConditions = conditions.describe(`{field, op, value}，或 {all: […]}、{any: […]}、{not: …} 组合。field：${JSON.stringify(CAPTURE_FIELDS)}。kind 的取值：${JSON.stringify(CAPTURE_KINDS)}。target 填会话 id、文档或知识库的 token，names 写它们各叫什么（编号到名字，给他看规则时用）。文字类用 contains / equals / startsWith / endsWith / in，不分大小写。about 用 equals，值是一句话，例如“聊到招聘和薪资的”，每条消息或每篇文档由决策模型判断；一条规则最多一句，别的条件先判，不满足就不问模型；unsure: "hold" 是判断不了就先不收`);

const collect = capturePolicy.nullable(), scope = z.enum(SCOPES).nullable();
const captureRuleSchema = z.object({ name: z.string().trim().min(1).max(60), conditions: captureConditions, collect: collect.default(null), scope: scope.default(null), enabled: z.boolean().default(true) });
/** What a call changes of a rule; a new one needs its name and conditions. */
export const captureRulePatch = z.object({ name: z.string().trim().min(1).max(60).optional(), conditions: captureConditions.optional(), collect: collect.optional(), scope: scope.optional(), enabled: z.boolean().optional() });
export const captureSettingSchema = z.object({ kind: z.enum(TARGET_KINDS), target: z.string().trim().min(1).max(200), name: z.string().max(500).optional(), url: z.string().max(1000).optional(), collect: collect.optional(), scope: scope.optional() });

export type CaptureRule = z.infer<typeof captureRuleSchema> & { id: string };
export type CaptureSetting = { kind: TargetKind; target: string; name: string; url: string; collect: CapturePolicy | null; scope: CaptureScope | null; updatedAt: string };

const leaves = (c: CaptureCondition): Leaf[] => ("all" in c || "any" in c ? ("all" in c ? c.all : c.any).flatMap(leaves) : "not" in c ? leaves(c.not) : [c]);
/** The fields a condition turns on. */
const captureFields = (c: CaptureCondition): CaptureField[] => leaves(c).map((l) => l.field);
/** What a model judges of it, in the person's words. */
export function sentenceOf(c: CaptureCondition): { says: string; hold: boolean } | null {
  const l = leaves(c).find((x) => x.field === "about");
  return l ? { says: String(l.value), hold: l.unsure === "hold" } : null;
}
/** Whether the rule is for what its sentence fits (true) or for what it does not (“不是……的”). */
export function meansFit(c: CaptureCondition): boolean {
  if ("not" in c) return !meansFit(c.not);
  const inside = "all" in c ? c.all : "any" in c ? c.any : [];
  return inside.filter((x) => leaves(x).some((l) => l.field === "about")).every(meansFit);
}
/** The same with another sentence in it. */
export function withSentence(c: CaptureCondition, says: string): CaptureCondition {
  if ("all" in c) return { all: c.all.map((x) => withSentence(x, says)) };
  if ("any" in c) return { any: c.any.map((x) => withSentence(x, says)) };
  if ("not" in c) return { not: withSentence(c.not, says) };
  return c.field === "about" ? { ...c, value: says } : c;
}
function holds(c: CaptureCondition, facts: CaptureFacts): boolean | undefined {
  return conditionHolds<CaptureField>(c, (field) => {
    if (field !== "about") return facts[field];
    const { says } = sentenceOf(c)!, yes = facts.said?.get(says);
    return yes === undefined ? undefined : yes ? says : "";
  });
}

// ---- what they set ------------------------------------------------------------------

export async function captureSettings(app: App, userId: string, channel: string): Promise<CaptureSetting[]> {
  return all<CaptureSetting>(app.db, `select target_kind kind, target, name, url, collect, scope, updated_at "updatedAt" from capture_settings
    where user_id = ? and channel = ? and (collect is not null or scope is not null) order by target_kind desc, updated_at, target`, userId, channel);
}

/** `patch`: only what it names changes, null takes that one back. The row stays, so that another device learns of it. `by`: whoever changes it. */
export async function saveCaptureSetting(app: App, userId: string, channel: string, patch: z.infer<typeof captureSettingSchema>, by = userId): Promise<CaptureSetting> {
  const key = [userId, channel, patch.kind, patch.target];
  const read = () => one<CaptureSetting>(app.db, `select target_kind kind, target, name, url, collect, scope, updated_at "updatedAt" from capture_settings
    where user_id = ? and channel = ? and target_kind = ? and target = ?`, ...key);
  const old = await read();
  const next = { name: "", url: "", collect: null, scope: null, ...old, ...given(patch) };
  const values = [next.name, next.url, next.collect, next.scope, now(), by, ...key];
  if (old) await run(app.db, "update capture_settings set name = ?, url = ?, collect = ?, scope = ?, updated_at = ?, updated_by = ? where user_id = ? and channel = ? and target_kind = ? and target = ?", ...values);
  else await run(app.db, "insert into capture_settings(name, url, collect, scope, updated_at, updated_by, user_id, channel, target_kind, target) values(?,?,?,?,?,?,?,?,?,?)", ...values);
  await audit(app, by, "capture.setting", `${channel}:${patch.target}`, { ...(by === userId ? {} : { userId }), name: next.name, from: { collect: old?.collect ?? null, scope: old?.scope ?? null }, to: { collect: next.collect, scope: next.scope } });
  return (await read())!;
}

type RuleRow = Omit<CaptureRule, "conditions" | "enabled"> & { conditions: string; enabled: number };
const ruleOf = (r: RuleRow): CaptureRule => ({ ...r, conditions: json<CaptureCondition>(r.conditions, { any: [] }), enabled: !!r.enabled });
export const captureRules = async (app: App, userId: string): Promise<CaptureRule[]> =>
  (await all<RuleRow>(app.db, "select id, name, conditions, collect, scope, enabled from capture_rules where user_id = ? and everyone = 0 and deleted_at is null order by ord, id", userId)).map(ruleOf);
/**
 * What the owner wrote for everyone: a default with conditions. It says how a thing is collected and never who may see
 * it, and no model reads anyone's messages for it; both of those are each person's own to say.
 */
export const everyoneRules = async (app: App): Promise<CaptureRule[]> =>
  (await all<RuleRow>(app.db, "select id, name, conditions, collect, scope, enabled from capture_rules where everyone = 1 and deleted_at is null order by ord, id")).map(ruleOf);
const listOf = async (app: App, userId: string, everyone: boolean) => (everyone ? await everyoneRules(app) : await captureRules(app, userId));

/** A judgement can refer to one of their own rules or to one written for everyone. */
export async function captureRuleById(app: App, userId: string, id: string) {
  const row = await one<RuleRow & { everyone: number }>(app.db, `select id, name, conditions, collect, scope, enabled, everyone from capture_rules
    where id = ? and (user_id = ? or everyone = 1) and deleted_at is null`, id, userId);
  return row && { ...ruleOf(row), everyone: !!row.everyone };
}

/** The bot only needs to know about their own sentences. Global sentences never apply to chats. */
export const hasSentences = async (app: App, userId: string) => (await captureRules(app, userId)).some((r) => r.enabled && !!sentenceOf(r.conditions));

async function ruleIn(app: App, userId: string, id: string, everyone: boolean): Promise<CaptureRule> {
  const rule = (await listOf(app, userId, everyone)).find((r) => r.id === id);
  if (!rule) throw new HttpError(404, "没有这条采集规则，或它不是你的");
  return rule;
}

/** For the audit log: what people wrote for a model says what they keep to themselves, and is on the rule. */
const audited = (r: CaptureRule | z.infer<typeof captureRuleSchema>) => ({ ...r, conditions: withSentence(r.conditions, "…") });
const given = <T extends object>(patch: T) => Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));

/** `everyone`: in the list for everyone, which only the owner may change (the callers see to that); else in `userId`'s own. */
export async function saveCaptureRule(app: App, userId: string, patch: z.infer<typeof captureRulePatch>, id?: string, everyone = false): Promise<CaptureRule> {
  const old = id ? await ruleIn(app, userId, id, everyone) : undefined;
  if (!old && (!patch.name || !patch.conditions)) throw new HttpError(400, "新规则要有名字和条件");
  const r = captureRuleSchema.parse({ ...old, ...given(patch) });
  if (everyone && r.scope) throw new HttpError(400, "全局规则只定怎么处理；谁能看到由每个人自己定");
  if (everyone && !r.collect) throw new HttpError(400, "“怎么处理”要选一个，不然这条规则什么也不改");
  if (everyone && sentenceOf(r.conditions) && CHAT_KINDS.some((kind) => holds(r.conditions, { kind }) !== false))
    throw new HttpError(400, "全局的一句话说明只能管文档、日程和妙记：在条件里限定类型");
  if (!r.collect && !r.scope) throw new HttpError(400, "“怎么处理”和“谁能看到”至少填一个，不然这条规则什么也不改");
  if (captureFields(r.conditions).filter((f) => f === "about").length > 1) throw new HttpError(400, "一条规则最多写一句话说明：两种情况就写成两条规则，或者写进同一句里");
  const depth = (c: CaptureCondition): number => 1 + Math.max(0, ..."all" in c ? c.all.map(depth) : "any" in c ? c.any.map(depth) : "not" in c ? [depth(c.not)] : [0]);
  if (depth(r.conditions) > 8) throw new HttpError(400, "条件嵌套不能超过 8 层");
  // A chat is one piece of material: it cannot be 仅私下 for one sentence and 跟着我 for the next.
  if (r.scope && captureFields(r.conditions).some((f) => OF_ONE_MESSAGE.includes(f)) && CHAT_KINDS.some((kind) => holds(r.conditions, { kind }) !== false))
    throw new HttpError(400, "聊天的范围按整个会话算，不看单独一句话：给范围的规则不能用“内容里的词”“谁说的”“工作时间以外”和一句话说明，除非同时限定类型是文档、日程或妙记");
  const to = id ?? newId("cr");
  const values = [r.name, JSON.stringify(r.conditions), r.collect, r.scope, Number(r.enabled), now(), userId, to];
  if (old) await run(app.db, "update capture_rules set name = ?, conditions = ?, collect = ?, scope = ?, enabled = ?, updated_at = ?, updated_by = ? where id = ?", ...values);
  else await run(app.db, `insert into capture_rules(name, conditions, collect, scope, enabled, updated_at, updated_by, id, user_id, everyone, ord)
    values(?,?,?,?,?,?,?,?,?,?,(select coalesce(max(ord), 0) + 1 from capture_rules where everyone = ? and (everyone = 1 or user_id = ?)))`, ...values, userId, Number(everyone), Number(everyone), userId);
  await audit(app, userId, old ? (everyone ? "capture.everyone.change" : "capture.rule.change") : everyone ? "capture.everyone.add" : "capture.rule.add", to, { ...(old ? { from: audited(old) } : {}), to: audited(r) });
  return { ...r, id: to };
}

export async function removeCaptureRule(app: App, userId: string, id: string, everyone = false): Promise<CaptureRule> {
  const old = await ruleIn(app, userId, id, everyone);
  await run(app.db, "update capture_rules set deleted_at = ?, updated_at = ?, updated_by = ? where id = ?", now(), now(), userId, id);
  await audit(app, userId, everyone ? "capture.everyone.remove" : "capture.rule.remove", id, { from: audited(old) });
  return old;
}

export async function orderCaptureRules(app: App, userId: string, ids: string[], everyone = false): Promise<CaptureRule[]> {
  const rules = await listOf(app, userId, everyone);
  if (ids.length !== rules.length || rules.some((r) => !ids.includes(r.id))) throw new HttpError(409, "采集规则已经变了，请刷新后再排序");
  await tx(app.db, () => seqEach(ids, (id, i) => run(app.db, "update capture_rules set ord = ?, updated_at = ?, updated_by = ? where id = ?", i + 1, now(), userId, id)));
  await audit(app, userId, everyone ? "capture.everyone.order" : "capture.rule.order", userId, { ids });
  return listOf(app, userId, everyone);
}

// ---- deciding -----------------------------------------------------------------------

/**
 * What is known of a piece of material; what is not known leaves a condition on it undecided. `target`: its own id
 * first, then what it is in (the pages above it, its folder, its knowledge base).
 */
export type CaptureFacts = {
  kind: CaptureKind; target?: string[]; peer?: string[]; name?: string; muted?: boolean; external?: boolean; offHours?: boolean; text?: string; sender?: string[];
  /** The sentences a model has judged it by (judge.ts), and whether each fits. One it could not tell is not in here. */
  said?: ReadonlyMap<string, boolean>;
};
/** A rule's sentence still to be judged. */
export type Sentence = { rule: string; name: string; says: string; hold: boolean };
/** `everyone`: by a rule the owner wrote for everyone, not one of theirs. */
export type Origin = { by: "setting" | "default" } | { by: "rule"; rule: string; name: string; everyone?: true };
export type Decided<T> = { value: T } & Origin;
/** What is done when nothing said fits: the default of its kind, or what they chose for that kind (`own`), which the rules for everyone leave alone. */
export type Fallback<T> = T | { own: T };
/** Not kept because someone said so, not by the default of its kind. */
export const refused = (d: Decided<CapturePolicy>) => d.value === "skip" && d.by !== "default";
/** Said by this person; what holds for everyone is no more than a default to them, and to the plugins they turned on. */
export const theirWord = (d: Decided<unknown>) => d.by !== "default" && !(d.by === "rule" && d.everyone);
export const ruleCalled = (d: Extract<Origin, { by: "rule" }>) => `${d.everyone ? "全局" : ""}采集规则“${d.name}”`;

/** One person's settings and rules, read once for a pass over many chats or documents. */
export async function captureBook(app: App, userId: string, channel: string) {
  const settings = new Map((await captureSettings(app, userId, channel)).map((s) => [s.target, s]));
  const rules = (await captureRules(app, userId)).filter((r) => r.enabled), forEveryone = (await everyoneRules(app)).filter((r) => r.enabled), every = [...rules, ...forEveryone];
  /** The rules that count here, in order. */
  const within = (fallback: Fallback<string>) => (typeof fallback === "string" ? every : rules);
  function decide<K extends "collect" | "scope">(knob: K, facts: CaptureFacts, fallback: Fallback<NonNullable<CaptureRule[K]>>): Decided<NonNullable<CaptureRule[K]>> {
    type V = NonNullable<CaptureRule[K]>;
    for (const target of facts.target ?? []) {
      const own = settings.get(target)?.[knob];
      if (own) return { value: own as V, by: "setting" };
    }
    const rule = within(fallback).find((r) => r[knob] && holds(r.conditions, facts));
    if (rule) return { value: rule[knob] as V, by: "rule", rule: rule.id, name: rule.name, ...(forEveryone.includes(rule) ? { everyone: true as const } : {}) };
    return { value: typeof fallback === "object" ? fallback.own : fallback, by: "default" };
  }
  const sentences = new Map(every.flatMap((r) => { const s = sentenceOf(r.conditions); return s ? [[r.id, s] as const] : []; }));
  /** The sentences that `decide` still turns on: of the rules before the first that surely holds, those only waiting for theirs. */
  function open<K extends "collect" | "scope">(knob: K, facts: CaptureFacts, fallback: Fallback<NonNullable<CaptureRule[K]>>): Sentence[] {
    if (!sentences.size || (facts.target ?? []).some((t) => settings.get(t)?.[knob])) return [];
    const now: string = decide(knob, facts, fallback).value, out: (Sentence & { value: string })[] = [];
    for (const r of within(fallback)) {
      const held = r[knob] ? holds(r.conditions, facts) : false, s = sentences.get(r.id);
      if (held) break;
      if (held === false || !s || facts.said?.has(s.says)) continue;
      if ([true, false].some((yes) => holds(r.conditions, { ...facts, said: new Map([...facts.said ?? [], [s.says, yes]]) }))) out.push({ rule: r.id, name: r.name, ...s, value: r[knob]! });
    }
    // The last ones change nothing when they say what comes of it anyway; “不收” by a rule does, an @ of them comes in all the same without it.
    while (out.length && out.at(-1)!.value === now && now !== "skip") out.pop();
    return out;
  }
  return {
    settings,
    rules: every.length,
    /** The rules a model judges, by id; with none of them, no model is ever asked. */
    sentences,
    /** Keep the chat path tied to personal rules, just like hasSentences. */
    chatSentences: rules.some((r) => sentences.has(r.id)),
    open,
    /** Changes with the rules and with what is said of a document: what was left out for its content is looked at again then. */
    version: (await one<{ at: string | null }>(app.db, `select max(at) at from (select max(updated_at) at from capture_rules where user_id = ? or everyone = 1
      union all select max(updated_at) at from capture_settings where user_id = ? and channel = ? and target_kind <> 'chat') said`, userId, userId, channel))?.at ?? "",
    /** Whether any rule turns on this. */
    uses: (field: CaptureField) => every.some((r) => captureFields(r.conditions).includes(field)),
    /** The ids rules name as `target`, for telling which of them a document is in. */
    targets: () => every.flatMap((r) => targetsOf(r.conditions)),
    collect: (facts: CaptureFacts, fallback: Fallback<CapturePolicy>) => decide("collect", facts, fallback),
    scope: (facts: CaptureFacts, fallback: CaptureScope) => decide("scope", facts, fallback),
    /** Whether some of it might be kept once it has been read: a rule that waits for the content counts as if it held. */
    mayKeep(facts: CaptureFacts, fallback: Fallback<CapturePolicy>): boolean {
      const own = (facts.target ?? []).map((t) => settings.get(t)?.collect).find(Boolean);
      if (own) return own !== "skip";
      for (const r of within(fallback)) {
        const held = r.collect ? holds(r.conditions, facts) : false;
        if (held !== false && r.collect !== "skip") return true;
        if (held) return false;
      }
      return (typeof fallback === "object" ? fallback.own : fallback) !== "skip";
    },
  };
}
const targetsOf = (c: CaptureCondition): string[] => leaves(c).flatMap((l) => (l.field === "target" ? [l.value].flat().map(String) : []));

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
  /** What a model makes of it by their sentences (judge.ts), asked last. */
  judge(url: string, read: { title: string; text: string }, to: Bound): Promise<Judged>;
};
/** Where it is about to be stored: the space, and whether that is a team's. */
export type Bound = { space: string; team: boolean };
/** `out`: not kept, and why. `open`: kept, though not judged yet; nobody else gets it meanwhile. */
export type Judged = { out?: string; scope?: CaptureScope; open?: true };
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
export async function noteNotKept(app: App, userId: string, what: NotKept, why: Origin) {
  const key = [userId, what.channel, what.kind, what.target, what.messageId ?? ""], rule = why.by === "rule" ? why.rule : null;
  await withinTx(app.db, async () => {
    const last = await one<{ by: string; rule: string | null; at: string }>(app.db, `select decided_by "by", rule_id "rule", at from material_decisions
    where user_id = ? and channel = ? and target_kind = ? and target = ? and message_id = ?`, ...key);
    if (last && last.by === why.by && last.rule === rule && Date.now() - Date.parse(last.at) < 86400_000) return;
    if (last) await run(app.db, "update material_decisions set result = 'skip', detail = '[]', name = ?, decided_by = ?, rule_id = ?, at = ? where user_id = ? and channel = ? and target_kind = ? and target = ? and message_id = ?", what.name ?? "", why.by, rule, now(), ...key);
    else await run(app.db, "insert into material_decisions(name, result, decided_by, rule_id, at, user_id, channel, target_kind, target, message_id) values(?,'skip',?,?,?,?,?,?,?,?)", what.name ?? "", why.by, rule, now(), ...key);
  });
}

/** `sure`: a model judged it, how sure it was; `waits`: it could not tell, or did not answer. */
export type NotKeptRow = { kind: string; target: string; messageId: string; name: string; by: Origin["by"]; rule: string | null; ruleName: string | null; /** It is one for everyone. */ everyone?: true; at: string; sure?: number; waits?: "model" | "doubt" };
export async function notKept(app: App, userId: string, channel: string, opts: { limit: number; before?: string }): Promise<NotKeptRow[]> {
  return (await all<Omit<NotKeptRow, "everyone"> & { result: string; detail: string; everyone: number | null }>(app.db, `select d.target_kind kind, d.target, d.message_id "messageId", d.name, d.decided_by "by", d.rule_id "rule", r.name "ruleName", r.everyone, d.at, d.result, d.detail
    from material_decisions d left join capture_rules r on r.id = d.rule_id where d.user_id = ? and d.channel = ? and d.decided_by in ('setting', 'rule', 'default') and d.result in ('skip', 'held', 'out') and d.at < ? order by d.at desc limit ?`,
    userId, channel, opts.before ?? "9999", opts.limit)).map(({ result, detail, everyone, ...r }) => {
    const model = json<{ rule?: string; sure?: number }[]>(detail, []).find((c) => c.rule === r.rule);
    return { ...r, ...(everyone ? { everyone: true as const } : {}), ...(model?.sure === undefined ? {} : { sure: model.sure }), ...(result === "skip" ? {} : { waits: result === "held" ? "model" as const : "doubt" as const }) };
  });
}

/** Hourly, with the other logs (main.ts). */
export async function pruneNotKept(app: App, at = Date.now()) {
  return Number((await run(app.db, "delete from material_decisions where at < ?", new Date(at - KEEP_DAYS * 86400_000).toISOString())).changes);
}
