import { z } from "zod";
import type { App } from "../../core/app.ts";
import { truncate } from "../../core/util.ts";
import { conditionHolds, OPS, type ConditionOf } from "../base/conditions.ts";
import { extensions } from "../modules/extension-points.ts";

/**
 * Reading what a saved script printed, without a model (docs/v2/loops/script-wake.md): the conditions on
 * its output, and where the scripts themselves come from. The library is the rules module's 预查库; the
 * app layer puts it in here (app/wake-scripts.ts), so a wake, or a metric that a script takes
 * (context/metrics/script-take.ts), can use it without importing that loop.
 */

/** Code belongs to one bounded wake. It has no entry in the shared probe library. */
export const temporaryScript = z.strictObject({
  name: z.string().trim().min(1).max(40).regex(/^[\p{L}\p{N}_.-]+$/u),
  runtime: z.enum(["node", "python", "bash"]),
  code: z.string().min(1).max(12_000).refine(s => !!s.trim(), "临时脚本不能为空"),
  timeout_sec: z.number().int().min(1).max(120).default(20),
});
export type TemporaryScript = z.infer<typeof temporaryScript>;
export type ScriptArgs = Record<string, string | number | boolean>;
export type ScriptRun = { ok: boolean; output: string; error?: string; ms: number };
/** `via`: what it runs for, in its event. `outputLimit`: how much it may print (20 000 characters unless said). */
export type ScriptTry = { parentId: string | null; spaceId: string; userId: string; title: string; via?: "wake" | "metric"; outputLimit?: number };
export type WakeScripts = {
  list(app: App): { name: string; description: string }[] | Promise<{ name: string; description: string }[]>;
  /** Changes whenever the owner saves the script again; null when there is none by this name. */
  version(app: App, name: string): string | null | Promise<string | null>;
  /** What it does, whole: for whoever is asked to mend it. */
  code(app: App, name: string): { runtime: string; code: string } | null | Promise<{ runtime: string; code: string } | null>;
  /** Put to the owner on a card that is still unanswered. */
  proposed(app: App, name: string): boolean | Promise<boolean>;
  /** Run it once inside an existing run (no run of its own): the repeated checks of one wake. */
  check(app: App, name: string, args: ScriptArgs, at: { runId: string; spaceId: string; signal?: AbortSignal }, temporary?: TemporaryScript): Promise<ScriptRun>;
  /** Run it once as a probe run under `parentId`, to be seen on the runs page. */
  tryOnce(app: App, name: string, args: ScriptArgs, at: ScriptTry, temporary?: TemporaryScript): Promise<ScriptRun & { runId: string }>;
};
declare module "../modules/extension-points.ts" {
  interface ExtensionPoints { wakeScripts: WakeScripts }
}
export const wakeScripts = () => extensions("wakeScripts")[0];

