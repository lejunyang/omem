import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { HttpError, now, truncate } from "../../../core/util.ts";
import type { ParameterSource } from "./correlate.ts";
import { readRecordingEvidence, type RecordingEndpoint, type RecordingEvidence, type RecordingRequest } from "./recording-evidence.ts";
import { endpoints, isWrite, noiseNote } from "./requests.ts";
import { draftBrowserSteps, validateBrowserSteps, verifyBrowserRecording } from "../browser/browser-steps.ts";

/**
 * Recordings made in remote sessions (docs/v2/adapters/remote.md): what someone did in a browser page or a
 * window, kept under the data directory as aad wrote it, plus the steps that replay it. An agent
 * reads them through read_recording and turns one into a skill (save_skill from_recording).
 */

export type Recording = {
  id: string;
  kind: "browser" | "desktop";
  goal: string;
  target: string;
  status: "recording" | "done" | "failed";
  dir: string;
  summary: Record<string, unknown>;
  replay: Record<string, unknown> | null;
  conversationId: string | null;
  skill: string | null;
  userId: string;
  createdAt: string;
  finishedAt: string | null;
};

type Row = { id: string; kind: string; goal: string; target: string; status: string; dir: string; summary: string; replay: string | null; conversation_id: string | null; skill: string | null; user_id: string; created_at: string; finished_at: string | null };

const toRecording = (r: Row): Recording => ({
  id: r.id,
  kind: r.kind as Recording["kind"],
  goal: r.goal,
  target: r.target,
  status: r.status as Recording["status"],
  dir: r.dir,
  summary: JSON.parse(r.summary || "{}"),
  replay: r.replay ? JSON.parse(r.replay) : null,
  conversationId: r.conversation_id,
  skill: r.skill,
  userId: r.user_id,
  createdAt: r.created_at,
  finishedAt: r.finished_at,
});

export const recordingDir = (app: App, id: string) => join(app.home, "remote", "recordings", id);

export async function createRecording(app: App, r: { id: string; kind: Recording["kind"]; goal: string; target: string; dir: string; conversationId: string | null; userId: string }) {
  await run(app.db, "insert into remote_recordings(id, kind, goal, target, status, dir, conversation_id, user_id, created_at) values (?, ?, ?, ?, 'recording', ?, ?, ?, ?)", r.id, r.kind, r.goal, r.target, r.dir, r.conversationId, r.userId, now());
  return getRecording(app, r.id);
}

export async function updateRecording(app: App, id: string, p: { status?: Recording["status"]; summary?: Record<string, unknown>; replay?: Record<string, unknown>; finishedAt?: string; conversationId?: string; skill?: string }) {
  const sets: string[] = [];
  const args: (string | null)[] = [];
  const set = (col: string, v: string | null) => (sets.push(`${col} = ?`), args.push(v));
  if (p.status) set("status", p.status);
  if (p.summary) set("summary", JSON.stringify(p.summary));
  if (p.replay) set("replay", JSON.stringify(p.replay));
  if (p.finishedAt) set("finished_at", p.finishedAt);
  if (p.conversationId) set("conversation_id", p.conversationId);
  if (p.skill) set("skill", p.skill);
  if (sets.length) await run(app.db, `update remote_recordings set ${sets.join(", ")} where id = ?`, ...args, id);
  return getRecording(app, id);
}

export async function getRecording(app: App, id: string, userId?: string) {
  const r = await one<Row>(app.db, "select * from remote_recordings where id = ?", id);
  if (!r || (userId && r.user_id !== userId)) throw new HttpError(404, `没有录制 ${id}`);
  return toRecording(r);
}

/** Sessions live in memory: a recording still marked as running when omem starts was cut off by its exit. */
export async function markInterrupted(app: App) {
  await run(app.db, "update remote_recordings set status = 'failed', summary = ?, finished_at = ? where status = 'recording'", JSON.stringify({ error: "omem 退出时录制还没停，录制中断" }), now());
}

