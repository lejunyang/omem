import { seqMap } from "../../core/seq.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../core/app.ts";
import { all, one, run, stmt } from "../../core/db.ts";
import { json, now } from "../../core/util.ts";
import type { ErasureHold } from "../../kernel/channels/erasure-points.ts";
import { parsePage } from "../wiki/pages/storage.ts";

/**
 * Hiding what is deleted changes it where it is, so that no reader needs to know: the text is gone from its row and what
 * stood there is held here until it is wiped (`drop`) or the person changes their mind (`giveBack`). Every change of a
 * deletion goes through this, in its order; `wiped`: nothing is held, there is no way back any more. `quiet`: carried out
 * after another device, whose version of a row, made earlier, is to win over the one made here.
 */
type Value = SQLInputValue;
export type Key = Record<string, Value>;
type Patched = { keys: string[]; columns: string[]; rows: Value[][]; /** Rows taken away: what is where they were now goes before they come back. */ clear?: { where: string; params: Value[] } };
type Lines = { sourceId: string; lines: [number, string, string][] };
export type HeldPage = { spaceId: string; slug: string; raw: string; createdAt: string | null; /** Set when only some paragraphs were covered: mark → what stood there. */ parts?: [string, string][] };
/** A definition's file and what it was last written as. Where it goes is the material's to say. */
export type HeldDefinition = { at: string; hash: string; index: string; text: string };
const BATCH = 400;
const quoted = (c: string) => `"${c}"`;

export class Hold implements ErasureHold {
  private seq: number;
  private readonly app: App;
  private readonly id: string;
  private readonly wiped: boolean;
  readonly quiet: boolean;
  private readonly savedFiles = new Set<string>();
  private constructor(app: App, erasureId: string, wiped: boolean, quiet: boolean, seq: number) {
    this.quiet = quiet;
    this.app = app;
    this.id = erasureId;
    this.wiped = wiped;
    this.seq = seq;
  }
  static async open(app: App, erasureId: string, wiped = false, quiet = false): Promise<Hold> {
    return new Hold(app, erasureId, wiped, quiet, (await one<{ n: number | null }>(app.db, "select max(seq) n from erasure_held where erasure_id = ?", erasureId))?.n ?? 0);
  }

  async keep(op: string, tbl: string, data: unknown) {
    if (!this.wiped) await run(this.app.db, "insert into erasure_held(erasure_id, seq, op, tbl, data) values(?,?,?,?,?)", this.id, ++this.seq, op, tbl, JSON.stringify(data));
  }

  /** The same columns of many rows, held as they are, then set. Rows that are so already are left out. Returns how many changed. */
  async patch(table: string, keys: Key[], set: Record<string, Value> | ((old: Record<string, Value>) => Record<string, Value> | null), columns = typeof set === "function" ? [] : Object.keys(set)): Promise<number> {
    if (this.quiet) columns = columns.filter((c) => c !== "updated_at");
    if (!keys.length) return 0;
    const names = Object.keys(keys[0]), where = names.map((k) => `${quoted(k)} = ?`).join(" and ");
    const read = stmt(this.app.db, `select ${columns.map(quoted).join(",")} from ${table} where ${where}`);
    const write = stmt(this.app.db, `update ${table} set ${columns.map((c) => `${quoted(c)} = ?`).join(",")} where ${where}`);
    let held: Value[][] = [], n = 0;
    const put = async () => { if (held.length) await this.keep("patch", table, { keys: names, columns, rows: held } satisfies Patched); held = []; };
    for (const key of keys) {
      const at = names.map((k) => key[k]);
      const old = await read.get(...at) as Record<string, Value> | undefined;
      const next = old && (typeof set === "function" ? set(old) : set);
      if (!next || columns.every((c) => c === "updated_at" || (next[c] ?? null) === (old[c] ?? null))) continue;
      held.push([...at, ...columns.map((c) => old[c] ?? null)]);
      await write.run(...columns.map((c) => (c in next ? next[c] : old[c]) ?? null), ...at);
      n++;
      if (held.length >= BATCH) await put();
    }
    await put();
    return n;
  }

  /** Takes rows away. `where` is a condition on the table's own columns. */
  async remove(table: string, where: string, ...params: Value[]): Promise<number> {
    const n = await this.copy(table, where, ...params);
    if (n) await run(this.app.db, `delete from ${table} where ${where}`, ...params);
    return n;
  }

  /** Holds rows that something else is about to rebuild or take away. */
  async copy(table: string, where: string, ...params: Value[]): Promise<number> {
    const rows = await all<Record<string, Value>>(this.app.db, `select * from ${table} where ${where}`, ...params);
    if (!rows.length) return 0;
    const columns = Object.keys(rows[0]);
    for (let i = 0; i < rows.length; i += BATCH) await this.keep("remove", table, { keys: [], columns, rows: rows.slice(i, i + BATCH).map((r) => columns.map((c) => r[c])), ...(i + BATCH >= rows.length ? { clear: { where, params } } : {}) } satisfies Patched);
    return rows.length;
  }

  /** The lines of a text that were changed: [line, was, is]. The text itself is written by the caller. */
  async lines(sourceId: string, lines: [number, string, string][]) {
    for (let i = 0; i < lines.length; i += BATCH) await this.keep("lines", "sources", { sourceId, lines: lines.slice(i, i + BATCH) } satisfies Lines);
  }

