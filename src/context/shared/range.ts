import type { App } from "../../core/app.ts";
import { all, one, run, tx } from "../../core/db.ts";
import { HttpError, json, now } from "../../core/util.ts";
import { audit } from "../../kernel/identity/permissions.ts";
import { namedIn, privatelyHeld, type PrivateKind } from "../../kernel/identity/visibility/private.ts";
import { commitLibrary } from "../../core/git.ts";
import { canonicalSourceId } from "../sources/links/duplicates.ts";
import { pageRefs, readPage, savePageEdit } from "../wiki/pages/storage.ts";
import { proposalOrigins } from "../../kernel/proposals/origins.ts";
import { readProposal } from "../../kernel/proposals/repository.ts";
import { decideProposal } from "../../kernel/proposals/service.ts";
import type { Proposal } from "../../kernel/proposals/types.ts";

/**
 * Setting “跟着我 / 仅私下” on something in one's own personal space (docs/v2/context/capture-privacy.md 第 2 节; who
 * reads what is kernel/identity/visibility/private.ts). A chat goes as a whole: the months put aside and what was sent
 * in it too. What was written only from what changed follows; what the person set by hand (`visibility_by`) stays.
 */
export type Range = "mine" | "private";
export type RangeChange = { range: Range; sources: number; memories: number; pages: number; items: number;
  /** Written from this and from something else: left as they are. */ mixed: number; /** Shares to other spaces taken back. */ unshared: number };

const TABLES = { source: "sources", memory: "memories", page: "pages", item: "items" } as const;
const stored = (range: Range) => (range === "private" ? "private" : "space");

export function setRange(app: App, userId: string, kind: PrivateKind, wanted: string, range: Range): RangeChange {
  const id = kind === "source" ? canonicalSourceId(app, wanted) : wanted;
  const row = one<{ space_id: string; owner: string | null }>(app.db, `select t.space_id, p.owner_id owner from ${TABLES[kind]} t
    left join spaces p on p.id = t.space_id and p.kind = 'personal' where t.id = ?`, id);
  if (!row || row.owner !== userId) throw new HttpError(403, "只有自己个人空间里的内容能改这一项，由空间的主人改");
  if (kind === "memory" && range === "private" && one(app.db, "select 1 from memories where id = ? and kind = 'preference'", id))
    throw new HttpError(400, "偏好和做事习惯说的是你想要什么，一直跟着你，不能设成仅私下");
  const change: RangeChange = { range, sources: 0, memories: 0, pages: 0, items: 0, mixed: 0, unshared: 0 };
  let edited: string[] = [];
  tx(app.db, () => {
    const moved = { sources: new Set<string>(), memories: new Set<string>() };
    if (kind === "source") {
      for (const s of sourceFamily(app, id, row.space_id)) {
        if (s.id !== id && s.byHand && !s.chat) continue;
        mark(app, "sources", s.id, range, s.chat || s.id === id ? userId : null);
        moved.sources.add(s.id);
      }
      change.sources = moved.sources.size;
      if (range === "private") {
        change.unshared = unshare(app, [...moved.sources], userId);
        // Nor does it wait to be judged for a team space (sources/intake/archive.ts).
        for (const s of moved.sources) run(app.db, "update source_routes set pending = 0 where source_id = ? and pending = 1", s);
      }
    } else if (kind === "memory") {
      for (const m of versionsOf(app, id)) mark(app, "memories", m, range, userId), moved.memories.add(m);
      change.memories = 1;
    } else if (kind === "page") edited.push(id);
    else {
      mark(app, "items", id, range, userId);
      change.items = 1;
    }
    if (moved.sources.size || moved.memories.size) edited = follow(app, row.space_id, moved, range, change);
  });
  for (const page of edited) markPage(app, row.space_id, page, range, kind === "page" ? userId : null);
  change.pages = edited.length;
  if (edited.length) commitLibrary(app.libraryDir, `user: 改 ${edited.length} 页的范围`);
  audit(app, userId, range === "private" ? "range.private" : "range.mine", `${kind}:${id}`, { ...change });
  app.emit({ type: "changed", entity: kind, id, spaceId: row.space_id });
  return change;
}

function mark(app: App, table: "sources" | "memories" | "items", id: string, range: Range, by: string | null) {
  run(app.db, `update ${table} set visibility = ?, visibility_by = ?, visibility_at = ? where id = ?`, stored(range), by, now(), id);
  // What syncs this space with another server (kernel/peers/federation.ts) takes it down there, or brings it back.
  if (table !== "items") run(app.db, `insert into change_log(entity, entity_id, space_id, op, at) select ?, id, space_id, 'upsert', ? from ${table} where id = ?`, table === "sources" ? "source" : "memory", now(), id);
}