export async function listRecordings(app: App, userId: string, limit = 30) {
  return (await all<Row>(app.db, "select * from remote_recordings where user_id = ? order by created_at desc limit ?", userId, limit)).map(toRecording);
}

// ------------------------------------------------------------------------------- reading the files

const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l.trim()) : []);
const jsonLines = (file: string) =>
  lines(file).flatMap((l) => {
    try {
      // 和后台读取对应关系时一样，只认对象。文件末尾可能还没写完。
      const row = JSON.parse(l);
      return row && typeof row === "object" && !Array.isArray(row) ? [row] : [];
    } catch {
      return [];
    }
  });
const readJson = (file: string) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
const files = (dir: string, ext: RegExp): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(join(dir, d.name), ext).map((f) => `${d.name}/${f}`) : ext.test(d.name) ? [d.name] : []))
    : [];

export function recordingEndpoints(dir: string) {
  return endpoints(jsonLines(join(dir, "evidence", "network.jsonl")));
}

export function recordingStepLabel(dir: string, step: number | null): string {
  if (!step) return "";
  const action = jsonLines(join(dir, "steps.jsonl")).find(s => Number(s.id) === step)?.action;
  return truncate(String(action?.label || action?.name || ""), 80);
}

/** Counts for the page and the organizing message, from what the recording directory holds. */
export function recordingSummary(dir: string): Record<string, unknown> {
  const replay = readJson(join(dir, "record.json")) ?? {};
  const steps: { app?: { url?: string } }[] = replay.steps ?? [];
  return {
    actions: jsonLines(join(dir, "steps.jsonl")).filter((s) => s.kind === "action").length || steps.length,
    replayable: steps.length,
    skipped: (replay.skipped ?? []).length,
    requests: lines(join(dir, "evidence", "network.jsonl")).length,
    screenshots: files(dir, /\.(png|jpe?g|webp)$/i).length,
    workflow: existsSync(join(dir, "workflow.yaml")),
    firstPage: steps.find((s) => s.app?.url)?.app?.url ?? null,
  };
}

/** Recorded where: aad in a remote session, or the owner's own Chrome through the omem extension (import.ts). */
export const fromExtension = (r: Recording) => r.summary.source === "chrome-extension";
export const kindLabel = (r: Recording) => (fromExtension(r) ? "Chrome 扩展" : r.kind === "browser" ? "浏览器" : "桌面窗口");

/**
 * One step as a line: what was done, to which element, and what it changed. Steps recorded by the
 * extension also carry the heading the element sits under, its CSS path and a screenshot (`dir` turns
 * the screenshot into a path an agent can open).
 */
function stepLine(s: any, dir?: string): string {
  const a = s.action ?? {};
  const name = a.label ?? a.name ?? "";
  const what = a.kind === "input" ? `填写「${name}」${a.protected ? "（受保护，内容未记录）" : `：${truncate(String(a.value ?? ""), 120)}`}` : a.kind === "click" ? `点击「${name}」` : a.kind === "enter" ? `在「${name}」按 Enter` : a.kind === "submit" ? `提交表单「${a.label ?? ""}」` : a.kind === "navigate" ? `打开页面${a.title ? `「${truncate(String(a.title), 80)}」` : ""}` : s.kind === "mark" ? `备注${name ? `（指着「${name}」）` : ""}：${a.note ?? ""}` : s.kind;
  const role = a.control?.role || a.role;
  const where = a.heading ? `在「${truncate(String(a.heading), 60)}」下` : "";
  const context = role || where ? `（${[role, where].filter(Boolean).join("，")}）` : "";
  const changes = (s.changes ?? []).slice(0, 4).map((c: any) => truncate(typeof c === "string" ? c : JSON.stringify(c), 160));
  const net = (s.network ?? []).slice(0, 4).map((n: any) => `${n.method ?? ""} ${truncate(String(n.url ?? ""), 120)} → ${n.status ?? "?"}${n.ref ? ` [${n.ref}]` : ""}`);
  const shot = dir && s.screenshots?.[0]?.path ? join(dir, String(s.screenshots[0].path)) : "";
  return [
    `#${s.id} ${what}${context}${a.url ? ` @ ${truncate(String(a.url), 100)}` : ""}`,
    ...(a.locator?.css ? [`   元素：${truncate(String(a.locator.css), 160)}`] : []),
    ...changes.map((c: string) => `   变化：${c}`),
    ...net.map((n: string) => `   请求：${n}`),
    ...(shot ? [`   截图：${shot}`] : []),
  ].join("\n");
}

