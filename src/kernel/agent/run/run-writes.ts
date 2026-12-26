import { seqFlatMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { can, hasAllSpaces } from "../../identity/permissions.ts";
import { accessibleSpaces } from "../../../core/users.ts";
import { findRule } from "../../../loops/rules/store.ts";
import { ruleSummary, ruleVisible } from "../../../loops/rules/visibility.ts";
import type { Run } from "./runs.ts";
import { hiddenPrivate } from "../../identity/visibility/private.ts";

/** Where a write can be opened: an original, a memory, a Wiki page, an item, a rule. */
export type WriteTarget =
  | { kind: "source"; id: string }
  | { kind: "memory"; id: string }
  | { kind: "page"; space: string; slug: string }
  | { kind: "item"; id: string }
  | { kind: "rule"; id: string };
export type WriteAction = "新建" | "更新" | "更正" | "移动";
export type RunWrite = { tool: string; label: string; action?: WriteAction; space?: string | null; target?: WriteTarget; n?: number };

const clip = (s: unknown, n = 80) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
/** The verb a write tool's answer starts with ("已新建工作文件…", "已更新事项…"). */
function actionOf(result: string | undefined): WriteAction | undefined {
  if (!result) return undefined;
  if (/^已(新建|创建|建好|保存)/.test(result)) return "新建";
  if (/^已(更新|追加)/.test(result)) return "更新";
  if (/^已更正/.test(result)) return "更正";
  return undefined;
}

/**
 * What a run wrote, so the owner can find it from the run (an answer's "已记录：…" names the
 * things, not where they are). Read from the run's `tool-write` events (tool, arguments and the
 * tool's answer, which names the id and whether it was new) and, for events recorded before the
 * answer was kept, the rows that carry the run id. Other tools are listed by name.
 */
export async function runWrites(app: App, run: Run): Promise<RunWrite[]> {
  const events = (await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'tool-write' order by seq", run.id)).map((e) => json(e.data, {}) as { name?: string; args?: Record<string, any>; result?: string });
  if (!events.length) return [];
  const out: RunWrite[] = [];
  const at = new Map<string, RunWrite>();
  // The same thing written twice in one run is one entry; it counts as new if it was new the first time.
  const add = (w: RunWrite) => {
    const key = w.target ? JSON.stringify(w.target) : `${w.tool}:${w.label}`;
    const prev = at.get(key);
    if (prev) return void (prev.action ??= w.action);
    at.set(key, w);
    out.push(w);
  };
  const since = run.startedAt ?? run.createdAt;
  const source = (id: string) => one<{ id: string; space_id: string; uri: string; title: string; captured_at: string; deleted_at: string | null }>(app.db, "select id, space_id, uri, title, captured_at, deleted_at from sources where id = ?", id);
  const memory = (id: string) => one<{ id: string; space_id: string; subject: string | null; content: string; supersedes: string | null }>(app.db, "select id, space_id, subject, content, supersedes from memories where id = ?", id);
  const memLabel = (m: { subject: string | null; content: string }) => clip(`${m.subject ? `${m.subject}：` : ""}${m.content}`);
  // Memories written by the run, for events that do not name them.
  const runMemories = (await all<{ id: string }>(app.db, "select id from memories where run_id = ? order by created_at", run.id)).map((m) => m.id);
  let memIndex = 0;

  for (const { name, args = {}, result } of events) {
    // A page kept as a draft and not published is nothing to open, and a verdict handed to the host is not a write.
    if (!name || name === "submit_page_check" || name === "submit_page_gate") continue;
    if (name === "write_page" && run.output.published === false && /^已保存页面 \S+ 的草稿/.test(result ?? "")) continue;
    const action = actionOf(result);
    if (name === "write_file") {
      const id = /src:(\S+?)（/.exec(result ?? "")?.[1] ?? (await one<{ id: string }>(app.db, "select id from sources where kind = 'work' and json_extract(meta, '$.runId') = ? and uri like ? order by updated_at desc limit 1", run.id, `%${String(args.path ?? "").replace(/^work\//, "")}`))?.id;
      const f = id ? await source(id) : undefined;
      if (f) add({ tool: name, label: f.title || f.uri, action: action ?? (f.captured_at >= since ? "新建" : "更新"), space: f.space_id, target: f.deleted_at ? undefined : { kind: "source", id: f.id } });
      else add({ tool: name, label: String(args.title ?? args.path ?? "工作文件"), action });
    } else if (name === "remember" || name === "supersede") {
      const id = name === "supersede" ? /→ (\S+)/.exec(result ?? "")?.[1] : /\b(m[0-9a-z]{12,})\b/.exec(result ?? "")?.[1] ?? runMemories[memIndex];
      if (name === "remember" && !/\b(m[0-9a-z]{12,})\b/.test(result ?? "")) memIndex++;
      const m = id ? await memory(id) : undefined;
      if (m) add({ tool: name, label: memLabel(m), action: m.supersedes ? "更正" : "新建", space: m.space_id, target: { kind: "memory", id: m.id } });
      else add({ tool: name, label: clip(args.content ?? args.new_content ?? "记忆"), action: name === "supersede" ? "更正" : "新建" });
    } else if (name === "write_page" && args.page) {
      const pageId = /页面 (\S+?)。/.exec(result ?? "")?.[1];
      const space = pageId ? pageId.slice(0, pageId.indexOf("/")) : String(args.space ?? run.spaceId ?? "personal");
      const slug = pageId ? pageId.slice(pageId.indexOf("/") + 1) : String(args.page);
      add({ tool: name, label: String(args.title ?? slug), action, space, target: { kind: "page", space, slug } });
    } else if (name === "move_page") {
      const moves = (args.moves ?? []) as { from: string; to: string }[];
      const sp = String(args.space ?? run.spaceId ?? "personal");
      add({ tool: name, label: moves.length === 1 ? `${moves[0].from} → ${moves[0].to}` : `${moves.length} 项：${moves[0]?.from ?? ""} → ${moves[0]?.to ?? ""} 等`, action: "移动", space: sp, target: moves.length === 1 ? { kind: "page", space: sp, slug: moves[0].to } : undefined });
    } else if (name === "upsert_item") {
      const id = /事项 (i[0-9a-z]+)/.exec(result ?? "")?.[1] ?? (args.id ? String(args.id) : (await one<{ id: string }>(app.db, "select id from items where title = ? and created_at >= ? order by created_at limit 1", String(args.title ?? ""), since))?.id);
      const item = id ? await one<{ id: string; title: string; space_id: string }>(app.db, "select id, title, space_id from items where id = ?", id) : undefined;
      add({ tool: name, label: item?.title ?? String(args.title ?? args.id ?? "事项"), action: action ?? (args.id ? "更新" : "新建"), space: item?.space_id, target: item ? { kind: "item", id: item.id } : undefined });
    } else if (name === "save_rule") {
      const id = /规则 (\S+?)「/.exec(result ?? "")?.[1] ?? (args.id ? String(args.id) : (await one<{ id: string }>(app.db, "select id from rules where updated_at >= ? and user_id is null order by updated_at desc limit 1", since))?.id);
      add({ tool: name, label: args.name ? String(args.name) : clip(args.description, 40) || "规则", action: action ?? (args.id ? "更新" : "新建"), target: id ? { kind: "rule", id } : undefined });
    } else {
      const same = out.find((w) => w.tool === name && !w.target);
      if (same) same.n = (same.n ?? 1) + 1;
      else add({ tool: name, label: clip(args.title ?? args.name ?? args.text ?? args.content ?? args.note ?? "", 60) });
    }
  }
  return out;
}

async function readableRule(app: App, user: string, id: string) {
  if (!await can(app, user, "rules.view")) return null;
  const rule = await findRule(app, id);
  const spaces = await accessibleSpaces(app, user);
  return rule && ruleVisible(rule, spaces && new Set(spaces)) ? rule : null;
}

export async function writeVisible(app: App, user: string, w: RunWrite) {
  if (await hasAllSpaces(app, user)) return true;
  const target = w.target;
  if (!target) return false;
  if (target.kind === "rule") return !!await readableRule(app, user, target.id);
  if (target.kind === "item") return can(app, user, "items.view", target);
  if (target.kind === "source") return can(app, user, "sources.view", target);
  return can(app, user, target.kind === "page" ? "wiki.view" : "memories.view", w.space);
}

/**
 * Whether a run read or wrote something its reader may not be given now (仅私下, kernel/identity/visibility/private.ts):
 * its record names it by id, in a tool's arguments and results or in the agent's own words. What such a run said and
 * read is then left out for them as a whole, since any of it may repeat the content.
 */
export async function runKeptFrom(app: App, user: string, runId: string): Promise<boolean> {
  const names = await namesKept(app, user);
  return !!names && (await all<{ data: string }>(app.db, "select data from run_events where run_id = ?", runId)).some(({ data }) => names(data));
}

/** Whether a piece of a run's record names something kept from this reader; null when nothing is. */
async function namesKept(app: App, user: string): Promise<((data: string) => boolean) | null> {
  const ids = new Set(await seqFlatMap(["source", "memory", "item"] as const, async kind => [...await hiddenPrivate(app, user, kind)]));
  const pages = [...await hiddenPrivate(app, user, "page")];
  if (!ids.size && !pages.length) return null;
  return data => pages.some(p => data.includes(p)) || [...data.matchAll(/[smi][0-9a-z]{12,}/g)].some(m => ids.has(m[0]));
}

/** The same for a reader who follows runs live: a run's record is read once, then only what is new in it. */
export function liveKept(app: App, user: string) {
  const runs = new Map<string, boolean>();
  return async (runId: string, event: { data: unknown }): Promise<boolean> => {
    const names = await namesKept(app, user);
    if (!names) return false;
    const known = runs.get(runId), kept = known ?? await runKeptFrom(app, user, runId);
    runs.set(runId, kept || names(JSON.stringify(event.data ?? null)));
    return runs.get(runId)!;
  };
}

/** Tool arguments and free-form results may describe several objects. Project from the identified target. `kept`: runKeptFrom. */
export async function visibleRunEvent<T extends { type: string; data: unknown }>(app: App, user: string, event: T, showReview: boolean, kept = false) {
  if (kept) {
    const tool = event.type === "tool" ? event.data as { name?: string; id?: string; status?: string } | null : null;
    return { ...event, data: tool ? { id: tool.id, status: tool.status, name: tool.name } : {} };
  }
  if (await hasAllSpaces(app, user)) return event;
  if (!showReview || event.type === "source-batch") return { ...event, data: {} };
  if (event.type === "source-read") {
    const { source, from, to } = event.data as { source: string; from: number; to: number };
    return { ...event, data: { source, from, to } };
  }
  const data = event.data as { name?: string; id?: string; status?: string; args?: { id?: string }; result?: string } | null;
  if (event.type === "tool") return { ...event, data: { id: data?.id, status: data?.status } };
  if (event.type !== "tool-write") return event;
  if (data?.name === "save_rule") {
    const id = /规则 (\S+?)「/.exec(data.result ?? "")?.[1] ?? data.args?.id;
    const rule = id && await readableRule(app, user, id);
    if (rule) return { ...event, data: { name: data.name, rule: await can(app, user, "rules.edit") ? rule : ruleSummary(rule) } };
  }
  // Keep a verified target link. The original arguments may also mention unrelated objects.
  const name = data?.name;
  const result = data?.result ?? "";
  let target: WriteTarget | undefined;
  let space: string | undefined;
  if (name === "remember" || name === "supersede") {
    const id = (name === "remember" ? /\b(m[0-9a-z]{12,})\b/ : /→ (m[0-9a-z]+)/).exec(result)?.[1];
    if (id) {
      space = (await one<{space_id:string}>(app.db, "select space_id from memories where id=?", id))?.space_id;
      if (space) target = { kind: "memory", id };
    }
  } else if (name === "upsert_item") {
    const id = /事项 (i[0-9a-z]+)/.exec(result)?.[1] ?? data?.args?.id;
    if (id) target = { kind: "item", id };
  } else if (name === "write_file") {
    const id = /src:(\S+?)（/.exec(result)?.[1];
    if (id) target = { kind: "source", id };
  } else if (name === "write_page") {
    const page = /页面 ([^/\s]+)\/(.+?)。/.exec(result);
    if (page) { space = page[1]; target = { kind: "page", space, slug: page[2] }; }
  }
  if (name && target && await writeVisible(app, user, { tool: name, label: "", target, space }))
    return { ...event, data: { name, target } };
  return { ...event, data: {} };
}
