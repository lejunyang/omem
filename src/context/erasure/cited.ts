import { seqMap } from "../../core/seq.ts";
import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { ERASED } from "../../kernel/base/message-origins.ts";
import { json, now } from "../../core/util.ts";
import { pageRefs } from "../wiki/pages/storage.ts";
import type { Targets } from "./scope.ts";

/** What an item is called once its text is gone. */
export const ITEM_GONE = "已删除的事项";

/**
 * What was written from a set of materials, looked up by what each thing cites: a memory, a page, a finding, a line of
 * an item's timeline… One place, by line, a chat's lines included. Tables that keep their references as a list are read
 * once each whatever the number of materials; the big ones (runs, messages, chunks) only through an index.
 */
export type CitedKind = "memory" | "page" | "finding" | "profile" | "item" | "item-event" | "item-change" | "item-next" | "item-note" | "nomination" | "question" | "card" | "answer";
export type Cited = {
  kind: CitedKind; id: string; title: string; spaceId: string | null; runId: string | null; itemId?: string | null;
  /** Nothing else is cited: deleted along. Otherwise it stands, to be written again without this. */
  only: boolean;
};

type Row = Record<string, SQLInputValue>;
type Carrier = {
  table: string; refs: string[]; text: string[]; title: string; space: string; item?: string; run?: string;
  /** What the row says once its text is gone. */
  blank: (old: Row) => Row;
};
const first = (column: string) => `substr(t.${column}, 1, 80)`;
const ofItem = "(select i.space_id from items i where i.id = t.item_id)";
export const CARRIERS: Record<Exclude<CitedKind, "page" | "answer">, Carrier> = {
  memory: { table: "memories", refs: ["source_refs"], text: ["subject", "content"], title: `case when t.subject <> '' then t.subject else ${first("content")} end`, space: "t.space_id", run: "run_id",
    blank: (o) => ({ subject: "", content: ERASED, source_refs: "[]", asks: "[]", tags: "[]", folder: "", review_note: null, status: o.status === "active" ? "retracted" : o.status, valid_to: o.valid_to ?? now(), updated_at: now() }) },
  finding: { table: "source_findings", refs: ["refs"], text: ["topic", "summary", "reason"], title: first("summary"), space: "(select s.space_id from sources s where s.id = t.source_id)", item: "item_id", run: "run_id",
    blank: () => ({ topic: null, summary: ERASED, people: "[]", reason: null, retracted: 1, updated_at: now() }) },
  profile: { table: "profile_facts", refs: ["refs"], text: ["topic", "text", "reason"], title: first("text"), space: "null", item: "item_id", run: "run_id",
    blank: () => ({ topic: null, text: ERASED, reason: null, retracted: 1, stale_at: now(), updated_at: now() }) },
  item: { table: "items", refs: ["source_refs"], text: ["title", "detail", "waiting_on", "watch", "now"], title: "t.title", space: "t.space_id",
    blank: (o) => ({ title: ITEM_GONE, detail: "", waiting_on: null, watch: null, now: null, source_refs: "[]", remind_at: null, status: "cancelled", closed_at: o.closed_at ?? now(), updated_at: now() }) },
  "item-event": { table: "item_events", refs: ["source_refs"], text: ["text"], title: first("text"), space: ofItem, item: "item_id", run: "run_id",
    blank: () => ({ text: ERASED, source_refs: "[]" }) },
  "item-change": { table: "item_changes", refs: ["refs", "sources"], text: ["summary", "detail", "risk", "next", "added", "req"], title: first("summary"), space: ofItem, item: "item_id", run: "run_id",
    blank: () => ({ summary: ERASED, detail: null, risk: null, next: null, added: null, req: null, refs: "[]", sources: null, updated_at: now() }) },
  "item-next": { table: "item_next", refs: ["refs"], text: ["text", "why"], title: first("text"), space: ofItem, item: "item_id", run: "run_id",
    blank: (o) => ({ text: ERASED, why: "", refs: "[]", status: o.status === "open" ? "expired" : o.status, updated_at: now() }) },
  "item-note": { table: "item_update_proposals", refs: ["source_refs"], text: ["note", "resolution"], title: first("note"), space: ofItem, item: "item_id", run: "run_id",
    blank: (o) => ({ note: ERASED, resolution: null, source_refs: "[]", status: o.status === "pending" ? "reject" : o.status }) },
  nomination: { table: "distill_nominations", refs: ["refs"], text: ["conclusion", "why", "topic", "object", "wrong", "note", "detail"], title: first("conclusion"), space: "t.space_id", item: "item_id", run: "run_id",
    blank: (o) => ({ conclusion: ERASED, why: "", topic: "", object: null, wrong: null, note: "", detail: "", refs: "[]", existing: "{}", status: o.status === "pending" || o.status === "owner" ? "insufficient" : o.status, updated_at: now() }) },
  question: { table: "wiki_questions", refs: ["refs"], text: ["question", "why", "answer", "note"], title: first("question"), space: "t.space_id", run: "run_id",
    blank: () => ({ question: ERASED, why: "", refs: "[]", answer: null, note: "", status: "lapsed", updated_at: now() }) },
  card: { table: "cards", refs: ["source_refs"], text: ["front", "back"], title: first("front"), space: "t.space_id",
    blank: () => ({ front: ERASED, back: ERASED, source_refs: "[]", suspended: 1 }) },
};
const places = (n: number) => Array.from({ length: n }, () => "?").join(",");
export function* parts<T>(list: readonly T[], size = 400) { for (let i = 0; i < list.length; i += size) yield list.slice(i, i + size); }