/** A desktop step (control-steps) as a line. */
function replayLine(s: any, i: number): string {
  const action = s.action ? JSON.stringify(s.action) : s.check ? `检查${s.check.present ? "出现" : "消失"}` : "";
  return `#${i + 1} ${action} → ${s.locator?.role ?? ""}「${s.locator?.name ?? ""}」${s.input ? `（运行时输入 ${s.input.name}）` : ""}${s.app?.title ? ` @ ${s.app.title}` : s.app?.process ? ` @ ${s.app.process}` : ""}`;
}

/** What read_recording shows: the summary, steps, requests, or the walkthrough aad wrote. */
export async function readRecording(app: App, id: string, userId: string, o: { part?: "summary" | "steps" | "requests" | "replay"; from?: number; limit?: number; filter?: string; bodies?: boolean; noise?: boolean }) {
  const r = await getRecording(app, id, userId);
  const part = o.part ?? "summary";
  const segment = r.summary.segment as { index: number; first: number; last: number } | undefined;
  const range = segment ? `第 ${segment.index} 段，原录制第 ${segment.first}–${segment.last} 步。步骤和请求在本段内重新编号，需另行核对起始页面、前段输入和响应。` : "";
  const limit = Math.min(Math.max(o.limit ?? 30, 1), 100);
  const from = Math.max(o.from ?? 1, 1);
  const evidence = r.kind === "browser" && part !== "replay" ? await readRecordingEvidence(r.dir, r.status !== "recording") : null;
  if (part === "summary") {
    const s = r.summary;
    const walkthrough = existsSync(join(r.dir, "walkthrough.md")) ? readFileSync(join(r.dir, "walkthrough.md"), "utf8") : "";
    const replay = readJson(join(r.dir, "record.json"));
    // The extension's recordings have neither aad's walkthrough nor replay steps: the steps themselves.
    const recorded = walkthrough || replay?.steps?.length ? [] : jsonLines(join(r.dir, "steps.jsonl")).filter((x) => x.id >= 1);
    const ext = fromExtension(r);
    return [
      `录制 ${r.id}（${kindLabel(r)}，${r.status}）`,
      range,
      `要做的事：${r.goal || "（没写）"}`,
      `对象：${r.target || "（未知）"}`,
      ext
        ? `动作 ${s.actions ?? 0} 个，本人加的标记 ${s.marks ?? 0} 处，请求 ${s.requests ?? 0} 个（带响应体的 ${s.responseBodies ?? 0} 个），截图 ${s.screenshots ?? 0} 张`
        : `动作 ${s.actions ?? 0} 个，可回放 ${s.replayable ?? 0} 步，跳过 ${s.skipped ?? 0} 个，请求 ${s.requests ?? 0} 个，截图 ${s.screenshots ?? 0} 张${s.workflow ? "；有 workflow.yaml" : ""}`,
      ext ? "本人在自己的 Chrome 里用 omem 扩展录的：标记是本人说明那里看的是什么；part=replay 可以读固定步骤草稿。" + (s.requests && !s.responseBodies ? "这次录制的请求里没有响应体。" : "") : "",
      r.skill ? `已整理成技能：${r.skill}` : "",
      walkthrough
        ? `\n## aad 写的操作说明\n\n${truncate(walkthrough, 12_000)}`
        : replay?.steps?.length
          ? `\n## 步骤\n\n${replay.steps.slice(0, 60).map(replayLine).join("\n")}`
          : recorded.length
            ? `\n## 步骤\n\n${recorded.slice(0, 60).map((x) => stepLine(x, r.dir)).join("\n")}${recorded.length > 60 ? `\n……共 ${recorded.length} 步，part=steps from=${recorded[60].id} 接着看` : ""}`
            : "",
      evidence ? apiOverview(evidence) : "",
      replay?.skipped?.length ? `\n## 没能成为步骤的操作\n\n${replay.skipped.slice(0, 20).map((x: any) => `- ${x.reason ?? ""}${x.summary ? `：${typeof x.summary === "string" ? x.summary : JSON.stringify(x.summary)}` : ""}`).join("\n")}` : "",
      "\n录制时可能有试错和多余的操作：按要做的事挑出真正完成它的那几步和接口。part=steps 看每一步（带引起的变化和请求），part=requests 看接口和字段来源（bodies=true 带请求体和响应体），part=replay 看可回放的步骤。",
    ].filter(Boolean).join("\n");
  }
  if (part === "replay") {
    if (fromExtension(r)) {
      const evidence = await readRecordingEvidence(r.dir, r.status !== "recording");
      const draft = draftBrowserSteps(r.id, URL.parse(r.target)?.hostname ?? "", evidence);
      const steps = draft.browser_steps.steps;
      return JSON.stringify({ ...draft, browser_steps: { ...draft.browser_steps, steps: steps.slice(from - 1, from - 1 + limit) },
        ...(segment ? { segment, note: range + draft.note } : {}),
        totalSteps: steps.length, ...(steps.length > from - 1 + limit ? { nextFrom: from + limit } : {}) }, null, 2);
    }
    const replay = readJson(join(r.dir, "record.json"));
    const steps: any[] = replay?.steps ?? [];
    if (!steps.length) return "这次录制没有可回放的步骤。";
    return steps.slice(from - 1, from - 1 + limit).map((s, i) => replayLine(s, from - 1 + i)).join("\n") + (steps.length > from - 1 + limit ? `\n……共 ${steps.length} 步，from=${from + limit} 接着看` : "");
  }
  if (part === "steps") {
    const steps = jsonLines(join(r.dir, "steps.jsonl"));
    if (!steps.length) return readRecording(app, id, userId, { part: "replay", from, limit });
    const remaining = steps.filter((s) => s.id >= from);
    if (!remaining.length) return "没有更多录制步骤。";
    const noisy = new Set((evidence?.endpoints ?? []).filter((e) => e.noise).flatMap((e) => e.requests.map((q) => `${q.method} ${q.url}`)));
    const page = remaining.slice(0, limit);
    const next = remaining[limit];
    const text = page.map((s) => {
      const network = (s.network ?? []).filter((n: any) => !noisy.has(`${String(n.method ?? "").toUpperCase()} ${n.url ?? ""}`));
      return stepLine({ ...s, network }, r.dir);
    }).join("\n");
    return next ? `${text}\n……from=${next.id} 接着看` : text;
  }
  if (!evidence?.endpoints.length) return "这次录制没有记下请求。";
  const list = evidence.endpoints;
  const want = (o.filter ?? "").toLowerCase();
  const selection = want ? selectRequests(list, [want]) : null;
  const matches = (e: RecordingEndpoint) => !selection || selection.has(e);
  const shown = ordered(list.filter((e) => (o.noise || !e.noise) && matches(e)));
  const skipped = o.noise ? "" : noiseNote(list.filter((e) => e.noise && matches(e)));
  if (!shown.length) return want ? `没有地址、方法或编号包含“${o.filter}”的接口${skipped ? `（略去的${skipped}里有，noise=true 看）` : ""}。` : `这次录制只有${skipped}，没有别的接口。`;
  const page = shown.slice(from - 1, from - 1 + limit);
  const context = evidenceContext(evidence);
  return [
    `共 ${shown.length} 个接口（同一个接口的多次调用合成一行）${skipped ? `，另略去${skipped}（noise=true 也列出）` : ""}；先列写操作。`,
    coverageText(evidence),
    ...page.map((e, i) => endpointText(e, from + i, !!o.bodies, context, selection?.get(e) ?? [])),
    shown.length > from - 1 + limit ? `……from=${from + limit} 接着看` : "",
  ].filter(Boolean).join("\n");
}

