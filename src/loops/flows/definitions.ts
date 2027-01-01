import { seqFlatMap, seqSome } from "../../core/seq.ts";
import { policyScope, groupItems } from "../../kernel/agent/prompt/ai-policy.ts";
import { findAgentSpec } from "../../kernel/agent/prompt/specs.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { validateExecution } from "../../kernel/agent/execution.ts";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { commitLibrary } from "../../core/git.ts";
import { HttpError, json, stableJson } from "../../core/util.ts";
import type { Item } from "../../context/items/store.ts";
import { declaredGroupTools, TOOL_GROUPS } from "../../agents/tool-help.ts";
import { drivenStage, stageDriver } from "./ports/ledger-ports.ts";
import { pruneGateGrants } from "./gates.ts";
import { pluginObjectKind } from "../../kernel/modules/plugins/catalog/objects.ts";

import { createHash } from "node:crypto";
import { all, one, run, setKv } from "../../core/db.ts";
import { getSpace } from "../../core/spaces.ts";
import { pickedSection } from "../../context/wiki/outline/asked.ts";
import { tierShape } from "../../kernel/modules/plugins/catalog/tiers.ts";
import { flowSignals, stageRunners } from "../../kernel/modules/plugins/hooks/process-hooks.ts";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { byPerson, checkFlowPeople, gatePerson, ITEM_OWNER, roleRefOf } from "./people.ts";

