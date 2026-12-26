import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { HttpError, json, truncate } from "../../../core/util.ts";
import { plainCommand, readTape, toolKey, type TapeEntry } from "../../../loops/improve/evals/tape.ts";
import { basename } from "node:path";

/**
 * A run's tool and command calls under one numbering, shared by `read_run` and the conversation review:
 * the recording first (evals/tape.ts), then calls the backend reported that the recording did not see,
 * marked `partial` (their events keep only the end of the output). Only the owner reads raw inputs and
 * outputs (see visibleRunEvent); nothing here runs a call.
 */

type EventCall = { id?: string; title?: string; kind?: string; status?: string; input?: unknown; output?: string; ms?: number; exitCode?: number; code?: number };

export async function callList(app: App, runId: string): Promise<TapeEntry[]> {
  const tape = readTape(app, runId) ?? [];
  const steps = new Map<string, EventCall & { at: string }>();
  for (const r of await all<{ at: string; data: string }>(app.db, "select at, data from run_events where run_id = ? and type = 'tool' order by seq", runId)) {
    const d = json<EventCall>(r.data, {});
    if (!d.id) continue;
    const prev = steps.get(d.id);
    steps.set(d.id, { ...prev, ...d, at: prev?.at ?? r.at, input: d.input ?? prev?.input });
  }
  const seen = new Set<number>();
  const extra: TapeEntry[] = [];
  for (const step of steps.values()) {
    const title = step.title ?? "工具";
    let args = typeof step.input === "string" ? json<unknown>(step.input, step.input) : step.input;
    const input = args as { arguments?: unknown } | null | undefined;
    if (input && typeof input === "object" && input.arguments && typeof input.arguments === "object") args = input.arguments;
    let name = title.replace(/^mcp__\w+?__|^(?:mcp\.)?omem[._ ·:：]+\s*/i, "").split(/[\s(:：]/)[0];
    const wrapped = args as { tool?: string; args?: unknown } | undefined;
    if (name === "omem_call" && typeof wrapped?.tool === "string") [name, args] = [wrapped.tool, wrapped.args];
    if (name === "omem_help" || name === "omem_call") continue;
    const t = step.kind === "execute" ? "command" : "tool";
    if (t === "command") {
      const command = (args as { command?: unknown } | undefined)?.command ?? (typeof args === "string" ? args : title);
      const words = Array.isArray(command) ? command.map(String) : plainCommand(String(command));
      [name, args] = words?.length ? [basename(words[0]), words.slice(1)] : [title, String(command)];
    }
    const failed = step.status === "failed";
    const index = tape.findIndex((e, i) => !seen.has(i) && e.t === t && e.name === name &&
      !!(e.isError || (e.code ?? 0) !== 0) === failed && (args == null || toolKey(name, e.args) === toolKey(name, args)));
    if (index !== -1) { seen.add(index); continue; }
    const code = step.exitCode ?? step.code;
    extra.push({ at: step.at, t, name, args, text: step.output ?? "", partial: true, ...(step.ms !== undefined && { ms: step.ms }), ...(code !== undefined && { code }), ...(failed && { isError: true }) });
  }
  // Recorded numbers stay stable as another call completes; event-only numbers come after the tape.
  return [...tape, ...extra];
}

const shellWord = (v: unknown) => { const s = String(v); return /^[\w./:@%+=,-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`; };
const argsText = (e: TapeEntry) => e.t === "command" && Array.isArray(e.args) ? e.args.map(shellWord).join(" ") : typeof e.args === "string" ? e.args : JSON.stringify(e.args ?? {});

/** One line per call: number, command or tool with its arguments, exit code, and the start of the output. */
export function callPreview(e: TapeEntry, index: number, limit = 240) {
  const output = e.stderr ? [e.text, e.stderr].filter(Boolean).join(" / ") : e.text;
  return `#${index + 1} ${e.t === "command" ? "$ " : ""}${e.name} ${truncate(argsText(e), limit)}${e.code !== undefined ? `（退出码 ${e.code}）` : e.isError ? "（失败）" : ""}${output ? ` · ${e.partial ? "记录的输出" : "结果开头"}：${truncate(output.replace(/\s+/g, " "), limit)}` : ""}${e.cut ? "（录像有截断）" : ""}`;
}

export function callText(e: TapeEntry, number: number) {
  return [
    `调用 #${number} ${e.t === "command" ? "$ " : ""}${e.name} ${argsText(e)}`,
    e.code !== undefined ? `退出码 ${e.code}` : e.isError ? "调用失败" : "",
    e.partial ? "没有这次调用的录像；以下是运行事件留下的内容，可能只有输出末尾。" : e.cut ? `录像只保留了输出开头（${e.text.length} 字）。` : "",
    e.text,
    e.stderr && `错误输出：\n${e.stderr}`,
  ].filter(Boolean).join("\n\n");
}

const PAGE = 20;
const DETAIL = 16_000;

/** `read_run`'s call views: a page of the directory (`calls_from`), or one call in full (`call`, paged by `call_offset`). */
export async function runCalls(app: App, id: string, o: { calls_from?: number; call?: number; call_offset?: number }): Promise<string> {
  const calls = await callList(app, id);
  if (o.call !== undefined) {
    const c = calls[o.call - 1];
    if (!c) throw new HttpError(404, `没有调用 #${o.call}（共 ${calls.length} 次）`);
    const body = callText(c, o.call);
    const start = o.call_offset ?? 0;
    if (start >= body.length) throw new HttpError(400, "call_offset 超出记录长度");
    const next = start + DETAIL;
    return `${id} · 调用 #${o.call}\n${body.slice(start, next)}${next < body.length ? `\n（续读用 call=${o.call}, call_offset=${next}）` : ""}`;
  }
  const from = o.calls_from ?? 1;
  if (!calls.length) return o.calls_from === undefined ? "" : "没有记录到调用";
  if (from > calls.length) throw new HttpError(400, `calls_from 已超过 ${calls.length} 次调用`);
  const lines = calls.slice(from - 1, from - 1 + PAGE).map((c, i) => `- ${callPreview(c, from - 1 + i, 200)}`);
  const next = from + PAGE;
  const recorded = calls.some((c) => !c.partial);
  return `调用目录（共 ${calls.length} 次，${recorded ? "录像优先" : "没有录像，只有运行事件"}；传 call=编号 读单次全文）：\n${lines.join("\n")}${next <= calls.length ? `\n（续列用 calls_from=${next}）` : ""}\n`;
}