/** Source checks use the bounded worker evidence, never scan a recording on the main thread. */
export async function verifySkillBrowserSteps(app: App, id: string, userId: string, value: unknown) {
  const r = await getRecording(app, id, userId);
  if (r.kind !== "browser" || r.status === "recording") throw new HttpError(400, "请用已停止的浏览器录制整理步骤");
  const data = validateBrowserSteps(value);
  const evidence = await readRecordingEvidence(r.dir, true);
  verifyBrowserRecording(data, r.id, URL.parse(r.target)?.hostname ?? "", evidence);
  return data;
}

/** What a filter or a pick is matched against: "POST /api/x", the host-qualified endpoint, any address or request id. */
function matchesEndpoint(e: RecordingEndpoint, want: string) {
  return e.key.toLowerCase().includes(want) || `${e.method} ${e.path}`.toLowerCase().includes(want)
    || e.requests.some(q => [`${q.method} ${q.path}`, q.url, q.id].some(value => value.toLowerCase().includes(want)));
}

/** A complete request id selects that call. Other terms still match endpoint fragments. */
function selectRequests(list: RecordingEndpoint[], terms: string[]) {
  const ids = new Set(list.flatMap(e => e.requests.map(q => q.id.toLowerCase())));
  const exact = new Set(terms.filter(term => ids.has(term)));
  const fragments = terms.filter(term => !exact.has(term));
  const selected = new Map<RecordingEndpoint, RecordingRequest[]>();
  for (const e of list) {
    const picked = e.requests.filter(q => exact.has(q.id.toLowerCase()));
    if (picked.length || fragments.some(term => matchesEndpoint(e, term))) selected.set(e, picked);
  }
  return selected;
}