/** Text in a fenced block: never read as Markdown or HTML wherever it lands (a model's material, a card, a notification). */
export function fenced(text: string, limit: number) {
  return "```text\n" + truncate(text, limit).replace(/```/g, "ʼʼʼ") + "\n```";
}

// ---- conditions on the output ------------------------------------------------

const FIELD = /^(text|changed|(json|changed)\.[^\s]+)$/;
export type OutputCondition = ConditionOf<string>;
const leaf = z.object({
  field: z.string().regex(FIELD, "field 用 text、json.<字段路径>、changed 或 changed.<字段路径>"),
  op: z.enum(OPS),
  value: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
});
const condition: z.ZodType<OutputCondition> = z.lazy(() => z.union([
  leaf,
  z.object({ all: z.array(condition).min(1).max(20) }),
  z.object({ any: z.array(condition).min(1).max(20) }),
  z.object({ not: condition }),
])) as z.ZodType<OutputCondition>;
export const outputCondition = condition;

const parsed = (text: string): unknown => {
  try { return JSON.parse(text); } catch { return undefined; }
};
const at = (value: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((v, key) => v !== null && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined, value);
/** What a leaf compares: a value as it is, a list of values, an object as its JSON. */
const comparable = (v: unknown): unknown => v !== null && typeof v === "object" && !(Array.isArray(v) && v.every((x) => x === null || typeof x !== "object")) ? JSON.stringify(v) : v;

/**
 * Whether the output meets the condition; undefined when it lacks a value the condition turns on. A figure
 * that is not there is never read as 0 or as “no”: the caller counts it as a check that did not work.
 * `baseline`: the first output, what `changed` compares with (undefined: this one is the first).
 */
export function outputHolds(c: OutputCondition, output: string, baseline?: string): boolean | undefined {
  const now = parsed(output), before = baseline === undefined ? undefined : parsed(baseline);
  return conditionHolds<string>(c, (field) => {
    if (field === "text") return output;
    if (field === "changed") return baseline !== undefined && output !== baseline;
    const path = field.slice(field.indexOf(".") + 1), value = at(now, path);
    if (field.startsWith("json.") || value === undefined || value === null) return comparable(value);
    return baseline !== undefined && JSON.stringify(value) !== JSON.stringify(at(before, path));
  });
}

/**
 * How bad an output is by its condition, larger being worse: the first figure the condition compares with a
 * number, or undefined when it compares none (then no output is worse than another).
 */
export function badness(c: OutputCondition, output: string, flip = false): number | undefined {
  if ("all" in c || "any" in c) {
    for (const x of "all" in c ? c.all : c.any) {
      const n = badness(x, output, flip);
      if (n !== undefined) return n;
    }
    return undefined;
  }
  if ("not" in c) return badness(c.not, output, !flip);
  if (c.op !== "gte" && c.op !== "lte") return undefined;
  const n = Number(c.field === "text" ? output : at(parsed(output), c.field.slice(c.field.indexOf(".") + 1)) ?? NaN);
  return Number.isFinite(n) ? (c.op === "gte") === flip ? -n : n : undefined;
}

/**
 * What time an output says its data is from (`field`: `json.<path>`), as a number only to be compared with another
 * output's of the same script; undefined when it is not there or no time.
 */
export function dataTime(output: string, field: string): number | undefined {
  const v = at(parsed(output), field.slice(field.indexOf(".") + 1));
  const t = typeof v === "number" ? v : typeof v !== "string" || !v.trim() ? NaN : Number.isNaN(Number(v)) ? Date.parse(v) : Number(v);
  return Number.isNaN(t) ? undefined : t;
}

/** Whether the condition compares with the first output at all. */
export const comparesChange = (c: OutputCondition): boolean =>
  "all" in c ? c.all.some(comparesChange) : "any" in c ? c.any.some(comparesChange) : "not" in c ? comparesChange(c.not) : c.field.startsWith("changed");

const OP_TEXT: Record<(typeof OPS)[number], string> = { equals: "是", contains: "包含", startsWith: "开头是", endsWith: "结尾是", matches: "匹配", in: "是其中之一", is: "是", gte: "至少", lte: "至多" };

/** The condition as a person reads it: “errors 至少 10，并且 输出不包含「正常」”. */
export function describeOutput(c: OutputCondition): string {
  if ("all" in c) return c.all.map(group).join("，并且 ");
  if ("any" in c) return c.any.map(group).join("，或者 ");
  if ("not" in c) {
    const x = c.not;
    if ("field" in x && x.op === "contains") return `${spaced(x.field)}里没有${quoted(x.value)}`;
    return `不满足（${describeOutput(x)}）`;
  }
  if (c.field === "changed" || c.field.startsWith("changed.")) return `${spaced(c.field)}${c.value === false || c.value === "false" ? "和开始时一样" : "和开始时不一样"}`;
  if (c.op === "contains") return `${spaced(c.field)}里有${quoted(c.value)}`;
  if (c.op === "is") return `${spaced(c.field)}${c.value === false || c.value === "false" ? "为否" : "为是"}`;
  return `${name(c.field)} ${OP_TEXT[c.op]} ${Array.isArray(c.value) ? c.value.join("、") : String(c.value)}`;
}
const group = (c: OutputCondition) => ("all" in c || "any" in c ? `（${describeOutput(c)}）` : describeOutput(c));
const name = (field: string) => field === "text" || field === "changed" ? "输出" : field.slice(field.indexOf(".") + 1);
const spaced = (field: string) => { const n = name(field); return n === "输出" ? n : `${n} `; };
const quoted = (v: unknown) => (Array.isArray(v) ? v : [v]).map((x) => `「${String(x)}」`).join("或");