const providerId = z.string().regex(/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]{0,47}$/);
const providerParams = z.record(z.string(), z.unknown()).optional();
const slug = z.string({ error: "id 必须是文字" }).regex(/^[a-z0-9][a-z0-9-]{0,47}$/, "id 只能用小写字母、数字和连字符，最长 48 字符");
const text = (max: number) => z.string({ error: "必须填写文字" }).trim().min(1, "文字不能为空").max(max, `文字不能超过 ${max} 字符`);
export const tierSchema = z.string().min(1);
const aiChoice = z.object({ profile: text(200), model: text(200).optional(), effort: text(100).optional() }).strict();
export const budgetSchema = z.object({ minutes: z.number().positive("分钟预算必须大于 0").max(525600).optional(), fixes: z.number().int().min(0).max(20).optional(), trials: z.number().int().nonnegative("试验预算不能小于 0").max(100000).optional() }).strict();
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "时刻必须写成 HH:mm（00:00–23:59）");
const weekdays = z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
const objectName = z.union([z.enum(["code-work", "design"]), z.templateLiteral([z.string(), ":", z.string()], { error: "这种内置对象在后续阶段实现" })]);
/** A person a stage names (loops/flows/people.ts): omem user id, name, `owner`, or `item-owner`. */
const personRef = z.object({ person: z.string({ error: "person 写 omem 用户的 id、名字、owner 或 item-owner" }).trim().min(1, "person 不能为空").max(100, "person 最长 100 字符") }).strict();
/** 团队跟踪设置里的角色，轮到时才看现在是谁（context/items/tracking/roles.ts）。 */
const roleRef = z.object({ role: slug }).strict();
const carrier = z.union([
  z.object({ runner: providerId, with: providerParams }).strict(),
  z.object({ run: z.object({ agent: slug.optional(), skill: slug.optional(), local: z.boolean().optional().describe("这一段需要本机工作区或本机命令") }).strict() }).strict(),
  z.object({ object: z.enum(["trials", "fixes"]), agent: slug.optional(), skill: slug.optional() }).strict(),
  /** `create`：轮到时还没有挂上，就替人建一张（requests/tickets.ts）；不写就等人挂。 */
  z.object({ object: objectName, create: z.literal(true).optional() }).strict(),
  personRef,
  roleRef,
  z.enum(["owner", "wait"]),
], { error: "承担者只能是 run、object、person、role、owner 或 wait；插件对象在后续阶段实现" });
export const gateSchema = z.union([z.enum(["auto", "confirm"]), personRef, roleRef], { error: "关卡只能是 auto、confirm、{ person: <人> } 或 { role: <角色> }" });
export const stageFields = z.object({
  id: slug, name: text(200), note: text(1000).optional(), needs: z.array(slug).optional(), when: text(300).optional(), by: carrier,
  tools: z.array(z.string().refine((n) => declaredGroupTools("study").includes(n), "阶段 tools 只允许 study 分组里的工具")).max(6).optional(),
  done: z.union([text(300), z.object({ signal: z.union([z.enum(["git.pushed", "git.merged"]), providerId]), with: providerParams }).strict(), z.object({ object: objectName, status: z.union([text(100), z.array(text(100)).min(1, "至少写一个状态")]) }).strict()], { error: "完成规则只能是 confirm、Git 信号、对象状态或一句话；其他规则在后续阶段实现" }).optional(),
  gate: gateSchema.default("auto"), fixed: z.boolean().default(false),
  /** The item owner assigns one independent reviewer to a named deliverable. */
  acceptance: z.object({ independent: z.literal(true), role: slug.optional() }).strict().optional(),
  confirm: z.literal("supervisor").optional(),
  ai: z.union([tierSchema, aiChoice]).optional(), at: clock.optional(),
  window: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/, "时间段必须写成 HH:mm-HH:mm").refine((s) => s.slice(0, 5) !== s.slice(6), "时间段的开始和结束不能相同").optional(),
  budget: budgetSchema.optional(), escalate: z.object({ to: tierSchema, max: z.number().int().min(0).max(100) }).strict().optional(),
  /** 哪几级的事项才有这一段（团队跟踪的级别编号，和 `ai` 的模型档位无关）；不写就都有。 */
  tiers: z.array(tierShape.id).min(1, "tiers 至少写一个级别").max(6).optional(),
  together: z.literal("push", { error: "together 只能写 push：同一次推送的几件事项一起做这一段" }).optional(),
}).strict();
const stageSchema = stageFields.refine((s) => !s.together || typeof s.by === "object" && "run" in s.by, { path: ["together"], message: "together 只用于由运行承担（by: { run: … }）的阶段" }).refine((s) => !(typeof s.done === "object" && "signal" in s.done) || s.by === "owner" || s.by === "wait" || !!byPerson(s), { path: ["done"], message: "Git 信号只允许用于 person、owner 或 wait 承担的阶段" });
export const flowSchema = z.object({
  id: slug, name: text(200), description: text(2000).optional(),
  /** 归哪个空间：有这个空间“改流程”权限的人能改，只能用在它和它下面的仓库空间。不写是通用流程，实例主人管。 */
  space: text(100).optional(),
  /** 每一段开头列的材料先从哪个 Wiki 栏目里挑，写成“空间/栏目 id”；不写和平时一样。 */
  section: text(200).optional(),
  /** 从哪份流程复制来的，和复制时知识库的提交（team/copy.ts）。 */
  from: z.object({ flow: slug, version: z.string().regex(/^[0-9a-f]{7,64}$/).optional() }).strict().optional(),
  for: z.object({ kinds: z.array(z.enum(["todo", "waiting", "watch", "decision"], { error: "事项类型只能是 todo / waiting / watch / decision" })).optional(), spaces: z.array(text(100)).optional() }).strict().optional(),
  repeat: z.object({ from: slug, every: z.union([z.enum(["manual", "done", "day"]), z.array(weekdays).min(1, "至少选一个星期").refine((v) => new Set(v).size === v.length, "星期不能重复")]).default("manual"),
    /** 自己接连开始几轮以后，再开新的一轮才先问；不写按 `flows.autoAdvance` 数段。 */
    auto: z.number({ error: "auto 填 0–50 的整数" }).int("auto 填 0–50 的整数").min(0, "auto 填 0–50 的整数").max(50, "auto 填 0–50 的整数").optional() }).strict().optional(),
  stages: z.array(stageSchema).min(1, "流程至少需要一个阶段").max(20, "流程最多 20 个阶段"),
}).strict().superRefine((f, ctx) => {
  const seen = new Set<string>();
  f.stages.forEach((s, i) => {
    if (s.acceptance && (s.by !== "wait" || s.when || s.done || s.gate !== "auto" || s.at || s.window || s.tiers || s.budget || s.tools || s.confirm || s.ai || s.escalate))
      ctx.addIssue({ code: "custom", path: ["stages", i, "acceptance"], message: "独立验收用 by: wait，单独指派和决定。不能按条件跳过、自动完成或交给模型" });
    const kinds = [typeof s.by === "object" && "object" in s.by ? s.by.object : null, typeof s.done === "object" && "object" in s.done ? s.done.object : null];
    for (const kind of new Set(kinds)) if (kind?.includes(":")) {
      const def = pluginObjectKind(kind);
      if (!def) ctx.addIssue({ code: "custom", path: ["stages", i], message: `没有这种对象：${kind}；装了对应的插件才有` });
      else if (typeof s.done === "object" && "object" in s.done && s.done.object === kind) for (const status of [s.done.status].flat()) {
        if (status !== "updated" && !Object.hasOwn(def.statuses, status)) ctx.addIssue({ code: "custom", path: ["stages", i, "done", "status"], message: `${def.label}没有这种状态：${status}` });
      }
    }
    if (typeof s.by === "object" && "create" in s.by && s.by.create && !(s.by.object.includes(":") && (!pluginObjectKind(s.by.object) || pluginObjectKind(s.by.object)!.create)))
      ctx.addIssue({ code: "custom", path: ["stages", i, "by", "create"], message: `${objectWords(s.by.object)}不能替人建：只有插件写了 create 的对象可以` });
    if (seen.has(s.id)) ctx.addIssue({ code: "custom", path: ["stages", i, "id"], message: "阶段 id 不能重复" });
    for (const n of s.needs ?? []) if (!seen.has(n)) ctx.addIssue({ code: "custom", path: ["stages", i, "needs"], message: `前提 ${n} 必须是列表中更早的阶段` });
    seen.add(s.id);
    const isRun = typeof s.by === "object" && ("run" in s.by || "object" in s.by && ["trials", "fixes"].includes(s.by.object));
    if (s.confirm && !(s.done === "confirm" && typeof s.by === "object" && "run" in s.by)) ctx.addIssue({ code: "custom", path: ["stages", i, "confirm"], message: "confirm: supervisor 用于运行结果的完成确认（by.run、done: confirm）" });
    if (s.tools?.includes("study_push")) ctx.addIssue({ code: "custom", path: ["stages", i, "tools"], message: "study_push 只能由宿主按范围临时授予" });
    if (s.tools?.length && !isRun) ctx.addIssue({ code: "custom", path: ["stages", i, "tools"], message: "附加工具只适用于运行或 trials 阶段" });
    if (s.ai && !isRun) ctx.addIssue({ code: "custom", path: ["stages", i, "ai"], message: "指定 AI 只适用于由运行承担的阶段" });
    if (s.budget?.minutes !== undefined && !isRun && !(typeof s.by === "object" && "runner" in s.by)) ctx.addIssue({ code: "custom", path: ["stages", i, "budget"], message: "时间预算只适用于由运行承担的阶段" });
    if (s.escalate && (!isRun || !s.ai)) ctx.addIssue({ code: "custom", path: ["stages", i, "escalate"], message: "升档只适用于写了 ai 的运行阶段" });
  });
  if (f.repeat?.auto !== undefined && f.repeat.every === "manual") ctx.addIssue({ code: "custom", path: ["repeat", "auto"], message: "auto 只用于会自己开始下一轮的流程（every 不是 manual）" });
  if (f.repeat && !seen.has(f.repeat.from)) ctx.addIssue({ code: "custom", path: ["repeat", "from"], message: "下一轮的起点必须是清单里的阶段 id" });
  if (f.stages.every((s) => s.tiers)) ctx.addIssue({ code: "custom", path: ["stages"], message: "至少有一段不写 tiers：没定级的事项也要有事可做" });
  if (f.repeat && f.stages.find((s) => s.id === f.repeat!.from)?.tiers) ctx.addIssue({ code: "custom", path: ["repeat", "from"], message: "下一轮的起点每一级都要有，不能写 tiers" });
}).transform((f) => ({ ...f, stages: f.stages.map((s, i) => ({ ...s, fixed: !!s.acceptance || s.fixed, needs: s.needs ?? (i ? [f.stages[i - 1].id] : []) })) }));
export type FlowDefinition = z.infer<typeof flowSchema>;
export type FlowStage = FlowDefinition["stages"][number];
export const ordinaryOwnerTurn = (stage: FlowStage) => stage.by === "owner" && stage.done !== "confirm" && typeof stage.done !== "object";

