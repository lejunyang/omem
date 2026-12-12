import { progressSignals } from "./pair/pair-signals.ts";
import type { App, AppEvent } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { HttpError, json, truncate } from "../../core/util.ts";
import { progressText, runProgress } from "./progress.ts";
import { runForest, visibleRuns, type Forest, type Reader } from "./progress-runs.ts";
import { flushRunText, type Run } from "../../kernel/agent/run/runs.ts";
import { OWNER } from "../../core/users.ts";
import type { ThreadMessage } from "../../kernel/agent/session/threads.ts";

export function messagesById(app: App, conversationId: string, ids: unknown) {
  return all<Omit<ThreadMessage, "meta"> & { meta: string }>(app.db, `select id, role, text, created_at createdAt, meta
    from messages where conversation_id=? and id in (select value from json_each(?)) order by rowid`, conversationId, JSON.stringify(ids ?? []))
    .map(m => ({ ...m, meta: json<Record<string, unknown>>(m.meta, {}) }));
}

export function seesProgress(app: App, id: string, reader: Reader) {
  const visible = visibleRuns(app, reader);
  return !!one(app.db, `select 1 from runs r where r.id=? and ${visible.sql}`, id, ...visible.params);
}

// Keep the latest ten distinct calls; look farther back to pair starts and finishes without loading output.
const RECENT_CALLS = 10;
const TOOL_EVENTS = 100;
const TOOL_STATES: Record<string, string> = { pending: "等待", in_progress: "进行中", completed: "完成", failed: "失败" };

type ToolStep = { seq: number; at: string; title: string; status?: string; end?: string };
function recentTools(app: App, runId: string, reader: Reader) {
  const rows = all<{ seq: number; at: string; type: string; id?: string; title?: string; name?: string; status?: string; phase?: string; ok?: number }>(app.db,
    `select seq, at, type, json_extract(data,'$.id') id, json_extract(data,'$.title') title, json_extract(data,'$.name') name,
      json_extract(data,'$.status') status, json_extract(data,'$.phase') phase, json_extract(data,'$.ok') ok
      from run_events where run_id=? and type in ('tool','tool-call') order by seq desc limit ?`, runId, TOOL_EVENTS).reverse();
  const steps = new Map<string, ToolStep>();
  const calls: ToolStep[] = [];
  const open = new Map<string, ToolStep[]>();
  for (const e of rows) {
    if (e.type === "tool" && e.id) {
      const prev = steps.get(e.id);
      // The run detail similarly hides backend titles (often full shell commands) from members.
      const title = (reader.user === OWNER || e.id.startsWith("omem-")) && e.title || prev?.title || "工具";
      steps.set(e.id, { seq: e.seq, at: prev?.at ?? e.at, title, status: e.status ?? prev?.status, end: e.at });
    } else if (e.type === "tool-call" && e.name) {
      const stack = open.get(e.name) ?? [];
      if (e.phase === "start") {
        const call = { seq: e.seq, at: e.at, title: e.name, status: "in_progress" };
        calls.push(call);
        stack.push(call);
        open.set(e.name, stack);
      } else if (e.phase === "end") {
        const call = stack.shift();
        const status = e.ok ? "completed" : "failed";
        if (call) Object.assign(call, { status, seq: e.seq, end: e.at });
        else calls.push({ seq: e.seq, at: e.at, title: e.name, status, end: e.at });
      }
    }
  }
  const backend = [...steps.values()];
  // MCP and the backend can report the same call. Pair once by name and overlapping event times.
  const paired = new Set<ToolStep>();
  const sameTool = (a: string, b: string) => a === b || a.endsWith(`__${b}`) || a.endsWith(`/${b}`) || (a.endsWith("omem_call") && b.startsWith("omem_call → "));
  const hostOnly = calls.filter(call => {
    const step = backend.find(b => !paired.has(b) && sameTool(b.title, call.title) && b.at <= (call.end ?? call.at) && call.at <= (b.end ?? b.at));
    if (!step) return true;
    paired.add(step);
    if (step.title !== call.title && call.title.startsWith("omem_call → ")) step.title = call.title;
    return false;
  });
  const latest = [...backend, ...hostOnly].sort((a, b) => b.seq - a.seq);
  const line = (s: ToolStep) => `${truncate(s.title.replace(/\s+/g, " "), 150)}：${TOOL_STATES[s.status ?? ""] ?? "状态未知"}`;
  const active = latest.find(s => s.status === "in_progress" || s.status === "pending");
  const recent = latest.filter(s => s !== active).slice(0, RECENT_CALLS - Number(!!active));
  return [active && `当前工具：${line(active)}`, recent.length && `最近的工具（新到旧）：\n${recent.map(s => `- ${line(s)}`).join("\n")}`].filter(Boolean).join("\n");
}