/** A page's range travels in its file, like its former paths. */
function markPage(app: App, spaceId: string, id: string, range: Range, by: string | null) {
  const page = readPage(app, spaceId, id.slice(spaceId.length + 1));
  const { visibility: _, visibility_by: __, ...meta } = page.meta;
  savePageEdit(app, spaceId, page.slug, { ...meta, ...(range === "private" ? { visibility: "private" } : {}), ...(by ? { visibility_by: by } : {}) }, page.body);
}

/** The source itself; for a chat, its other months here and the files sent in it (`<address>@<month>`, `<address>/…`). */
export function sourceFamily(app: App, id: string, spaceId: string) {
  const self = one<{ uri: string; kind: string }>(app.db, "select uri, kind from sources where id = ?", id)!;
  if (self.kind !== "chat") return [{ id, chat: false, byHand: true }];
  const base = self.uri.replace(/[@/].*$/, "");
  return all<{ id: string; kind: string; by: string | null }>(app.db, `select id, kind, visibility_by "by" from sources where space_id = ? and deleted_at is null
    and (uri = ? or uri >= ? and uri < ? or uri > ? and uri < ?)`, spaceId, base, `${base}@`, `${base}A`, `${base}/`, `${base}0`)
    .map(s => ({ id: s.id, chat: s.kind === "chat", byHand: !!s.by }));
}

/** A memory with its earlier and later versions: they say the same thing. */
function versionsOf(app: App, id: string) {
  return all<{ id: string }>(app.db, `with recursive chain(id) as (values(?) union
    select m.id from memories m join chain c on m.supersedes = c.id or m.superseded_by = c.id) select id from chain`, id).map(r => r.id);
}

function unshare(app: App, ids: string[], by: string) {
  return ids.reduce((n, id) => n + Number(run(app.db, `update source_entries set revoked_at = ?, revoked_by = ?, revoke_reason = '原件改成了仅私下' where revoked_at is null
    and (source_id = ? or source_id in (select alias_id from source_aliases where source_id = ?))`, now(), by, id, id).changes), 0);
}

/**
 * What was written from what changed, in the same space: memories first, then the pages and items citing either.
 * Turned 仅私下 only when it rests on nothing else; back to 跟着我 once nothing it cites is 仅私下 any more.
 */
function follow(app: App, spaceId: string, moved: { sources: Set<string>; memories: Set<string> }, range: Range, change: RangeChange): string[] {
  const follows = (refs: string[]): boolean => {
    const { sources, memories } = namedIn(refs);
    const ids = sources.map(s => canonicalSourceId(app, s));
    if (!ids.some(s => moved.sources.has(s)) && !memories.some(m => moved.memories.has(m))) return false;
    const rests = range === "private" ? ids.some(s => !moved.sources.has(s)) || memories.some(m => !moved.memories.has(m))
      : privatelyHeld(app, "source", ids).size > 0 || privatelyHeld(app, "memory", memories).size > 0;
    if (rests) change.mixed++;
    return !rests;
  };
  type Row = { id: string; refs: string };
  const other = range === "private" ? "space" : "private";
  const rows = (table: "memories" | "items", more = "") => all<Row>(app.db, `select id, source_refs refs from ${table}
    where space_id = ? and visibility = ? and visibility_by is null and source_refs <> '[]' ${more}`, spaceId, other);
  for (const m of rows("memories", "and kind <> 'preference'")) if (follows(json<string[]>(m.refs, []))) {
    mark(app, "memories", m.id, range, null);
    moved.memories.add(m.id);
    change.memories++;
  }
  for (const i of rows("items")) if (follows(json<string[]>(i.refs, []))) {
    mark(app, "items", i.id, range, null);
    change.items++;
  }
  return all<{ id: string; body: string }>(app.db, "select id, body from pages where space_id = ? and visibility = ? and visibility_by is null", spaceId, other)
    .filter(p => follows(pageRefs(p.body))).map(p => p.id);
}


/**
 * `setRange` as the person asks for it: a proposal of theirs waiting to be decided that takes from what just became
 * 仅私下 is withdrawn too, nobody having confirmed it for that (kernel/proposals/service.ts asks before one is made).
 */
export async function changeRange(app: App, userId: string, kind: PrivateKind, id: string, range: Range): Promise<RangeChange & { withdrawn: number }> {
  const waiting = range === "private" ? pendingOf(app, userId).filter(p => !takesPrivate(app, p)) : [];
  const change = setRange(app, userId, kind, id, range);
  const taken = waiting.filter(p => takesPrivate(app, p));
  for (const p of taken) await decideProposal(app, { userId, runId: null }, p.ref, { action: "withdraw", version: p.version });
  return { ...change, withdrawn: taken.length };
}

const takesPrivate = (app: App, p: Proposal) => proposalOrigins(app, p).some(o => o.private);
const pendingOf = (app: App, userId: string) => all<{ kind: string; id: string }>(app.db, "select kind, id from proposals where state = 'pending'")
  .flatMap(ref => readProposal(app.db, ref) ?? []).filter(p => p.from.level === "personal" && p.from.userId === userId);