const OBJECT_NAMES: Record<string, string> = { design: "方案", "code-work": "编码交办" };
const objectWords = (kind: string) => pluginObjectKind(kind)?.label ?? OBJECT_NAMES[kind] ?? kind;
// `updated` is reserved: the object's revision moved (a new commit, a new comment) while its status stayed.
const statusWords = (kind: string, status: string) => status === "updated" ? "有更新" : pluginObjectKind(kind)?.statuses[status] ?? status;
export const creates = (s: Pick<FlowStage, "by">) => typeof s.by === "object" && "create" in s.by && !!s.by.create;
const bare = (s: string) => s.replace(/[。！？\s]+$/, "");
const aiWords = (ai: FlowStage["ai"]) => typeof ai === "object" ? `用 ${[ai.profile, ai.model, ai.effort].filter(Boolean).join(" · ")}` : ai === "strong" ? "用好的模型" : ai === "cheap" ? "用省的模型" : ai === "standard" ? "用中档的模型" : "用默认的模型";
export function describeFlow(f: FlowDefinition) {
  const r = f.repeat;
  if (!r) return "";
  const start = f.stages.find((s) => s.id === r.from)!.name;
  const asks = r.auto === undefined ? "连续自动开始到上限先问你" : r.auto ? `接连自动开始 ${r.auto} 轮后先问你` : "每次开始前先问你";
  const names = { mon: "一", tue: "二", wed: "三", thu: "四", fri: "五", sat: "六", sun: "日" };
  return `${r.every === "manual" ? "做完以后停着，你点了才开始下一轮" : r.every === "done" ? `做完以后开始下一轮，${asks}` : `${r.every === "day" ? "每天" : `每周${r.every.map((d) => names[d]).join("、周")}`}开始新的一轮，上一轮没做完就不开新的${r.auto === undefined ? "" : `，${asks}`}`}，从「${start}」起`;
}
/** A person ref as the definitions read it with no app at hand: the owner is “你”, the item's owner “事项主人”. */
const plainPerson = (ref: string) => ref === ITEM_OWNER ? "事项主人" : ref === "owner" ? "你" : roleRefOf(ref) ? `角色「${roleRefOf(ref)}」` : ref;
/**
 * A stage in the owner's words: who does it, how it starts, what ends it and when it is needed. The definitions page and the confirm card say the same thing.
 * `person`: how a named person reads (loops/flows/people.ts personLabel turns ids into names).
 * `you`: how the item's owner reads: “你” to whoever starts it on their own items, “事项主人” in a team's flow.
 */