export function interimProgress(app: App, runId: string, conversationId: string) {
  // Keep this small for a fresh prompt; the full message history is still available.
  const interim = all<{ at: string; text: string }>(app.db, `select created_at at, substr(text,1,401) text from messages
    where conversation_id=? and role='assistant' and json_extract(meta,'$.interim')=1 and json_extract(meta,'$.runId')=? order by rowid desc limit 5`, conversationId, runId);
  return interim.length ? `最近说过的进展（新到旧）：\n${truncate(interim.map(m => `- ${m.at} ${truncate(m.text, 300)}`).join("\n"), 680)}` : "";
}

/** Plan and visible progress only: no thoughts, raw arguments or tool output. */
export function liveProgress(app: App, r: Run, reader: Reader, conversationId?: string) {
  if (!seesProgress(app, r.id, reader)) return "";
  const plan = one<{ data: string }>(app.db, "select data from run_events where run_id=? and type='plan' order by seq desc limit 1", r.id);
  const entries = json<{ entries?: { content: string; status: string }[] }>(plan?.data, {}).entries ?? [];
  flushRunText(app, r.id);
  const tail = all<{ text: string }>(app.db, "select substr(json_extract(data,'$.text'),-500) text from run_events where run_id=? and type='text' order by seq desc limit 64", r.id)
    .reverse().map(e => e.text).join("").trim().slice(-500);
  const labels: Record<string, string> = { pending: "待开始", in_progress: "进行中", completed: "已完成" };
  return [
    conversationId && interimProgress(app, r.id, conversationId),
    entries.length && `最近的计划：\n${truncate(entries.slice(0, 10).map(e => `- [${labels[e.status] ?? e.status}] ${truncate(e.content, 110)}`).join("\n"), 650)}`,
    truncate(recentTools(app, r.id, reader), 1200),
    tail && `边做边写的话（末尾，未定稿）：${tail}`,
  ].filter(Boolean).join("\n\n");
}

/** Include ordinary child runs as well as the structured boards, code work and reviews. */
export function workTreeText(app: App, id: string, reader: Reader, graph?: Forest) {
  try {
    const forest = graph ?? runForest(app, [id], reader);
    if (!forest.nodes.has(id)) return "";
    const depths = new Map([[id, 0]]);
    for (const [parent, depth] of depths) for (const child of forest.children.get(parent) ?? []) {
      if (!depths.has(child)) depths.set(child, depth + 1);
    }
    const nodes = [...forest.nodes.values()].filter(n => n.id !== id).reverse();
    const views = runProgress(app, id, reader, false, forest);
    return [views.length && progressText(views), ...nodes.slice(0, 24).map(n => {
      const parent = n.parent ?? n.first;
      return `- ${n.id} [${n.status}] ${truncate(n.title, 120)}${parent && forest.nodes.has(parent) ? ` ← ${parent}` : ""}${depths.has(n.id) ? ` · 第 ${depths.get(n.id)} 层` : ""}`;
    }), nodes.length > 24 && `另有 ${nodes.length - 24} 个子运行，可用 work_status 或 read_run 细看。`].filter(Boolean).join("\n");
  } catch (e) {
    if (e instanceof HttpError && e.status === 413) return `运行 ${id} 的关联工作过多，请按子运行细看。`;
    throw e;
  }
}

/** Paired turns subscribe while running. No event history or tool arguments are read. */
const signalRuns = new WeakMap<App, Map<string, ReturnType<typeof progressSignals>>>();
export function noteLiveToolInput(app: App, runId: string, name: string, args: unknown) {
  signalRuns.get(app)?.get(runId)?.input(name, args);
}
export function trackLiveProgress(app: App, runId: string, options: { signals?: boolean; now?: () => number } = {}) {
  const metrics = options.signals ? progressSignals(options.now ?? Date.now) : undefined;
  if (metrics) {
    let map = signalRuns.get(app); if (!map) signalRuns.set(app, map = new Map());
    map.set(runId, metrics);
  }
  let plan: { content: string; status: string }[] = [];
  const tools = new Map<string, { title: string; status: string }>();
  const watch = (e: AppEvent) => {
    if (e.type !== "run-event" || e.runId !== runId) return;
    const d = e.event.data as { entries?: typeof plan; id?: string; title?: string; name?: string; status?: string; phase?: string; ok?: boolean; input?: unknown };
    metrics?.event(e.event.type, d);
    if (e.event.type === "plan") plan = (d.entries ?? []).slice(0, 10).map(p => ({ content: truncate(p.content, 110), status: p.status }));
    if (e.event.type !== "tool" && e.event.type !== "tool-call") return;
    const key = d.id ?? d.name;
    if (!key) return;
    const prev = tools.get(key);
    tools.delete(key);
    tools.set(key, { title: truncate(d.title ?? d.name ?? prev?.title ?? "工具", 150),
      status: d.status ?? (d.phase === "end" ? d.ok ? "completed" : "failed" : "in_progress") });
    if (tools.size > RECENT_CALLS) tools.delete(tools.keys().next().value!);
  };
  app.events.on("event", watch);
  return { read: () => ({ plan, tools: [...tools.values()].reverse(), ...(metrics ? metrics.read() : {}) }),
    opened: (refs: string[]) => metrics?.open(refs),
    close: () => { app.events.off("event", watch); if (metrics) signalRuns.get(app)?.delete(runId); } };
}