/** Writes first (they are what a task does), then reads; each in the order it was first called. */
const ordered = (list: RecordingEndpoint[]) => [...list.filter(isWrite), ...list.filter((e) => !isWrite(e))];

function evidenceContext(evidence: RecordingEvidence) {
  const requests = new Map(evidence.correlations.requests.map(q => [q.requestId, q]));
  const titles = new Map(evidence.titles);
  const fields = new Map<string, string[]>();
  const stepTitle = (id: number) => `第 ${id} 步${titles.get(id) ? `「${titles.get(id)}」` : ""}`;
  const element = { text: "元素文字", label: "元素标签", name: "元素名称", note: "备注" };
  for (const mark of evidence.correlations.pageContent) {
    for (const source of mark.sources) {
      const lines = fields.get(source.requestId) ?? [];
      lines.push(`${stepTitle(mark.stepId)}的${element[mark.element]} ← [${source.requestId}] \`${source.path}\`${mark.ambiguous ? "（不唯一）" : ""}`);
      fields.set(source.requestId, lines);
    }
  }
  return { requests, fields, stepTitle };
}

type EvidenceContext = ReturnType<typeof evidenceContext>;

function limitedList(list: string[], total: number) {
  return list.join("；") + (total > list.length ? `；另有 ${total - list.length} 条` : "");
}