export async function describeStage(s: FlowStage, person: (ref: string) => string | Promise<string> = plainPerson, you = "你") {
  const fixes = typeof s.by === "object" && "object" in s.by && s.by.object === "fixes";
  const trials = typeof s.by === "object" && "object" in s.by && s.by.object === "trials";
  const object = typeof s.by === "object" && "object" in s.by ? objectWords(s.by.object) : null;
  const run = typeof s.by === "object" && "run" in s.by ? s.by.run : null;
  const doer = byPerson(s), starter = gatePerson(s);
  const who = doer ? await person(doer) : "";
  return {
    carrier: s.acceptance ? "事项主人指定本次验收人和交付版本" : typeof s.by === "object" && "runner" in s.by ? `这个阶段会由插件 ${s.by.runner} 执行：${stageRunners.get(s.by.runner)?.def.describe ?? "运行器已停用"}` : fixes ? "逐条改缺陷，评审通过后重跑" : typeof s.by === "object" && "object" in s.by && s.by.object === "trials" ? "按确认的方向逐个去试" : s.by === "owner" ? `${you}来做` : doer ? `${who}来做` : s.by === "wait" ? "只等进展" : object ? creates(s) ? `替人建一张${object}，建好跟着它走` : `跟着${object}走` : `${!run?.agent || run.agent === "assistant" ? "助手来做" : `交给 ${run.agent}`}${run?.skill ? `，用技能 ${run.skill}` : ""}`,
    gate: starter ? `开始前先问${await person(starter)}，${await person(starter)}点了才开始` : s.gate === "confirm" ? `开始前先问${you}` : ordinaryOwnerTurn(s) ? "轮到时记入事项进展" : s.by === "owner" ? `轮到就来找${you}` : doer ? `轮到就发卡片给${who}` : s.by === "wait" ? "轮到就开始等" : "轮到就自己开始",
    done: s.acceptance ? "由指定的验收人确认通过。上线另行确认" : typeof s.done === "object" ? "signal" in s.done ? s.done.signal === "git.pushed" ? `改动推到远端就算做完（${doer ? `${who}或${you}` : you}也可以自己点做完）` : s.done.signal === "git.merged" ? "改动合进目标分支就算做完" : (flowSignals.get(s.done.signal)?.def.describe ?? "等的信号现在没人能判断") + `（${doer ? `${who}或${you}` : you}也可以自己点做完）` : `${objectWords(s.done.object)}到了 ${[s.done.status].flat().map((status) => statusWords(typeof s.done === "object" && "object" in s.done ? s.done.object : "", status)).join(" / ")} 算做完` : s.done === "confirm" ? doer ? `${who}说做完了还要${you}点头` : `做完要${you}点头` : s.done ? bare(s.done) : fixes ? "改完并重跑或预算用满就算做完" : trials ? "队列做完或本轮预算用满就算做完" : object ? `${object}完成就算做完` : s.by === "owner" ? "助手核实完成后记下，不用回来点" : doer ? `${who}说做完了就算做完` : "交了结果就算做完",
    when: s.when ? `只在需要时做：${bare(s.when)}` : "",
    ai: s.ai || s.escalate ? `${aiWords(s.ai)}${s.escalate ? `；拿不准时最多请${aiWords(s.escalate.to).replace(/^用/, "")}看 ${s.escalate.max} 次` : ""}` : "",
    time: [s.at ? `这一轮 ${s.at} 以后开始` : "", s.window ? `只在 ${s.window.replace("-", "–")} 之间开始` : ""].filter(Boolean).join("；"),
    budget: [fixes ? `最多改 ${s.budget?.fixes ?? 2} 条` : "", typeof s.by === "object" && "object" in s.by && s.by.object === "trials" && s.budget?.trials !== undefined ? `最多 ${s.budget.trials} 个试验` : "", s.budget?.minutes !== undefined ? `最多跑 ${s.budget.minutes} 分钟` : ""].filter(Boolean).join("、"),
  };
}

