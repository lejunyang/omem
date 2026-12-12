import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import { actuatorStep, browserLocator, type BrowserSteps } from "./browser-steps.ts";
import type { BrowserResult, BrowserTask } from "../bridge/browser-bridge.ts";

export const replayInputs = z.record(z.string().min(1).max(80), z.union([z.string().max(60_000), z.number().finite(), z.boolean()]));
const interpolate = (s: string, inputs: Record<string, string>) => s.replace(/\{\{([\p{L}\p{N}_-]+)\}\}/gu, (_, name: string) => inputs[name]!);
function substitute(value: unknown, inputs: Record<string, string>): unknown {
  if (typeof value === "string") return interpolate(value, inputs);
  if (Array.isArray(value)) return value.map(v => substitute(v, inputs));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,substitute(v,inputs)]));
  return value;
}
export function replayArguments(data: BrowserSteps, inputs: z.infer<typeof replayInputs>, from?: string) {
  const index = from === undefined ? 0 : data.steps.findIndex(s => s.id === from);
  if (index < 0) throw new HttpError(400, `技能没有步骤 ${from}，from 请填步骤 id`);
  const definitions = new Set(data.inputs.map(i => i.name));
  for (const name of Object.keys(inputs)) if (!definitions.has(name)) throw new HttpError(400, `技能没有输入 ${name}，请按 inputs 中的名字传值`);
  const values: Record<string, string> = Object.create(null);
  for (const input of data.inputs) {
    const value = inputs[input.name];
    if (input.required !== false && (value === undefined || value === "")) throw new HttpError(400, `请提供输入 ${input.name}（${input.label}）`);
    values[input.name] = value === undefined ? "" : String(value);
  }
  const steps = data.steps.slice(index).map(({ sourceStep, ...s }) => {
    const parsed = actuatorStep.safeParse(substitute(s, values));
    if (!parsed.success) throw new HttpError(400, `步骤 ${s.id} 替换输入后无效：${parsed.error.issues.map(e => `${e.path.join('.')}: ${e.message}`).join('；')}`);
    return parsed.data;
  });
  return { steps, from: data.steps[index]!.id, startStep: index + 1, totalSteps: data.steps.length, site: data.site };
}
export const replayStepResult = z.object({ id: z.string().min(1).max(128), ok: z.boolean(), actionDone: z.boolean(), data: z.unknown().optional() }).strict();
export const replayProgressSchema = z.object({
  steps: z.array(replayStepResult).max(200), stoppedAt: z.string().min(1).max(128), text: z.string().max(200_000),
  candidates: z.array(z.object({ locator: browserLocator, description: z.string().max(500).optional() }).strict()).max(50).optional(),
  screenshot: z.string().max(4 * 1024 * 1024).regex(/^[\w+/]*={0,2}$/).optional(),
}).strict();
export const replayResultSchema = z.object({
  steps: z.array(replayStepResult).max(200),
  stoppedAt: z.string().min(1).max(128).optional(),
  reason: z.enum(["missing", "ambiguous", "expectation", "page_error", "login", "pending", "timeout"]).optional(),
  text: z.string().max(200_000).optional(), candidates: replayProgressSchema.shape.candidates,
  screenshot: replayProgressSchema.shape.screenshot,
});

/** Keep the step ledger even when extracted data exceeds the bridge's field budget. */
function compactData(value: unknown, budget: number) {
  const json = JSON.stringify(value);
  if (!json || Buffer.byteLength(json) <= budget) return value;
  const bytes = Buffer.from(json);
  let end = budget;
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return { jsonPrefix: bytes.toString("utf8", 0, end) };
}
export function normalizeReplayResult(task: BrowserTask, input: BrowserResult): BrowserResult {
  const parsed = replayResultSchema.safeParse(input.result);
  if (!parsed.success) throw new HttpError(400, `回放结果缺少步骤或现场：${parsed.error.issues.slice(0,3).map(e=>`${e.path.join('.')}: ${e.message}`).join('；')}`);
  const result = parsed.data;
  const expected = task.args.steps as BrowserSteps["steps"];
  const offset = task.args.startStep as number;
  if (result.steps.some((s,i) => s.id !== expected[i]?.id || (s.ok && !s.actionDone))) throw new HttpError(400, "回放结果的步骤顺序或执行状态与任务不符");
  let index: number | undefined;
  if (input.ok) {
    if (result.steps.length !== expected.length || result.steps.some(s => !s.ok) || result.stoppedAt || result.reason) throw new HttpError(400, "回放成功需要每一步动作及预期都通过");
  } else {
    index = expected.findIndex(s=>s.id===result.stoppedAt);
    if (index < 0 || !result.reason || result.text === undefined) throw new HttpError(400, "回放停下需要 stoppedAt、reason 和页面文字 text");
    const done = result.steps.slice(0,index);
    if (done.length !== index || done.some(s=>!s.ok) || result.steps.length > index+1 || result.steps[index]?.ok) throw new HttpError(400, "停下前的步骤必须逐步通过，停止步骤不能标成成功");
    if (result.reason === "ambiguous" && !result.candidates?.length) throw new HttpError(400, "定位到多个元素时需要 candidates");
  }
  const truncated = [...(input.truncated ?? [])];
  const budget = Math.floor(60_000 / Math.max(1,result.steps.length));
  result.steps = result.steps.map(s => {
    if (s.data === undefined) return s;
    const data = compactData(s.data,budget);
    if (data !== s.data && !truncated.includes("steps.data")) truncated.push("steps.data");
    return {...s,data};
  });
  if (result.candidates) {
    let used=0;
    result.candidates=result.candidates.filter(c => {
      used+=Buffer.byteLength(JSON.stringify(c));
      if(used<=20_000) return true;
      if(!truncated.includes("candidates")) truncated.push("candidates");
      return false;
    });
  }
  const step = index === undefined ? undefined : expected[index];
  const { value, ...shownStep } = step ?? {};
  const hint = result.reason === "pending" ? "在等本人批准，请用本任务的 taskId 调 browser_wait 领取执行结果。"
    : step ? `停在第 ${offset + index!} 步（${step.id}）。用 browser_act 处理现场后，再用 browser_replay 的 from 指定接着执行的步骤 id。` +
      (result.steps[index!]?.actionDone ? "这一步的动作已执行，请先检查预期，避免重复提交。" : "")
    : undefined;
  return { ...input, ...(truncated.length ? {truncated} : {}), result: { ...result, skill: task.skill,
    ...(step ? { step: shownStep, stepNumber: offset + index! } : {}), ...(hint ? { hint } : {}) } };
}