function correlationLines(e: RecordingEndpoint, ctx: EvidenceContext, related: RecordingRequest[], limit: number) {
  if (e.noise) return [];
  const sourceText = (source: ParameterSource) => {
    if (source.kind === "response") return `[${source.requestId}] 响应 \`${source.path}\``;
    if (source.kind === "input") return `${ctx.stepTitle(source.stepId)}的输入`;
    return `${ctx.stepTitle(source.stepId)}的页面地址参数 \`${source.parameter}\``;
  };
  const caused = new Map<number, string>();
  const parameters: string[] = [];
  const fields: string[] = [];
  let parameterCount = 0, fieldCount = 0;
  for (const { id } of related) {
    const result = ctx.requests.get(id);
    if (result?.causedBy != null && !caused.has(result.causedBy)) caused.set(result.causedBy, id);
    const params = result?.parameters ?? [];
    parameterCount += params.length;
    for (const param of params.slice(0, limit - parameters.length)) {
      const label = param.part === "path" ? `路径第 ${param.path} 段` : `${param.part === "body" ? "请求体" : "查询"} \`${param.path}\``;
      parameters.push(`[${id}] ${label} ← ${param.sources.map(sourceText).join("、")}${param.ambiguous ? "（不唯一）" : ""}`);
    }
    const responseFields = ctx.fields.get(id) ?? [];
    fieldCount += responseFields.length;
    fields.push(...responseFields.slice(0, limit - fields.length));
  }
  const coverage = related.some(({ id }) => ctx.requests.get(id)?.parameters.length)
    && related.every(({ id }) => ctx.requests.get(id)?.allParametersMatched);
  return [
    caused.size ? `   触发步骤：${limitedList([...caused].slice(0, limit).map(([step, id]) => `${ctx.stepTitle(step)} [${id}]`), caused.size)}` : "",
    parameters.length ? `   参数来源${coverage ? "（均有单一候选）" : ""}：${limitedList(parameters, parameterCount)}` : "",
    fields.length ? `   页面上用到的字段：${limitedList(fields, fieldCount)}` : "",
  ].filter(Boolean);
}

function endpointText(e: RecordingEndpoint, n: number, bodies: boolean, ctx: EvidenceContext, picked: RecordingRequest[]): string {
  const calls = picked.length ? picked : e.requests;
  const examples = picked.length ? picked : [e.requests[e.exampleIndex]];
  const statuses = picked.length ? [...new Set(picked.map(q => q.status))] : e.statuses;
  const steps = picked.length ? [...new Set(picked.map(q => q.step).filter(step => step != null))] : e.steps;
  const stepIds = steps.slice(0, 6).join("、") + (steps.length > 6 ? " 等" : "");
  const temporal = !e.noise && calls.some(q => q.step != null && ctx.requests.get(q.id)?.causedBy !== q.step);
  const when = steps.length ? (temporal ? `（发生在第 ${stepIds} 步后）` : `（第 ${stepIds} 步）`) : "（不在哪一步里）";
  // A single endpoint can be called by several buttons. Keep a selectable request
  // number for each displayed step, even when the body example came from another.
  const refs = steps.length > 1 ? steps.slice(0, 6).map(step => {
    const request = calls.find(r => r.step === step);
    return `第 ${step} 步 [${request!.id}]`;
  }).join("、") : "";
  const head = `${n}. ${e.method} ${e.host}${e.path} → ${statuses.slice(0, 3).join("/")}${calls.length > 1 ? ` ×${calls.length}` : ""}${when}${e.noise ? ` [${e.noise}]` : ""} [${examples[0].id}]${refs ? `
   分步请求：${refs}` : ""}`;
  return [head, ...correlationLines(e, ctx, calls, picked.length ? 128 : 8),
    ...(bodies ? examples.flatMap(ex => {
      const query = ex.url.indexOf("?");
      return [
        examples.length > 1 ? `   调用 [${ex.id}] → ${ex.status}` : "",
        query >= 0 ? `   参数：${truncate(ex.url.slice(query), 300)}` : "",
        ex.sent ? `   请求体：${ex.sent}` : "",
        ex.got ? `   响应体：${ex.got}` : "",
      ];
    }) : []),
  ].filter(Boolean).join("\n");
}