export const runnerIdentity = (id: string) => ({ id, name: stageRunners.get(id)?.def.name ?? id });
export const signalIdentity = (id: string) => ({ id, name: flowSignals.get(id)?.def.name ?? ({ "git.pushed": "推到远端", "git.merged": "合进目标分支" } as Record<string, string>)[id] ?? id });

/** Fix verification inherits each unspecified field from the first trials stage. */
export function studyStageCarrier(by: Extract<FlowStage["by"], { object: "trials" | "fixes" }>, stages: readonly FlowStage[]) {
  if (by.object === "trials") return by;
  const t = stages.find(s => typeof s.by === "object" && "object" in s.by && s.by.object === "trials");
  const fallback = typeof t?.by === "object" && "object" in t.by && t.by.object === "trials" ? t.by : undefined;
  return { ...by, agent: by.agent ?? fallback?.agent, skill: by.skill ?? fallback?.skill };
}

const summarizeAgent = (by: { agent?: string; skill?: string }) => ({
  kind: !by.agent || by.agent === "assistant" ? "assistant" : "profile", id: by.agent ?? "assistant",
  name: !by.agent || by.agent === "assistant" ? "助手" : by.agent, skill: by.skill ?? null,
});

/** Typed summary for clients that do not interpret YAML or localized descriptions. */
export async function summarizeStage(s: FlowStage, stages: readonly FlowStage[] = [], person: (ref: string) => string = plainPerson) {
  const by = s.by;
  const carrier = by === "owner" ? { kind: "owner", name: "本人" } : by === "wait" ? { kind: "wait", name: "等待" }
    : "runner" in by ? { kind: "runner", ...runnerIdentity(by.runner), params: by.with ?? {} }
    : "run" in by ? summarizeAgent(by.run)
    : "person" in by ? { kind: "person", id: by.person, name: person(by.person) }
    : "role" in by ? { kind: "role", id: by.role, name: person(byPerson(s)!) }
    : { kind: "object", id: by.object, name: objectWords(by.object), ...(by.object === "trials" || by.object === "fixes" ? { run: summarizeAgent(studyStageCarrier(by, stages)) } : {}) };
  const done = typeof s.done === "object" ? "signal" in s.done
    ? { kind: "signal", ...signalIdentity(s.done.signal), params: s.done.with ?? {} }
    : { kind: "object", id: s.done.object, name: objectWords(s.done.object), statuses: [s.done.status].flat() }
    : { kind: s.done === "confirm" ? "confirm" : s.done ? "instruction" : "default", name: (await describeStage(s, person)).done, instruction: s.done ?? null };
  const starter = gatePerson(s);
  const gate = starter ? { kind: "person", id: starter, name: person(starter) } : { kind: s.gate as "auto" | "confirm" };
  return { id: s.id, name: s.name, carrier, gate, done, time: { at: s.at ?? null, window: s.window ?? null, minutes: s.budget?.minutes ?? null } };
}

export function parseFlow(raw: string, installed = true, previous?: FlowDefinition): FlowDefinition {
  let value: unknown;
  try { value = YAML.parse(raw); } catch (e) { throw new HttpError(400, `流程 YAML 格式不对：${(e as Error).message}`); }
  const parsed = flowSchema.safeParse(value, { error: () => "字段类型不对，或包含第一期不支持的字段" });
  if (!parsed.success) throw new HttpError(400, `流程定义不对：${parsed.error.issues.map((i) => `${i.path.join(".")}：${i.message}`).join("；")}`);
  if (installed) validateInstalledFlow(parsed.data, previous);
  return parsed.data;
}