type Touch = "all" | "part" | "none";
/** What a reference has to do with the materials: all it names is going, some of it, or nothing. */
async function touches(app: App, targets: Targets) {
  const alias = new Map<string, string>();
  for (const part of parts([...targets.keys()])) for (const a of await all<{ alias_id: string; source_id: string }>(app.db, `select alias_id, source_id from source_aliases where source_id in (${places(part.length)})`, ...part)) alias.set(a.alias_id, a.source_id);
  const lines = (id: string, from: number | null, to: number | null): Touch => {
    const at = targets.get(alias.get(id) ?? id);
    if (at === undefined) return "none";
    if (at === null) return "all";
    if (from === null || alias.has(id)) return "part";
    let n = 0;
    for (let l = from; l <= (to ?? from); l++) if (at.has(l)) n++;
    return n === 0 ? "none" : n === (to ?? from) - from + 1 ? "all" : "part";
  };
  return { ids: () => [...targets.keys(), ...alias.keys()], lines };
}

/** The references in a stored list, or in any text: `src:<id>#L3-L9`, `mem:<id>`, `msg:<id>`. */
const refsIn = (...texts: SQLInputValue[]) => texts.flatMap((t) => (typeof t === "string" ? [...t.matchAll(/\b(src|mem|msg):([A-Za-z0-9_-]+)(?:#L(\d+)(?:-L?(\d+))?)?/g)] : []))
  .map((m) => ({ kind: m[1], id: m[2], from: m[3] ? Number(m[3]) : null, to: m[4] ? Number(m[4]) : null }));

/** Runs that were handed nothing but materials deleted whole: what they wrote without a reference comes from those. */
export async function runsOnlyAbout(app: App, targets: Targets): Promise<Set<string>> {
  const whole = [...targets].flatMap(([id, l]) => (l === null ? [id] : []));
  if (!whole.length) return new Set();
  const since = (await seqMap([...parts(whole)], async (p) => (await one<{ at: string }>(app.db, `select min(captured_at) at from sources where id in (${places(p.length)})`, ...p))!.at)).sort()[0];
  const rows = await all<{ id: string; input: string }>(app.db, "select id, input from runs where created_at >= ? and kind in ('ingest', 'archive')", since);
  return new Set(rows.filter((r) => onlyAbout(r.input, (id) => targets.get(id) === null)).map((r) => r.id));
}
export function onlyAbout(input: string, whole: (id: string) => boolean) {
  const { sourceIds, ids } = json<{ sourceIds?: string[]; ids?: string[] }>(input, {});
  const about = sourceIds ?? ids ?? [];
  return about.length > 0 && about.every(whole);
}

export async function citedFrom(app: App, targets: Targets, runsGiven?: Awaited<ReturnType<typeof runsOnlyAbout>>): Promise<Cited[]> {
  const runs = runsGiven === undefined ? await runsOnlyAbout(app, targets) : runsGiven;
  const t = await touches(app, targets);
  const out: Cited[] = [];
  /** What is deleted along, for what cites it in turn. */
  const gone = { mem: new Set<string>(), msg: new Set<string>() };
  const judge = (refs: ReturnType<typeof refsIn>) => {
    let hit = false, rest = false;
    for (const r of refs) {
      const v = r.kind === "src" ? t.lines(r.id, r.from, r.to) : gone[r.kind as "mem" | "msg"].has(r.id) ? "all" : "none";
      if (v !== "none") hit = true;
      if (v !== "all") rest = true;
    }
    return hit ? (rest ? "shared" : "only") : null;
  };
  const taken = new Map<string, Cited>();
  const put = (c: Cited) => {
    const key = `${c.kind}:${c.id}`, had = taken.get(key);
    if (had) { had.only = c.only; return; }
    taken.set(key, c);
    out.push(c);
  };

  for (const part of parts(t.ids())) {
    const refs = (await all<{ ref: string }>(app.db, `select distinct ref from source_cites where kind = 'answer' and source_id in (${places(part.length)})`, ...part)).map((r) => r.ref.replace(/^msg:/, ""));
    for (const ids of parts(refs)) for (const m of await all<{ id: string; text: string; run_id: string | null; space_id: string }>(app.db,
      `select m.id, m.text, m.run_id, c.space_id from messages m join conversations c on c.id = m.conversation_id where m.id in (${places(ids.length)})`, ...ids)) {
      const verdict = judge(refsIn(m.text));
      if (!verdict) continue;
      if (verdict === "only") gone.msg.add(m.id);
      put({ kind: "answer", id: m.id, title: m.text.replace(/\s+/g, " ").slice(0, 80), spaceId: m.space_id, runId: m.run_id, only: verdict === "only" });
    }
  }
  type Kind = keyof typeof CARRIERS;
  const of = (kind: Kind) => {
    const c = CARRIERS[kind];
    const select = `select t.id, ${c.refs.map((r) => `t.${r}`).join(", ")}, ${c.title} title_, ${c.space} space_${c.item ? `, t.${c.item} item_` : ""}${c.run ? `, t.${c.run} run_` : ""} from ${c.table} t`;
    const cited = (r: Row, only: boolean): Cited => ({ kind, id: String(r.id), title: String(r.title_ ?? "").replace(/\s+/g, " "), spaceId: r.space_ as string | null, runId: (r.run_ ?? null) as string | null, ...(c.item ? { itemId: r.item_ as string | null } : {}), only });
    return { select, cited };
  };
  const read = async (kind: Kind) => {
    const c = CARRIERS[kind], { select, cited } = of(kind);
    const rows = await all<Row>(app.db, `${select} where ${c.refs.map((r) => `cast(t.${r} as text) like '%:%'`).join(" or ")}`);
    // A memory can rest on a memory: again until nothing more goes.
    for (let more = true; more;) {
      more = false;
      for (const r of rows) {
        const verdict = judge(refsIn(...c.refs.map((x) => r[x])));
        if (!verdict) continue;
        put(cited(r, verdict === "only"));
        if (kind === "memory" && verdict === "only" && !gone.mem.has(String(r.id))) { gone.mem.add(String(r.id)); more = true; }
      }
    }
    if (c.run && runs.size) for (const part of parts([...runs])) for (const r of await all<Row>(app.db, `${select} where t.${c.run} in (${places(part.length)})`, ...part)) {
      if (refsIn(...c.refs.map((x) => r[x])).length) continue;
      put(cited(r, true));
      if (kind === "memory") gone.mem.add(String(r.id));
    }
  };
  await read("memory");
  for (const kind of Object.keys(CARRIERS) as (keyof typeof CARRIERS)[]) if (kind !== "memory") await read(kind);
  await itemsStand(app, out, (id) => t.lines(id, null, null) === "all");
  // All there is on an item that goes, whether it says from what or not.
  const items = out.flatMap((c) => (c.kind === "item" && c.only ? [c.id] : []));
  for (const kind of ["item-event", "item-change", "item-next", "item-note"] as const) for (const part of parts(items)) {
    const { select, cited } = of(kind);
    for (const r of await all<Row>(app.db, `${select} where t.item_id in (${places(part.length)})`, ...part)) put(cited(r, true));
  }
  out.push(...await pagesFrom(app, t.lines, t.ids(), gone.mem));
  return out;
}

/** An item goes along only when all there is on it does: another timeline line with a source, a material, a task under it keep it. */
async function itemsStand(app: App, cited: Cited[], gone: (source: string) => boolean) {
  const events = new Set(cited.filter((c) => c.kind === "item-event" && c.only).map((c) => c.id));
  for (const c of cited) {
    if (c.kind !== "item" || !c.only) continue;
    const others = (await all<{ id: number }>(app.db, "select id from item_events where item_id = ? and source_refs <> '[]'", c.id)).some((e) => !events.has(String(e.id)));
    const kept = (await all<{ kind: string; ref: string }>(app.db, "select kind, ref from item_materials where item_id = ?", c.id)).some((m) => m.kind !== "source" || !gone(m.ref));
    if (others || kept || await one(app.db, "select 1 from items where parent_id = ? limit 1", c.id)) c.only = false;
  }
}

async function pagesFrom(app: App, lines: (id: string, from: number | null, to: number | null) => Touch, ids: string[], memories: ReadonlySet<string>): Promise<Cited[]> {
  const pages = new Set<string>();
  for (const part of parts(ids)) for (const p of await all<{ page_id: string }>(app.db, `select distinct page_id from page_cites where source_id in (${places(part.length)})`, ...part)) pages.add(p.page_id);
  if (memories.size) for (const p of await all<{ id: string; body: string }>(app.db, "select id, body from pages where body like '%mem:%'")) if (pageRefs(p.body).some((r) => r.startsWith("mem:") && memories.has(r.slice(4)))) pages.add(p.id);
  const out: Cited[] = [];
  for (const id of pages) {
    const p = await one<{ title: string; space_id: string; body: string }>(app.db, "select title, space_id, body from pages where id = ?", id);
    if (!p) continue;
    const cites = (await all<{ source_id: string; line_start: number | null; line_end: number | null }>(app.db, "select source_id, line_start, line_end from page_cites where page_id = ?", id)).map((c) => lines(c.source_id, c.line_start, c.line_end));
    for (const r of pageRefs(p.body)) if (r.startsWith("mem:")) cites.push(memories.has(r.slice(4)) ? "all" : "none");
    if (cites.some((c) => c !== "none")) out.push({ kind: "page", id, title: p.title, spaceId: p.space_id, runId: null, only: cites.every((c) => c === "all") });
  }
  return out;
}