  /** A shared file stays in use, but the last other copy might disappear before this deletion is undone. */
  async file(path: string, shared = false) {
    const full = join(this.app.home, path);
    if (!existsSync(full)) return;
    if (!this.wiped && !this.savedFiles.has(path)) {
      await this.keep("file", path, { base64: readFileSync(full).toString("base64") });
      this.savedFiles.add(path);
    }
    if (!shared) rmSync(full);
  }
}

export const dropHeld = (app: App, erasureId: string) => run(app.db, "delete from erasure_held where erasure_id = ?", erasureId);

/** The title or subject of something hidden, for the person who deleted it, while it can still be taken back. */
export async function heldTitles(app: App, erasureId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const r of await all<{ tbl: string; data: string }>(app.db, "select tbl, data from erasure_held where erasure_id = ? and op = 'page'", erasureId)) out.set(r.tbl, parsePage((JSON.parse(r.data) as HeldPage).raw).meta.title);
  for (const r of await all<{ tbl: string; data: string }>(app.db, "select tbl, data from erasure_held where erasure_id = ? and op = 'patch' and tbl in ('sources', 'memories', 'items') order by seq", erasureId)) {
    const p = json<Patched>(r.data, { keys: [], columns: [], rows: [] });
    const column = p.keys.length + p.columns.findIndex((c) => c === "title" || c === "subject");
    if (column >= p.keys.length) for (const row of p.rows) if (!out.has(String(row[0]))) out.set(String(row[0]), String(row[column] ?? ""));
  }
  return out;
}

/** Something else came to its address meanwhile: it comes back beside that. */
const taken = async (app: App, id: string, uri: string) => !!await one(app.db, "select 1 from sources o join sources s on s.id = ? and o.space_id = s.space_id where o.uri = ? and o.id <> s.id", id, uri);
/** Put here again by hand meanwhile (the same file uploaded): what it is now stays. */
const standing = async (app: App, id: string) => !!await one(app.db, "select 1 from sources where id = ? and deleted_at is null", id);

type GivenBack = { sources: Set<string>; memories: Set<string>; findings: Set<string>; uses: Set<string>; pages: HeldPage[]; definitions: Map<string, HeldDefinition>; lines: Map<string, [number, string, string][]> };
/** Tables whose rows are found by an index: which of the sets above collects what was put back there. */
const INDEXED = { sources: "sources", memories: "memories", source_findings: "findings", search_uses: "uses" } as const;

/**
 * Puts back what is held, newest change first, inside the caller's transaction. A row's `updated_at` is now, so that
 * another device takes this version. Texts and pages are returned: their indexes are the caller's to rebuild.
 */
export async function giveBack(app: App, erasureId: string): Promise<GivenBack> {
  const out: GivenBack = { sources: new Set(), memories: new Set(), findings: new Set(), uses: new Set(), pages: [], definitions: new Map(), lines: new Map() };
  const at = now();
  for (let below = Number.MAX_SAFE_INTEGER; ;) {
    const h = await one<{ seq: number; op: string; tbl: string; data: string }>(app.db, "select seq, op, tbl, data from erasure_held where erasure_id = ? and seq < ? order by seq desc limit 1", erasureId, below);
    if (!h) break;
    below = h.seq;
    if (h.op === "page") { out.pages.push(JSON.parse(h.data) as HeldPage); continue; }
    // Held after its material, so this comes before that is back.
    if (h.op === "definition") { if (!await standing(app, h.tbl)) out.definitions.set(h.tbl, JSON.parse(h.data) as HeldDefinition); continue; }
    if (h.op === "file") {
      const full = join(app.home, h.tbl);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, Buffer.from((JSON.parse(h.data) as { base64: string }).base64, "base64"));
      continue;
    }
    if (h.op === "lines") {
      const l = JSON.parse(h.data) as Lines;
      out.lines.set(l.sourceId, [...(out.lines.get(l.sourceId) ?? []), ...l.lines]);
      continue;
    }
    const p = JSON.parse(h.data) as Patched;
    const value = (row: Value[], c: string) => row[p.keys.length + p.columns.indexOf(c)];
    const values = (row: Value[]) => seqMap(p.columns, async (c) => (c === "updated_at" ? at : c === "uri" && h.tbl === "sources" && await taken(app, String(row[0]), String(value(row, c))) ? `erased:${String(row[0])}` : value(row, c)));
    if (p.clear) await run(app.db, `delete from ${h.tbl} where ${p.clear.where}`, ...p.clear.params);
    const write = h.op === "remove"
      ? stmt(app.db, `insert into ${h.tbl}(${p.columns.map(quoted).join(",")}) values(${p.columns.map(() => "?").join(",")})`)
      : stmt(app.db, `update ${h.tbl} set ${p.columns.map((c) => `${quoted(c)} = ?`).join(",")} where ${p.keys.map((k) => `${quoted(k)} = ?`).join(" and ")}`);
    for (const row of p.rows) if (!(h.op === "patch" && h.tbl === "sources" && p.columns.includes("deleted_at") && await standing(app, String(row[0])))) await write.run(...await values(row), ...(h.op === "remove" ? [] : row.slice(0, p.keys.length)));
    const indexed = h.op === "patch" && h.tbl in INDEXED && out[INDEXED[h.tbl as keyof typeof INDEXED]];
    if (indexed) for (const row of p.rows) indexed.add(String(row[0]));
  }
  return out;
}