function validateInstalledFlow(flow: FlowDefinition, previous?: FlowDefinition) {
  for (const s of flow.stages) {
    const old = previous?.stages.find(stage => stage.id === s.id);
    if (!sameHook(s.by, old?.by) && typeof s.by === "object" && "runner" in s.by) validateProvider(s.by.runner, stageRunners.get(s.by.runner)?.def, s.by.with);
    if (!sameHook(s.done, old?.done) && typeof s.done === "object" && "signal" in s.done && s.done.signal.includes(":"))
      validateProvider(s.done.signal, flowSignals.get(s.done.signal)?.def, s.done.with);
  }
}

/** Tool grammar is static; execution requires the current tool group and its stage driver. */
function unavailableStudyReferences(stage: FlowStage) {
  const active = TOOL_GROUPS.find(group => group.id === "study")?.tools ?? [];
  const missing = (stage.tools ?? []).filter(name => !active.includes(name));
  if (drivenStage(stage) && !stageDriver(stage) && typeof stage.by === "object" && "object" in stage.by) missing.push(stage.by.object);
  return missing;
}

/** Compare the capability and its effective parameters, independently of YAML key order. */
function sameHook(next: FlowStage["by"] | FlowStage["done"], old: FlowStage["by"] | FlowStage["done"]) {
  const hook = (value: typeof next) => typeof value === "object" && ("runner" in value || "signal" in value)
    ? { id: "runner" in value ? value.runner : value.signal, params: value.with ?? {} } : value;
  return isDeepStrictEqual(hook(next), hook(old));
}

/** Save boundaries retain only references from the currently saved template. `userId` is who saves: a Wiki section named in it is one they can see. */
export async function parseFlowForSave(app: App, raw: string, userId: string) {
  const next = parseFlow(raw, false);
  const path = file(app, next.id);
  const previous = existsSync(path) ? parseFlow(readFileSync(path, "utf8"), false) : undefined;
  const parsed = parseFlow(raw, true, previous);
  // The people it names exist and can use omem now; whether each reads an item is checked when it starts there.
  await checkFlowPeople(app, parsed.stages);
  const home = parsed.space ? await getSpace(app, parsed.space) : null;
  if (parsed.section && parsed.section !== previous?.section) {
    const { ref } = await pickedSection(app, userId, parsed.section, parsed.space);
    if (ref !== parsed.section) throw new HttpError(400, `section 要写成 ${ref}`);
  }
  if (home && !(await flowSpaces(app, parsed))!.size) throw new HttpError(400, `for.spaces 里没有「${home.name}」和它下面的仓库，这份流程哪里都用不上`);
  for (const stage of parsed.stages) {
    const name = typeof stage.by === "object" && "run" in stage.by ? stage.by.run.agent : typeof stage.by === "object" && "agent" in stage.by ? stage.by.agent : undefined;
    const scope = policyScope(app, "flow-stage", name, name ? findAgentSpec(app, name) ?? undefined : undefined);
    for (const choice of [stage.ai, stage.escalate?.to]) {
      if (!choice) continue;
      if (typeof choice === "string" && !app.config.agents.groups.some(g => g.id === choice)) throw new HttpError(400, "不认识的 AI 组：" + choice);
      if (!scope?.use.length && !scope?.deny.length) continue;
      if (typeof choice === "string" && !groupItems(app, choice).length) continue;
      await validateExecution(app, { ...(typeof choice === "string" ? { profile: choice } : choice), source: "flow", reason: stage.name }, (await hostAccount(app)).userId, false, scope);
    }
  }
  return parsed;
}

export function unavailableFlowReferences(f: FlowDefinition) {
  return f.stages.flatMap(s => {
    const refs: { kind: "runner" | "signal"; stage: string; id: string; reason: string }[] = [];
    if (typeof s.by === "object" && "runner" in s.by && !stageRunners.has(s.by.runner))
      refs.push({ kind: "runner", stage: s.id, id: s.by.runner, reason: "运行器已停用" });
    if (typeof s.done === "object" && "signal" in s.done && s.done.signal.includes(":") && !flowSignals.has(s.done.signal))
      refs.push({ kind: "signal", stage: s.id, id: s.done.signal, reason: "信号现在没人能判断" });
    return refs;
  });
}

function validateProvider(id: string, def: { params?: Record<string, unknown> } | undefined, params: unknown) {
  if (!def) throw new HttpError(400, `未注册流程能力 ${id}`);
  if (def.params) {
    const result = new AjvJsonSchemaValidator().getValidator(def.params)(params ?? {});
    if (!result.valid) throw new HttpError(400, `${id} 的 with 不符合声明：${result.errorMessage}`);
  }
}

