import { seqFilter, seqFlatMap } from "../../../core/seq.ts";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { all, one, type Db } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { docTokens } from "../../../context/sources/links/doc-links.ts";
import type { Manifest, Row, WorldScope } from "./store.ts";

/**
 * What of a library goes into a world: which spaces, materials, memories and pages. Worked out on the source's own
 * database, opened read-only and perhaps older than this code, so it goes by SQL of its own and not by the functions
 * that take an App; a column that is not there yet reads as undefined.
 */
export type Reach = {
  user: string;
  /** Only a part of these spaces was asked for. */
  sliced: boolean;
  spaces: (Manifest["spaces"][number] & { row: Row })[];
  /** Asked for and related: whole. */
  whole: Set<string>;
  sources: Set<string>; memories: Set<string>; pages: Set<string>;
  /** Feishu chats and knowledge bases the materials are from. */
  chats: Set<string>; bases: Set<string>;
  /** Memories brought to mind are kept from here on. */
  since: string;
  /** Ids the rows taken so far point at, by the table they are in. */
  wanted: Record<Pointed, Set<string>>;
  /** What did go in, for the tables that hang on it. */
  taken: { sourceRefs: Set<string>; runs: Set<string>; items: Set<string>; jobs: Set<string> };
};
const POINTED = ["items", "runs", "events", "queries", "tasks", "types", "people", "findings", "facts"] as const;
type Pointed = typeof POINTED[number];

export const refsOf = (value: unknown): string[] => (typeof value === "string" ? json<unknown[]>(value, []).filter((r): r is string => typeof r === "string") : []);
/** The materials among some references: `src:<id>#L1-L3`. */
export const sourcesIn = (refs: Iterable<string>) => [...refs].flatMap((r) => /^src:([A-Za-z0-9_-]+)/.exec(r)?.[1] ?? []);
const list = (ids: Iterable<string>) => JSON.stringify([...ids]);
/** A way of working rather than something known: it goes with a run's role, wherever it works (kernel/agent/run/lessons.ts). */
export const isLesson = (m: Row) => m.kind === "preference" || m.kind === "experience" && !!m.agent;
export const hasTable = async (db: Db, name: string) => !!await one(db, "select 1 from sqlite_schema where type = 'table' and name = ?", name);
/** A table's rows for a list of values; none when an older source has no such table. */
async function rowsIn(db: Db, table: string, column: string, ids: Iterable<string>, columns = "*"): Promise<Row[]> {
  return await hasTable(db, table) ? await all<Row>(db, `select ${columns} from ${table} where ${column} in (select value from json_each(?))`, list(ids)) : [];
}

/** `src:` ids that may name a copy merged into another material. */
async function canonical(db: Db, ids: Set<string>) {
  const kept = new Map((await rowsIn(db, "source_aliases", "alias_id", ids)).map((r) => [String(r.alias_id), String(r.source_id)]));
  return new Set([...ids].map((id) => kept.get(id) ?? id));
}

/** The spaces this account reads: with the owner's role all but others' personal ones, else its own, those it is a member of and what lies under them. */
async function readableSpaces(db: Db, user: string, own: boolean, library: string | undefined) {
  const spaces = await all<Row>(db, "select * from spaces"), member = new Set((await rowsIn(db, "space_members", "user_id", [user])).map((r) => String(r.space_id)));
  if (library) member.add(library);
  const mine = (s: Row) => s.kind === "personal" && s.owner_id === user;
  return new Map(spaces.filter((s) => mine(s) || s.kind !== "personal" && (own || member.has(String(s.id)) || member.has(String(s.parent_id)))).map((s) => [String(s.id), s]));
}

