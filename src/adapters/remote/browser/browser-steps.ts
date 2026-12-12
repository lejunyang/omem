import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import { sensitiveKey } from "../recording/redact.ts";
import { requestPathRegex } from "../recording/requests.ts";
import type { RecordedStep } from "../recording/correlate.ts";
import type { RecordingEvidence } from "../recording/recording-evidence.ts";

export const BROWSER_STEPS_FILE = "browser/steps.json";
export const MAX_BROWSER_STEPS_CHARS = 256 * 1024;
const id = z.string().min(1).max(128);
export const browserLocator = z.object({ role: z.string().min(1).max(1000).optional(), name: z.string().min(1).max(2000).optional(),
  text: z.string().min(1).max(4000).optional(), css: z.string().min(1).max(2000).optional() }).strict().refine(l => Object.keys(l).length > 0, "定位至少需要角色、名字、文字或 CSS");
const pattern = z.string().min(1).max(2000).refine(s => { try { new RegExp(s); return true; } catch { return false; } }, "无效的正则表达式");
const point = z.object({ x: z.number().nonnegative(), y: z.number().nonnegative() }).strict();
const dragTarget = z.object({ locator: browserLocator.optional(), point: point.optional(),
  offset: z.object({ x: z.number(), y: z.number() }).strict().optional() }).strict()
  .refine(t => [t.locator, t.point, t.offset].filter(v => v !== undefined).length === 1, "拖拽终点需要且只能选择 locator、point 或 offset");
const pointActions = ["click", "hover", "double_click", "right_click", "scroll", "drag", "upload"];
const scrollValue = (value: string) => /^(up|down|top|bottom)$/.test(value) ||
  /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)\s*,\s*[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) && value.split(",").every(v => Number.isFinite(Number(v)));