function file(app: App, id: string) {
  if (!slug.safeParse(id).success) throw new HttpError(400, "流程 id 不合法");
  const dir = join(app.libraryDir, "_flows");
  const path = join(dir, `${id}.yaml`);
  for (const p of [dir, path]) if (existsSync(p) && lstatSync(p).isSymbolicLink()) throw new HttpError(400, "流程不支持符号链接");
  return path;
}
export type FlowFile = { id: string; raw: string; definition: FlowDefinition | null; problem: string | null };
/** 这份流程用得上的空间，null 是不限。归空间的只有那个空间和它下面的仓库空间，`for.spaces` 在里面再缩小。 */
export async function flowSpaces(app: App, f: Pick<FlowDefinition, "space" | "for">): Promise<ReadonlySet<string> | null> {
  const named = f.for?.spaces?.length ? f.for.spaces : null;
  if (!f.space) return named && new Set(named);
  const own = (await all<{ id: string }>(app.db, "select id from spaces where id=? or parent_id=?", f.space, f.space)).map(s => s.id);
  return new Set(named ? own.filter(id => named.includes(id)) : own);
}
/** A definition without a space restriction is shared across all authorized spaces. */
export async function flowVisibleIn(app: App, definition: FlowDefinition | null, spaces: ReadonlySet<string> | null) {
  if (!spaces) return true;
  if (!definition || !spaces.size) return false;
  const applicable = await flowSpaces(app, definition);
  return !applicable || [...applicable].some(space => spaces.has(space));
}
export function listFlows(app: App): FlowFile[] {
  const dir = join(app.libraryDir, "_flows");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith(".yaml")).sort().map((n) => {
    const id = n.slice(0, -5);
    let raw = "";
    try {
      raw = readFileSync(file(app, id), "utf8");
      const definition = parseFlow(raw, false);
      if (definition.id !== id) throw new HttpError(400, "定义 id 必须与文件名相同");
      return { id, raw, definition, problem: null };
    } catch (e) { return { id, raw, definition: null, problem: (e as Error).message }; }
  });
}
export async function readFlow(app: App, id: string, visibleSpaces: ReadonlySet<string> | null = null): Promise<FlowDefinition> {
  const path = file(app, id);
  const missing = () => new HttpError(404, `没有流程 ${id}`);
  if (!existsSync(path)) throw missing();
  const raw = readFileSync(path, "utf8");
  let f: FlowDefinition;
  try {
    f = parseFlow(raw, false);
    if (f.id !== id) throw new HttpError(400, "定义 id 必须与文件名相同");
  } catch (error) {
    if (visibleSpaces) throw missing();
    throw error;
  }
  if (!await flowVisibleIn(app, f, visibleSpaces)) throw missing();
  return f;
}
export const hasRunner = (f: FlowDefinition) => f.stages.some(s => typeof s.by === "object" && "runner" in s.by);
// Key order independent: a definition read back from the database may list its keys in another order.
const runnerGrant = (f: FlowDefinition) => createHash("sha256").update(stableJson(f)).digest("hex");
// Approvals saved before the grant ignored key order.
const legacyRunnerGrant = (f: FlowDefinition) => createHash("sha256").update(JSON.stringify(f)).digest("hex");
export async function runnerApproved(app: App, f: FlowDefinition, itemId?: string) {
  return seqSome([runnerGrant(f), legacyRunnerGrant(f)], async hash => !!await one(app.db, "select 1 from kv where key=? and value=?", "flow-runner:" + f.id, hash)
    || !!itemId && !!await one(app.db, "select 1 from kv where key=? or (key=? and value=?)", "flow-runner-version:" + hash, "item-runner:" + itemId, hash));
}
export async function retainItemRunnerGrant(app: App, itemId: string, f: FlowDefinition) {
  await run(app.db, "insert or replace into kv(key,value) values(?,?)", "item-runner:" + itemId, runnerGrant(f));
}
// Preserve the previous template's approval for snapshots, including approvals saved by older hosts.
async function replaceRunnerGrant(app: App, id: string, next?: FlowDefinition) {
  const key = "flow-runner:" + id;
  await run(app.db, "insert or ignore into kv(key,value) select 'flow-runner-version:' || value, ? from kv where key=?", id, key);
  if (next) await run(app.db, "insert or replace into kv(key,value) values(?,?)", key, runnerGrant(next));
  else await run(app.db, "delete from kv where key=?", key);
}
const EDITED = "flow-edited:";
/** 现在这份内容是谁最后改的。自带的、插件带来的、直接改文件的没有记录，是 null。 */
export async function flowEditedBy(app: App, f: FlowDefinition) {
  const saved = json<{ by: string; hash: string } | null>((await one<{ value: string }>(app.db, "select value from kv where key=?", EDITED + f.id))?.value, null);
  return saved?.hash === runnerGrant(f) ? saved.by : null;
}
/** `author`：谁写的这一版；带插件执行动作的由主人批准后才存，写的人是提交的那位。 */
export async function saveFlow(app: App, raw: string, by: string, confirmedRunner = false, author = by) {
  const f = await parseFlowForSave(app, raw, by);
  if (hasRunner(f) && !(confirmedRunner && by === (await hostAccount(app)).userId) && !await runnerApproved(app, f)) throw new HttpError(403, "含插件运行器的流程需要本人确认");
  const path = file(app, f.id);
  mkdirSync(join(app.libraryDir, "_flows"), { recursive: true });
  writeFileSync(path, raw.endsWith("\n") ? raw : `${raw}\n`);
  await replaceRunnerGrant(app, f.id, hasRunner(f) ? f : undefined);
  await setKv(app.db, EDITED + f.id, JSON.stringify({ by: author, hash: runnerGrant(f) }));
  await pruneGateGrants(app, f.id, f.stages);
  commitLibrary(app.libraryDir, `${by}: 保存流程 ${f.id}`);
  return f;
}
export async function removeFlow(app: App, id: string, by = "user") {
  const path = file(app, id);
  if (!existsSync(path)) throw new HttpError(404, `没有流程 ${id}`);
  unlinkSync(path);
  await run(app.db, "delete from kv where key in (?,?)", "flow-checks:" + id, EDITED + id);
  await replaceRunnerGrant(app, id);
  await pruneGateGrants(app, id, []);
  commitLibrary(app.libraryDir, `${by}: 删除流程 ${id}`);
}
export async function flowAppliesTo(app: App, definition: FlowDefinition, item: Pick<Item, "kind" | "spaceId">) {
  const kinds = definition.for?.kinds;
  return (!kinds || kinds.some(kind => kind === item.kind)) && await flowVisibleIn(app, definition, new Set([item.spaceId]));
}
export async function flowsFor(app: App, item: Pick<Item, "kind" | "spaceId">, flows = listFlows(app)) {
  return seqFlatMap(flows, async (f) => f.definition && await flowAppliesTo(app, f.definition, item) ? [f.definition] : []);
}
/**
 * A flow a plugin (a scene pack) brings, copied into the library only when there is none of that id:
 * one the owner has, or changed, stays as it is. Checked like any saved flow (the object kinds it
 * names must be there now). Returns whether it was added.
 */