export async function reachOf(db: Db, home: string, scope: WorldScope, library: string | undefined, at: string): Promise<Reach> {
  const account = await one<{ role: string }>(db, "select role from users where id = ?", scope.user);
  if (!account) throw new Error(`来源里没有这个账号：${scope.user}`);
  const own = account.role === "owner", readable = await readableSpaces(db, scope.user, own, library);
  const refused = scope.spaces.filter((id) => !readable.has(id));
  if (refused.length) throw new Error(`来源里没有这个空间，或 ${scope.user} 看不到：${refused.join("、")}`);

  const why = new Map<string, Manifest["spaces"][number]["why"]>(scope.spaces.map((id) => [id, "asked"]));
  const near = await seqFlatMap(scope.spaces, async (id) => [
    String(readable.get(id)!.parent_id ?? ""),
    ...[...readable.values()].filter((s) => s.parent_id === id).map((s) => String(s.id)),
    ...(await all<Row>(db, "select space_a, space_b from space_relations where status = 'active' and (space_a = ? or space_b = ?)", id, id)).map((r) => String(r.space_a === id ? r.space_b : r.space_a)),
  ]);
  // A working copy of a repository is made for one piece of work and is not knowledge.
  for (const id of near) if (!why.has(id) && readable.has(id) && readable.get(id)!.kind !== "worktree") why.set(id, "related");
  const whole = new Set(why.keys());

  const viewers = own ? null : new Set((await rowsIn(db, "source_viewers", "user_id", [scope.user])).map((r) => String(r.source_id)));
  const allowed = own ? null : new Set((await rowsIn(db, "source_access", "user_id", [scope.user])).filter((r) => r.allowed === 1).map((r) => String(r.source_id)));
  /** The rules of kernel/identity/visibility.ts, for a row that says who it is for. */
  const seen = (r: Row) => {
    const space = readable.get(String(r.space_id));
    if (!space) return false;
    if (r.visibility === "private") return space.kind === "personal" && space.owner_id === scope.user;
    if (own) return true;
    if (r.visibility === "restricted") return viewers!.has(String(r.id));
    const asks = r.visibility === "lark-access" || !!json<{ larkAccess?: boolean }>(space.settings as string, {}).larkAccess;
    return !asks || r.kind !== "doc" || allowed!.has(String(r.id));
  };

  // Every column but the text, which is read again as it is written out.
  const columns = (await all<{ name: string }>(db, "select name from pragma_table_info('sources')")).map((c) => c.name).filter((c) => c !== "text").map((c) => `"${c}"`).join(", ");
  const found = new Map<string, Row>();
  const take = (rows: Row[]) => { for (const r of rows) if (r.deleted_at === null && seen(r)) found.set(String(r.id), r); };
  take(await rowsIn(db, "sources", "space_id", whole, columns));

  const sliced = !!(scope.nodes?.length || scope.chats?.length || scope.sources?.length);
  if (sliced) {
    const chosen = await slice(db, scope, found);
    for (const id of [...found.keys()]) if (!chosen.has(id)) found.delete(id);
  }
  /** Of a slice, only what rests on it: a page or memory whose sources are elsewhere would cite what is not there. */
  const within = (ids: string[], bare: boolean) => !sliced || (ids.length ? ids.every((id) => found.has(id)) : bare);

  const memories = new Map((await rowsIn(db, "memories", "space_id", whole)).filter(seen).map((m) => [String(m.id), m]));
  const kept = new Set((await seqFilter([...memories.values()], async (m) => within([...await canonical(db, new Set(sourcesIn(refsOf(m.source_refs))))], true))).map((m) => String(m.id)));
  // What a run is told along with its role wherever it works: this account's preferences, and what each role and profile
  // has learnt. In a slice too, like the roles themselves.
  for (const m of (await rowsIn(db, "memories", "space_id", readable.keys())).filter(seen)) {
    const own = readable.get(String(m.space_id))!, at = String(m.space_id);
    if (!isLesson(m) || m.kind === "preference" && (own.kind !== "personal" || (m.user_id ?? "owner") !== scope.user)) continue;
    memories.set(String(m.id), m);
    kept.add(String(m.id));
    if (!why.has(at)) why.set(at, "cited");
  }
  // A version chain goes whole or a correction points at nothing.
  for (let more = true; more;) {
    more = false;
    for (const id of kept) for (const other of [memories.get(id)!.supersedes, memories.get(id)!.superseded_by])
      if (typeof other === "string" && memories.has(other) && !kept.has(other)) { kept.add(other); more = true; }
  }

  const cites = new Map<string, Set<string>>();
  const pages = new Set((await rowsIn(db, "pages", "space_id", whole, "*")).filter(seen).map((p) => String(p.id)));
  for (const c of await rowsIn(db, "page_cites", "page_id", pages)) cites.set(String(c.page_id), (cites.get(String(c.page_id)) ?? new Set()).add(String(c.source_id)));
  for (const id of [...pages]) if (!within([...cites.get(id) ?? []], false)) pages.delete(id);

  if (!sliced) {
    // What the asked-for spaces' pages, memories and nominations rest on in a space that is not here: the material alone.
    const asked = new Set(scope.spaces), out = new Set<string>();
    for (const id of pages) if (asked.has(id.slice(0, id.indexOf("/")))) for (const s of cites.get(id) ?? []) out.add(s);
    for (const id of kept) if (asked.has(String(memories.get(id)!.space_id))) for (const s of sourcesIn(refsOf(memories.get(id)!.source_refs))) out.add(s);
    for (const n of await rowsIn(db, "distill_nominations", "space_id", asked, "refs")) for (const s of sourcesIn(refsOf(n.refs))) out.add(s);
    take(await rowsIn(db, "sources", "id", [...await canonical(db, out)].filter((id) => !found.has(id)), columns));
  }
  for (const r of found.values()) if (!why.has(String(r.space_id))) why.set(String(r.space_id), "cited");

  const meta = [...found.values()].map((r) => ({ id: String(r.id), kind: r.kind, uri: String(r.uri), meta: json<{ chatId?: unknown; wikiSpaceId?: unknown }>(r.meta as string, {}) }));
  const chats = new Set(meta.flatMap((s) => (s.kind !== "chat" ? [] : typeof s.meta.chatId === "string" ? s.meta.chatId : /^lark:(oc_[\w-]+)/.exec(s.uri)?.[1] ?? [])));
  const bases = new Set(meta.flatMap((s) => (typeof s.meta.wikiSpaceId === "string" ? s.meta.wikiSpaceId : [])));
  for (const n of await rowsIn(db, "wiki_nodes", "source_id", found.keys())) if (typeof n.wiki_space_id === "string") bases.add(n.wiki_space_id);
  const spaces = [...why].map(([id, w]) => ({ id, name: String(readable.get(id)!.name), kind: String(readable.get(id)!.kind), why: w, row: readable.get(id)! }));
  const wanted = Object.fromEntries(POINTED.map((k) => [k, new Set<string>()])) as Reach["wanted"];
  for (const m of await rowsIn(db, "item_materials", "ref", found.keys(), "item_id, kind")) if (m.kind === "source") wanted.items.add(String(m.item_id));
  return {
    user: scope.user, sliced, spaces, whole, sources: new Set(found.keys()), memories: kept, pages: new Set([...pages].filter((id) => pageFileIn(home, id))), chats, bases,
    since: new Date(Date.parse(at) - 30 * 86400_000).toISOString(), wanted, taken: { sourceRefs: new Set(), runs: new Set(), items: new Set(), jobs: new Set() },
  };
}