export const actuatorStep = z.object({
  id, description: z.string().max(500).optional(),
  action: z.enum(["navigate", "open_tab", "close_tab", "click", "fill", "press_key", "select_option", "wait_for", "extract", "hover", "double_click", "right_click", "scroll", "drag", "upload"]),
  tab: z.union([z.enum(["current", "new_active", "new_background"]), z.object({ tabId: z.number().int().nonnegative() }).strict()]).optional(),
  locator: browserLocator.optional(), value: z.string().max(60_000).optional(),
  point: point.optional(), to: dragTarget.optional(), mode: z.enum(["auto", "pointer", "html5"]).optional(),
  files: z.array(z.object({ ref: z.string().min(1).max(500), name: z.string().min(1).max(500).optional() }).strict()).min(1).max(10).optional(),
  extract: z.record(z.string().min(1).max(128), z.string().min(1).max(2048)).optional(),
  expect: z.object({ urlPattern: pattern.optional(), appears: browserLocator.optional(),
    request: z.object({ method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]), urlPattern: pattern, status: z.number().int().min(100).max(599).optional() }).strict().optional() }).strict().optional(),
  timeoutMs: z.number().int().positive().max(600_000).optional(),
}).strict().superRefine((s, ctx) => {
  const issue = (field: string, message: string) => ctx.addIssue({ code: "custom", path: [field], message });
  if (s.point && s.locator) issue("point", "point 与 locator 只能选择一个");
  if (s.point && !pointActions.includes(s.action)) issue("point", `${s.action} 不支持坐标定位`);
  if (["click", "hover", "double_click", "right_click", "drag"].includes(s.action) && !s.locator && !s.point)
    issue("locator", `${s.action} 需要 locator 或 point`);
  if (s.action === "drag") {
    if (!s.to) issue("to", "drag 需要 to 终点");
  } else {
    if (s.to) issue("to", "to 只用于 drag");
    if (s.mode) issue("mode", "mode 只用于 drag");
  }
  if (s.action === "upload") {
    if (!s.files) issue("files", "upload 需要 files");
  } else if (s.files) issue("files", "files 只用于 upload");
  if (s.action === "scroll" && (s.value === undefined || !scrollValue(s.value)))
    issue("value", "scroll 的 value 应为 up、down、top、bottom 或 x,y 位移");
});
export type ActuatorStep = z.infer<typeof actuatorStep>;
const inputName = z.string().min(1).max(80).regex(/^[\p{L}\p{N}_-]+$/u);
const host = z.string().min(1).max(253).regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/);
export const browserWrite = z.object({ method: z.enum(["POST", "PUT", "PATCH", "DELETE"]), host, pathRegex: pattern, note: z.string().max(500).optional() }).strict();
export type BrowserWrite = z.infer<typeof browserWrite>;
export const browserStepsSchema = z.object({
  site: host, recording: id,
  inputs: z.array(z.object({ name: inputName, label: z.string().min(1).max(200), example: z.string().max(2000).optional(), required: z.boolean().optional() }).strict()).max(100),
  steps: z.array(actuatorStep.safeExtend({ sourceStep: z.number().int().nonnegative().optional() })).min(1).max(200),
  writes: z.array(browserWrite).max(200),
}).strict().describe("固定浏览器步骤，JSON 文件最多 256K 字符；步骤和输入名唯一，模板只引用声明的输入；密钥不保存，受保护填写只能引用一个输入。");
export type BrowserSteps = z.infer<typeof browserStepsSchema>;
export type BrowserRecordedStep = RecordedStep & { action?: RecordedStep["action"] & {
  role?: string; tag?: string; type?: string; selector?: string; locator?: z.infer<typeof browserLocator>; control?: { role?: string; name?: string };
} };
export const secretLabel = (s: string) => sensitiveKey(s) || /密码|口令|令牌|验证码|密钥|passcode|cvv|cvc/i.test(s);
const reference = /^\{\{([\p{L}\p{N}_-]+)\}\}$/u;
const tokenValue = /(?:Bearer\s+[A-Za-z0-9._~+/-]+|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{16,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/i;
const secretAssignment = /(?:password|passwd|pwd|secret|token|authorization|cookie|api[_-]?key|密码|令牌)\s*[=:]\s*["']?([^\s"'&,}]+)/ig;
function checkSecret(value: string, at: string) {
  const literals = value.replace(/\{\{[\p{L}\p{N}_-]+\}\}/gu, "");
  if (tokenValue.test(literals)) throw new HttpError(400, `${at} 含密码或令牌值，请移除并改用输入名引用`);
  for (const m of literals.matchAll(secretAssignment)) if (m[1]) throw new HttpError(400, `${at} 含敏感字段的值，请改用输入名引用`);
}
function walkStrings(value: unknown, visit: (s: string, path: string) => void, path = "browser_steps") {
  if (typeof value === "string") visit(value, path);
  else if (Array.isArray(value)) value.forEach((v, i) => walkStrings(v, visit, `${path}[${i}]`));
  else if (value && typeof value === "object") for (const [key, v] of Object.entries(value)) walkStrings(v, visit, `${path}.${key}`);
}
export function validateBrowserSteps(value: unknown): BrowserSteps {
  let raw: string;
  try { raw = typeof value === "string" ? value : JSON.stringify(value); }
  catch { throw new HttpError(400, "browser_steps 必须是 JSON 内容"); }
  if (!raw || raw.length > MAX_BROWSER_STEPS_CHARS) throw new HttpError(400, "browser/steps.json 最多 256K 字符");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new HttpError(400, "browser/steps.json 不是有效的 JSON"); }
  const checked = browserStepsSchema.safeParse(parsed);
  if (!checked.success) throw new HttpError(400, checked.error.issues.slice(0, 5).map(e => `${e.path.join(".")}: ${e.message}`).join("；"));
  const data = checked.data;
  for (const [label, entries] of [["输入名", data.inputs.map(i => i.name)], ["步骤 id", data.steps.map(s => s.id)], ["写接口", data.writes.map(writeKey)]] as const)
    if (new Set(entries).size !== entries.length) throw new HttpError(400, `${label}重复，请保留唯一项`);
  const names = new Set(data.inputs.map(i => i.name));
  walkStrings(data, (s, at) => {
    checkSecret(s, at);
    for (const m of s.matchAll(/\{\{([^{}]+)\}\}/g)) if (!names.has(m[1]!)) throw new HttpError(400, `${at} 引用了未声明的输入 ${m[1]}，请在 inputs 中补上`);
    if (/\{\{|\}\}/.test(s.replace(/\{\{[\p{L}\p{N}_-]+\}\}/gu, ""))) throw new HttpError(400, `${at} 的输入引用格式应为 {{输入名}}`);
  });
  for (const i of data.inputs) if (i.example !== undefined && secretLabel(i.name + " " + i.label)) throw new HttpError(400, `输入 ${i.name} 是敏感输入，请删除 example`);
  for (const s of data.steps) {
    if (["fill", "select_option", "wait_for"].includes(s.action) && !s.locator) throw new HttpError(400, `步骤 ${s.id} 的 ${s.action} 需要 locator`);
    if (["navigate", "fill", "press_key", "select_option"].includes(s.action) && s.value === undefined) throw new HttpError(400, `步骤 ${s.id} 的 ${s.action} 需要 value`);
    if (s.action === "extract" && (!s.extract || !Object.keys(s.extract).length)) throw new HttpError(400, `步骤 ${s.id} 的 extract 需要字段和选择器`);
    if (s.action === "fill" && secretLabel(JSON.stringify(s.locator)) && !reference.test(s.value ?? "")) throw new HttpError(400, `步骤 ${s.id} 是受保护输入，请将 value 改为一个 {{输入名}}`);
    if (s.action === "navigate" || s.action === "open_tab") {
      if (!s.value && s.action === "open_tab") continue;
      const u = URL.parse(s.value!.replace(/\{\{[\p{L}\p{N}_-]+\}\}/gu, "example"), "https://" + data.site);
      if (!u || !["http:", "https:"].includes(u.protocol) || u.username || u.password) throw new HttpError(400, `步骤 ${s.id} 需要无账号密码的 HTTP 地址`);
    }
  }
  return data;
}
export const writeKey = (w: BrowserWrite) => JSON.stringify([w.method, w.host, w.pathRegex]);
export function recordedLocator(step: BrowserRecordedStep) {
  const a = step.action;
  const values = { role: a?.locator?.role || a?.control?.role || a?.role, name: a?.locator?.name || a?.control?.name || a?.name || a?.label,
    text: a?.locator?.text || a?.text, css: a?.locator?.css || a?.selector };
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v)) as z.infer<typeof browserLocator>;
}
const recordedAction = (s: BrowserRecordedStep): ActuatorStep["action"] | undefined => {
  const kind = s.action?.kind;
  if (kind === "input") return s.action?.type === "select-one" ? "select_option" : "fill";
  if (kind === "enter") return "press_key";
  if (kind && actuatorStep.shape.action.options.includes(kind as ActuatorStep["action"])) return kind as ActuatorStep["action"];
  if (s.kind === "baseline" && s.action?.url) return "navigate";
};
export function draftBrowserSteps(recording: string, site: string, evidence: RecordingEvidence) {
  const inputs: BrowserSteps["inputs"] = [];
  const steps: BrowserSteps["steps"] = [];
  const omitted: number[] = [];
  const linked = new Set(evidence.submissions.map(s => s.submitStep));
  const unconverted: { sourceStep: number; reason: string }[] = [];
  for (const source of evidence.browserSteps) {
    if (linked.has(source.id)) continue;
    const action = recordedAction(source);
    if (!action || steps.length >= 200) {
      omitted.push(source.id);
      if (source.action?.kind === "submit") unconverted.push({ sourceStep: source.id, reason: "submit 未找到同一表单内相邻的提交按钮点击或回车，请核对原录制并由助手接手" });
      continue;
    }
    const locator = recordedLocator(source);
    const a = source.action;
    let value = action === "navigate" || action === "open_tab" ? a?.url : action === "press_key" ? "Enter" : a?.value == null ? undefined : String(a.value);
    if (action === "fill" && (a?.protected || secretLabel(JSON.stringify(locator)))) {
      const name = `input_${source.id}`;
      inputs.push({ name, label: locator.name || "受保护输入", required: true });
      value = `{{${name}}}`;
    }
    steps.push({ id: `step-${source.id}`, sourceStep: source.id, action, description: a?.label || a?.name || a?.title || action,
      ...(Object.keys(locator).length && action !== "navigate" ? { locator } : {}), ...(value !== undefined ? { value } : {}) });
  }
  const ids = new Set(steps.map(s => s.sourceStep));
  const writes = recordedWrites(evidence, ids);
  const variableHints = {
    inputs: evidence.browserSteps.filter(s => s.action?.kind === "input").map(s => ({ sourceStep: s.id, field: "value", protected: !!s.action?.protected })),
    responses: evidence.correlations.requests.flatMap(q => q.parameters.filter(p => p.sources.some(s => s.kind === "response")).map(p => ({ requestId: q.requestId, part: p.part, path: p.path, sources: p.sources, ambiguous: p.ambiguous }))),
  };
  return { browser_steps: { site, recording, inputs, steps, writes }, variableHints, omitted, submissions: evidence.submissions, unconverted,
    note: "草稿保留录制原值和定位。删试错、把会变的值换成 inputs 和 {{输入名}}、补 expect 后再保存；来源于响应的参数需要助手读取当前响应，不能固定使用录制值。" };
}
function recordedWrites(evidence: RecordingEvidence, steps: Set<number | undefined>): BrowserWrite[] {
  const causes = new Map(evidence.correlations.requests.map(q => [q.requestId, q.causedBy]));
  const submissions = new Map(evidence.submissions.map(s => [s.submitStep, s.sourceStep]));
  const out = new Map<string, BrowserWrite>();
  for (const e of evidence.endpoints) for (const q of e.requests) {
    const cause = causes.get(q.id) ?? q.step ?? -1;
    const sourceStep = submissions.get(cause) ?? cause;
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(q.method) || !steps.has(sourceStep)) continue;
    const u = URL.parse(q.url);
    if (!u || u.port || !["http:", "https:"].includes(u.protocol)) continue;
    const w = { method: q.method as BrowserWrite["method"], host: u.hostname, pathRegex: requestPathRegex(q.path) };
    out.set(writeKey(w), w);
  }
  return [...out.values()];
}
export function verifyBrowserRecording(data: BrowserSteps, recording: string, site: string, evidence: RecordingEvidence) {
  if (data.recording !== recording) throw new HttpError(400, "browser_steps.recording 必须与 from_recording 相同");
  if (data.site !== site) throw new HttpError(400, `site 必须是录制起始主机 ${site}`);
  const byId = new Map(evidence.browserSteps.map(s => [s.id, s]));
  const examples = Object.fromEntries(data.inputs.map(i => [i.name, i.example]));
  const literal = (s: string) => s.replace(/\{\{([\p{L}\p{N}_-]+)\}\}/gu, (_, name: string) => examples[name] ?? `{{${name}}}`);
  for (const s of data.steps) {
    const source = s.sourceStep === undefined ? undefined : byId.get(s.sourceStep);
    if (!source) throw new HttpError(400, `步骤 ${s.id} 需要 sourceStep，填本次录制里存在的步骤编号`);
    if (![recordedAction(source), "wait_for", "extract"].includes(s.action)) throw new HttpError(400, `步骤 ${s.id} 的动作与录制第 ${source.id} 步不符`);
    const locator = recordedLocator(source);
    for (const [key, value] of Object.entries(s.locator ?? {})) if (literal(value) !== locator[key as keyof typeof locator]) throw new HttpError(400, `步骤 ${s.id} 的 locator.${key} 在录制第 ${source.id} 步找不到，请沿用草稿定位`);
    for (const css of Object.values(s.extract ?? {})) if (literal(css) !== locator.css) throw new HttpError(400, `步骤 ${s.id} 的提取定位在录制第 ${source.id} 步找不到`);
    if (["navigate", "open_tab"].includes(s.action) && s.value && literal(s.value) !== source.action?.url) throw new HttpError(400, `步骤 ${s.id} 的地址与录制第 ${source.id} 步不符；模板输入请带录制值 example`);
    if (s.action === "fill" && source.action?.protected) {
      const name = reference.exec(s.value ?? "")?.[1];
      if (!name) throw new HttpError(400, `步骤 ${s.id} 来自受保护输入框，value 只能是 {{输入名}}`);
      if (data.inputs.find(i => i.name === name)?.example !== undefined) throw new HttpError(400, `步骤 ${s.id} 的受保护输入 ${name} 不能保存 example`);
    }
  }
  const available = new Set(recordedWrites(evidence, new Set(data.steps.map(s => s.sourceStep))).map(writeKey));
  for (const w of data.writes) if (!available.has(writeKey(w))) throw new HttpError(400, `写接口 ${w.method} ${w.host} ${w.pathRegex} 未在保留步骤关联的录制请求中出现；请沿用草稿模式，或删除此项`);
}