export function addFlowIfMissing(app: App, raw: string, name: string, by: string) {
  const f = parseFlow(raw);
  if (f.id !== name) throw new HttpError(400, `流程 id ${f.id} 要和文件名 ${name} 相同`);
  const target = file(app, f.id);
  if (existsSync(target)) return false;
  mkdirSync(join(app.libraryDir, "_flows"), { recursive: true });
  writeFileSync(target, raw.endsWith("\n") ? raw : `${raw}\n`, { flag: "wx" });
  commitLibrary(app.libraryDir, `${by}: 添加流程 ${f.id}`);
  return true;
}
export const flowExists = (app: App, id: string) => existsSync(file(app, id));
/** 这个空间的级别选得到这份流程：通用的，和归它或它上面那个空间的。 */
export async function flowExistsFor(app: App, id: string, spaceId: string) {
  const f = listFlows(app).find((x) => x.id === id);
  return !!f && (!f.definition?.space || (await flowSpaces(app, f.definition))!.has(spaceId));
}
export function seedBuiltinFlows(app: App, packageRoot: string) {
  const dir = join(packageRoot, "flows", "library");
  if (!existsSync(dir)) return [];
  const added: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".yaml")) continue;
    const raw = readFileSync(join(dir, entry.name), "utf8");
    const f = parseFlow(raw, false);
    if (entry.name !== `${f.id}.yaml`) throw new HttpError(400, "内置流程 id 必须与文件名相同");
    const target = file(app, f.id);
    if (existsSync(target) || f.stages.some(stage => unavailableStudyReferences(stage).length > 0)) continue;
    validateInstalledFlow(f);
    mkdirSync(join(app.libraryDir, "_flows"), { recursive: true });
    writeFileSync(target, raw, { flag: "wx" });
    added.push(f.id);
  }
  if (added.length) commitLibrary(app.libraryDir, `omem: 添加内置流程 ${added.join("、")}`);
  return added;
}