function coverageText(evidence: RecordingEvidence) {
  const c = evidence.correlations.coverage;
  const partial = c.limitedResponses[0];
  const notes = [
    partial ? `${c.limitedResponses.length} 个响应只看了部分字段（如 [${partial.requestId}] 只看了前 ${partial.fields} 个字段）` : "",
    c.responsesSkipped ? `${c.responsesSkipped} 个响应超出扫描上限` : "",
    c.limitedRequests ? `${c.limitedRequests} 个请求只扫描了部分参数（共扫描 ${c.parametersScanned} 个位置）` : "",
    c.requestsSkipped || c.stepsSkipped || evidence.filesLimited.length ? "只读取了录制文件的前部" : "",
  ].filter(Boolean);
  return notes.length ? `对应关系扫描了 ${c.responsesScanned} 个响应的 ${c.responseFields} 个字段，${notes.join("；")}。` : "";
}

/**
 * The file a skill made from this recording carries: the endpoints the task went through, with an
 * example of each, so whoever does it again can call them. `keep` (endpoint, address or request id
 * fragments) is what the agent picked; without it, everything but the noise. The replay steps and
 * aad's full walkthrough stay with the recording: they hold every detour the person took.
 */
export async function skillFilesOf(app: App, id: string, userId: string, keep?: string[]): Promise<Record<string, string>> {
  const r = await getRecording(app, id, userId);
  if (r.kind !== "browser") return {};
  const evidence = await readRecordingEvidence(r.dir, r.status !== "recording");
  const list = evidence.endpoints;
  const wanted = keep?.map((k) => k.trim().toLowerCase()).filter(Boolean);
  const selection = wanted?.length ? selectRequests(list, wanted) : null;
  const chosen = selection ? [...selection.keys()] : list.filter((e) => !e.noise).slice(0, 60);
  if (!chosen.length) return {};
  const skipped = noiseNote(list.filter((e) => e.noise));
  const context = evidenceContext(evidence);
  return {
    "recording/requests.md": [
      "# 录制时调用的接口",
      "",
      `录制 ${r.id}（${r.createdAt.slice(0, 10)}）。${wanted?.length ? "整理技能时挑出的接口。" : `${skipped ? `去掉了${skipped}，` : ""}同一个接口合成一条。`}cookie、令牌、密码等敏感值录制时已替换成占位；请求体和响应体只保留开头。`,
      "",
      coverageText(evidence),
      ...ordered(chosen).map((e, i) => endpointText(e, i + 1, true, context, selection?.get(e) ?? [])),
      "",
    ].join("\n"),
  };
}

/** The endpoints a recording called, for the summary: what the task most likely went through. */
function apiOverview(evidence: RecordingEvidence): string {
  const list = evidence.endpoints;
  const kept = ordered(list.filter((e) => !e.noise));
  const skipped = noiseNote(list.filter((e) => e.noise));
  const requests = new Map(evidence.correlations.requests.map(q => [q.requestId, q]));
  const matched = kept.filter(e => e.requests.some(q => requests.get(q.id)?.parameters.length)
    && e.requests.every(q => requests.get(q.id)?.allParametersMatched)).length;
  return [
    list.length ? `\n## 调用的接口（${kept.length} 个${skipped ? `；略去${skipped}` : ""}）\n` : "",
    `录制对应关系：${matched} 个接口的参数都有单一候选，${evidence.correlations.pageContent.length} 处页面内容找到了响应字段。`,
    coverageText(evidence),
    ...kept.slice(0, 25).map((e) => `- ${e.method} ${e.host}${e.path}${e.requests.length > 1 ? ` ×${e.requests.length}` : ""}${e.steps.length ? `（第 ${e.steps.slice(0, 4).join("、")} 步）` : ""}`),
    kept.length > 25 ? `- ……共 ${kept.length} 个，part=requests 翻页` : "",
  ].filter(Boolean).join("\n");
}