/** A page is its file: a row without one is an index of what is gone. */
const pageFileIn = (home: string, id: string) => existsSync(join(home, "library", id.slice(0, id.indexOf("/")), "wiki", `${id.slice(id.indexOf("/") + 1)}.md`));

/** The materials chosen by directory, chat or id, and what they cite or link to, among those that may come. */
async function slice(db: Db, scope: WorldScope, found: Map<string, Row>) {
  const nodes = new Set(scope.nodes?.map((n) => n.replace(/^wn:/, "")) ?? []);
  if (nodes.size) {
    const under = new Map<string, string[]>();
    for (const n of await all<{ token: string; parent_token: string }>(db, "select token, parent_token from wiki_nodes where parent_token is not null")) under.set(n.parent_token, [...under.get(n.parent_token) ?? [], n.token]);
    // A set read while it grows gives what is added too: the whole tree under each.
    for (const token of nodes) for (const child of under.get(token) ?? []) nodes.add(child);
  }
  const chats = new Set(scope.chats), ids = new Set(scope.sources), chosen = new Set<string>();
  const inNodes = new Set((await rowsIn(db, "wiki_nodes", "token", nodes)).map((n) => String(n.source_id)));
  /** A Feishu document by each of the tokens its links go by. */
  const byToken = new Map<string, string>();
  for (const [id, r] of found) {
    const m = json<Record<string, unknown>>(r.meta as string, {});
    for (const t of [m.token, m.documentId, m.wikiNodeToken]) if (typeof t === "string") byToken.set(t, id);
    if (ids.has(id) || inNodes.has(id) || nodes.has(String(m.wikiNodeToken)) || r.kind === "chat" && (chats.has(String(m.chatId)) || chats.has(/^lark:(oc_[\w-]+)/.exec(String(r.uri))?.[1] ?? ""))) chosen.add(id);
  }
  const lost = [...ids].filter((id) => !found.has(id));
  if (lost.length) throw new Error(`范围内没有这些材料：${lost.join("、")}`);
  if (!chosen.size) throw new Error("按这些目录、群和材料切不出任何内容");
  const cited = new Set<string>();
  for (const id of chosen) {
    const { text } = (await one<{ text: string }>(db, "select text from sources where id = ?", id))!;
    for (const m of text.matchAll(/\bsrc:([A-Za-z0-9_-]+)/g)) cited.add(m[1]);
    for (const t of docTokens(text)) if (byToken.has(t)) cited.add(byToken.get(t)!);
  }
  for (const id of await canonical(db, cited)) if (found.has(id)) chosen.add(id);
  return chosen;
}

/** The files of a space that are its knowledge. A run's own scratch and settings lie beside them and stay behind. */
const SPACE_FILES = new Set(["SPACE.md", "log.md", "wiki", "sections"]);
/** What the runs are told by, shared by every space. */
export const SHARED = ["_roles", "_skills", "_agents", "_answers", "_flows"];

/** Which skills are put together or switched off (context/skills/skill-groups.ts): without it a run is told of every one. */
const SHARED_FILES = ["skill-groups.json"];

/** The library's files that go in, as paths with forward slashes under `library/`. */
export function* libraryPaths(home: string, r: Reach): Generator<string> {
  const root = join(home, "library");
  const walk = function* (dir: string): Generator<string> {
    if (!existsSync(join(root, dir))) return;
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      if (e.isDirectory()) yield* walk(`${dir}/${e.name}`);
      else if (e.isFile()) yield `${dir}/${e.name}`;
    }
  };
  for (const space of r.whole) for (const name of SPACE_FILES) {
    if (name.endsWith(".md")) { if (existsSync(join(root, space, name))) yield `${space}/${name}`; continue; }
    for (const path of walk(`${space}/${name}`)) if (name !== "wiki" || !path.endsWith(".md") || r.pages.has(`${space}/${path.slice(space.length + 6, -3)}`)) yield path;
  }
  for (const dir of SHARED) yield* walk(dir);
  for (const name of SHARED_FILES) if (existsSync(join(root, name))) yield name;
}
export const readLibrary = (home: string, path: string) => readFileSync(join(home, "library", path));
