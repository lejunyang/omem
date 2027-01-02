import { seqFilter, seqFlatMap, seqMap } from "../../../core/seq.ts";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { git } from "../../../core/git.ts";
import { json, now } from "../../../core/util.ts";
import { addressOf } from "../../shared/addresses/address.ts";
import { changed, citationOf, hrefStart, markdownLinks, type Change } from "../../shared/addresses/markdown.ts";
import { indexItems } from "../../search/rows/store.ts";
import { awaitsRewrite } from "../../shared/erased.ts";
import { APPEND_ONLY, hashOf, locate, passageOf, quoteOf } from "./anchor.ts";

/**
 * Resolve merged references together, following the last of up to five indexed merge steps (duplicates.ts keeps the
 * aliases). Here and not there: importing duplicates.ts would pull search into every module that anchors (items,
 * threads), closing an import cycle. sources/shared/cites.ts uses it for the same reason.
 */
export async function aliasTargets(app: App, ids: readonly string[]) {
  const rows = await all<{ original: string; target: string }>(app.db, `with recursive chain(original,target,depth) as (
    select alias_id,source_id,1 from source_aliases where alias_id in (select value from json_each(?))
    union all select c.original,a.source_id,c.depth+1 from chain c
      join source_aliases a on a.alias_id=c.target where c.depth<5
  ) select original,target from chain order by depth`, JSON.stringify(ids));
  return new Map(rows.map(row => [row.original, row.target]));
}

/** The id to use for a source reference: its merge target when it was merged, else itself. */
export const canonicalSourceId = async (app: App, id: string) => (await aliasTargets(app, [id])).get(id) ?? id;

/**
 * Citation anchors (docs/v2/context/cite-anchors.md): every line range a material cites is recorded with
 * the passage it pointed at, so that when the source changes the citation can be followed: the passage
 * still there (`same`), moved (`cur_start` / `cur_end`), changed (not found any more) or gone (the
 * source deleted). The material's own text is never rewritten; readers translate it (`citeText`).
 *
 * Materials ("holders") come in two classes. Current ones say how things are now (Wiki pages,
 * memories, profile facts): only the passage's hash is kept, they are re-checked when it changes.
 * Records say how things were (a design's versions, review findings, findings of a chat): they keep
 * the passage as cited, as text (first 8 KB) or, for code when the owner chose `citations.codeSnapshot:
 * "git"`, as the commit it was read from, pinned by a ref so Git keeps it.
 *
 * Chats and other append-only sources are not anchored (their lines never move), nor whole-source
 * citations without lines. Only sources that have anchors pay anything when they change.
 */

export type CiteState = "same" | "moved" | "changed" | "gone";
export type HolderClass = "current" | "record";
export type Anchor = {
  holder: string; source_id: string; line_start: number; line_end: number; space_id: string | null;
  quote: string; quote_hash: string; version: string | null; snapshot: string | null; truncated: number;
  cur_start: number | null; cur_end: number | null; state: CiteState; checked_at: string; created_at: string;
  /** Made by the backfill (cite-backfill.ts), not when the material was saved: `backfill` (the passage as it is now),
   * `git-backfill` (the passage at the commit of the material's time), `git-repair` (a dead citation read back from Git). */
  origin?: string | null;
};

/** The longest passage kept as text for one citation; longer ones keep their beginning and are marked truncated. */
export const SNAPSHOT_BYTES = 8192;

type Held = { text: string; spaceId?: string | null };
type HolderKind = { class: HolderClass; /** Wiki pages cite with Markdown links whose target may be a path. */ pageRefs?: boolean; read: (app: App, id: string) => Held | null | Promise<Held | null> };

const lines = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join("\n");

/** Each kind of material: its prefix in `holder`, its class and how its text is read. */
export const HOLDERS: Record<string, HolderKind> = {
  page: {
    class: "current", pageRefs: true,
    read: async (app, id) => {
      const r = await one<{ body: string; space_id: string }>(app.db, "select body, space_id from pages where id = ?", id);
      return r ? { text: r.body, spaceId: r.space_id } : null;
    },
  },
  mem: {
    class: "current",
    read: async (app, id) => {
      const r = await one<{ content: string; source_refs: string; space_id: string }>(app.db, "select content, source_refs, space_id from memories where id = ?", id);
      return r ? { text: lines(r.content, ...json<string[]>(r.source_refs, [])), spaceId: r.space_id } : null;
    },
  },
  pf: {
    class: "current",
    read: async (app, id) => {
      const r = await one<{ text: string; refs: string }>(app.db, "select text, refs from profile_facts where id = ?", id);
      return r ? { text: lines(r.text, ...json<string[]>(r.refs, [])) } : null;
    },
  },
  /** `design:<id>@<revision>`: one version of a design. */
  design: {
    class: "record",
    read: async (app, id) => {
      const at = id.lastIndexOf("@");
      const r = at > 0 ? await one<{ body: string }>(app.db, "select body from design_revisions where design_id = ? and revision = ?", id.slice(0, at), Number(id.slice(at + 1))) : null;
      return r ? { text: r.body } : null;
    },
  },
  /** `finding:<sync_key>`: a review finding (its integer id is local to a device). */
  finding: {
    class: "record",
    read: async (app, key) => {
      const r = await one<{ title: string; detail: string; suggestion: string; evidence: string }>(app.db, "select title, detail, suggestion, evidence from review_findings where sync_key = ?", key);
      return r ? { text: lines(r.title, r.detail, r.suggestion, ...json<string[]>(r.evidence, [])) } : null;
    },
  },
  sf: {
    class: "record",
    read: async (app, id) => {
      const r = await one<{ summary: string; refs: string }>(app.db, "select summary, refs from source_findings where id = ?", id);
      return r ? { text: lines(r.summary, ...json<string[]>(r.refs, [])) } : null;
    },
  },
  /** `msg:<id>`: an answer (an assistant message), as it was delivered. */
  msg: {
    class: "record",
    read: async (app, id) => {
      const r = await one<{ text: string }>(app.db, "select text from messages where id = ? and role = 'assistant'", id);
      return r ? { text: r.text } : null;
    },
  },
  /** `item-event:<sync_key>`: an entry of an item's timeline (its integer id is local to a device). */
  "item-event": {
    class: "record",
    read: async (app, key) => {
      const r = await one<{ text: string; source_refs: string }>(app.db, "select text, source_refs from item_events where sync_key = ?", key);
      return r ? { text: lines(r.text, ...json<string[]>(r.source_refs, [])) } : null;
    },
  },
};

function holderOf(holder: string) {
  const i = holder.indexOf(":");
  const kind = i > 0 ? HOLDERS[holder.slice(0, i)] : undefined;
  return kind ? { kind, id: holder.slice(i + 1) } : null;
}

export const holderClass = (holder: string): HolderClass | null => holderOf(holder)?.kind.class ?? null;

/** The holder of a review finding by its (local) id. */
export async function findingHolder(app: App, id: number): Promise<string | null> {
  const r = await one<{ sync_key: string }>(app.db, "select sync_key from review_findings where id = ?", id);
  return r?.sync_key ? `finding:${r.sync_key}` : null;
}

/**
 * Anchor an item timeline entry just written (or whose text or refs changed), by its (local) id;
 * nothing to do when it cites nothing. Like anchorHolder it never throws.
 */
export async function anchorItemEvent(app: App, id: number | bigint): Promise<number> {
  try {
    const r = await one<{ sync_key: string; text: string; source_refs: string }>(app.db, "select sync_key, text, source_refs from item_events where id = ?", Number(id));
    return r?.sync_key && (r.text.includes("src:") || r.source_refs.includes("src:")) ? await anchorHolder(app, `item-event:${r.sync_key}`) : 0;
  } catch (e) {
    console.warn(`[omem] 没记下事项时间线 ${id} 的引用锚：${(e as Error).message}`);
    return 0;
  }
}

/** Anchor an answer just stored (an assistant message); with its `text` at hand, nothing is read when it cites nothing. */
export const anchorAnswer = async (app: App, id: string, text?: string) => (text === undefined || text.includes("src:") ? await anchorHolder(app, `msg:${id}`) : 0);

// ------------------------------------------------------------------ citations in a text

type Cite = { ref: string; a: number; b: number; /** where `#L…` starts and ends */ at: number; end: number; /** where a note goes (after a Markdown link's `)`) */ noteAt: number };

const ID_CITE = /(?<![\w/])src:([A-Za-z0-9_-]+)#L(\d+)(?:-L?(\d+))?/g;

function scan(text: string, page: boolean): Cite[] {
  const out: Cite[] = [];
  if (page) {
    for (const link of markdownLinks(text)) {
      const c = citationOf(link);
      if (!c?.lineStart || !c.lineEnd || c.lineEnd < c.lineStart || !Number.isSafeInteger(c.lineEnd)) continue;
      // Only replace the fragment. A title, an angle bracket or even another #L in the label stays intact.
      const start = hrefStart(link);
      out.push({ ref: c.ref, a: c.lineStart, b: c.lineEnd, at: start + link.href.indexOf("#"),
        end: start + link.href.length, noteAt: link.end });
    }
    return out;
  }
  for (const m of text.matchAll(ID_CITE)) {
    const a = Number(m[2]), b = Number(m[3] ?? m[2]);
    if (a < 1 || b < a) continue;
    const at = m.index + m[0].indexOf("#L");
    const end = m.index + m[0].length;
    const link = text[end] === ")" && text.slice(m.index - 2, m.index) === "](";
    out.push({ ref: m[1], a, b, at, end, noteAt: link ? end + 1 : end });
  }
  return out;
}

/**
 * The original a share entry (sources/shared/) cites: its lines are the original's, so the anchor follows
 * the original. Only where the passage is; who may read it is the entry's, judged where it is read.
 */
async function entryOriginal(app: App, ref: string, space?: string) {
  const e = await one<{ source_id: string; space_id: string }>(app.db, "select source_id, space_id from source_entries where id = ?", ref);
  if (space && e?.space_id !== space) return;
  return e ? await one<{ id: string }>(app.db, "select id from sources where id = ?", await canonicalSourceId(app, e.source_id)) : undefined;
}

/** A cited reference as a source id: an id (a merged copy's gives the one kept), a share entry's original, else, in a page, a path in its space. */
function resolver(app: App, page: boolean, spaceId?: string | null) {
  const resolve = async (ref: string) => {
    let key = ref, space: string | undefined;
    if (page && ref.startsWith("omem:")) {
      const address = addressOf(ref);
      if (!address) return null;
      const { sourceAt } = await import("../../shared/addresses/source.ts");
      const bound = await sourceAt(app, address);
      if (!bound) return null;
      key = bound;
      space = address.space;
    }
    const id = await canonicalSourceId(app, key);
    const direct = await one<{ id: string; space_id: string }>(app.db, "select id, space_id from sources where id = ?", id);
    if (direct) return space && direct.space_id !== space ? null : direct.id;
    // Only legacy paths may fall back to a URI. An absolute address stays in its space even after a move.
    const path = page && !space;
    const r = await entryOriginal(app, key, space)
      ?? (path && spaceId ? await one<{ id: string }>(app.db, "select id from sources where space_id = ? and uri = ?", spaceId, ref) : undefined)
      ?? (path ? await one<{ id: string }>(app.db, "select id from sources where uri = ? order by updated_at desc", ref) : undefined);
    return r?.id ?? (await one(app.db, "select 1 from cite_anchors where source_id = ? limit 1", id) ? id : null);
  };
  const seen = new Map<string, string | null>();
  return async (ref: string) => {
    if (seen.has(ref)) return seen.get(ref)!;
    const out = await resolve(ref);
    seen.set(ref, out);
    return out;
  };
}

const keyOf = (sourceId: string, a: number, b: number) => `${sourceId}#${a}-${b}`;

// ------------------------------------------------------------------ writing

/** Git's id of a blob with this text (what `git rev-parse <commit>:<path>` gives when the file is exactly it). */
export const gitBlobId = (text: string) => {
  const buf = Buffer.from(text, "utf8");
  return createHash("sha1").update(`blob ${buf.length}\0`).update(buf).digest("hex");
};

type SourceRow = { id: string; space_id: string; kind: string; uri: string; text: string; meta: string; deleted_at: string | null };
export type CodeAt = { space: string; root: string; commit: string; path: string; verified: boolean };

/**
 * Where a code source's text came from in Git: a repository space's baseline (`codeIndexState.commit`,
 * verified when the text is the blob the sync read), a branch index's copy (`meta.commit`, not
 * verified here). A delegation's worktree copy has no commit to point at: null.
 */
async function codeAt(app: App, s: SourceRow): Promise<CodeAt | null> {
  const meta = json<{ blob?: string; commit?: string; worktree?: string; repo?: string }>(s.meta, {});
  const sp = await one<{ kind: string; root_path: string | null; settings: string }>(app.db, "select kind, root_path, settings from spaces where id = ?", s.space_id);
  if (!sp) return null;
  const settings = json<{ repo?: string; codeIndexState?: { commit?: string | null } }>(sp.settings, {});
  if (sp.kind === "worktree") {
    const repo = settings.repo ?? meta.repo;
    const root = repo ? (await one<{ root_path: string | null }>(app.db, "select root_path from spaces where id = ?", repo))?.root_path : null;
    return repo && root && meta.commit && !meta.worktree ? { space: repo, root, commit: meta.commit, path: s.uri, verified: false } : null;
  }
  const commit = settings.codeIndexState?.commit;
  if (!commit || !sp.root_path || (s.kind !== "code" && !meta.blob)) return null;
  return { space: s.space_id, root: sp.root_path, commit, path: s.uri, verified: !!meta.blob && meta.blob === gitBlobId(s.text) };
}

/** The space a citation of this source answers to (an index's copies: the repository it is over). */
async function anchorSpace(app: App, s: SourceRow) {
  const sp = await one<{ kind: string; settings: string }>(app.db, "select kind, settings from spaces where id = ?", s.space_id);
  return sp?.kind === "worktree" ? (json<{ repo?: string }>(sp.settings, {}).repo ?? s.space_id) : s.space_id;
}

/** Keep a commit from being collected: a ref of omem's own points at it. */
const pin = (root: string, commit: string) => git(root, ["update-ref", `refs/omem/cited/${commit}`, commit]).ok;

/** Pin the commit (so Git keeps it) once its file is checked to hold exactly the text cited. */
function pinned(c: CodeAt, text: string) {
  if (!existsSync(c.root)) return false;
  if (!c.verified) {
    const r = git(c.root, ["rev-parse", "--verify", "--quiet", `${c.commit}:./${c.path}`]);
    if (!r.ok || r.stdout.trim() !== gitBlobId(text)) return false;
  }
  return pin(c.root, c.commit);
}

function capped(passage: string) {
  const buf = Buffer.from(passage, "utf8");
  if (buf.length <= SNAPSHOT_BYTES) return { snapshot: passage, truncated: 0 };
  return { snapshot: buf.subarray(0, SNAPSHOT_BYTES).toString("utf8").replace(/�$/, ""), truncated: 1 };
}

/**
 * The backfill's way to the passage as it was when the material was written (cite-backfill.ts): the
 * text of a repository file at the commit of that time, or null when it cannot be read.
 */
export type AsOf = (code: CodeAt) => { commit: string; text: string } | null;
/** What became of one citation: anchored (where its passage is now; `old`: read at an older commit, `tried`: one was looked for), or why not. */
export type Added = { state: CiteState; start: number | null; end: number | null; tried: boolean; old: boolean };
export type Skipped = { skip: "missing" | "deleted" | "append-only" | "beyond" };

async function addAnchor(app: App, holder: string, cls: HolderClass, sourceId: string, a: number, b: number, opts: { backfill?: boolean; asOf?: AsOf } = {}): Promise<Added | Skipped> {
  const s = await one<SourceRow>(app.db, "select id, space_id, kind, uri, text, meta, deleted_at from sources where id = ?", sourceId);
  if (!s) return { skip: "missing" };
  if (s.deleted_at) return { skip: "deleted" };
  if (APPEND_ONLY.has(s.kind)) return { skip: "append-only" };
  const text = s.text.replace(/\r\n?/g, "\n");
  const code = await codeAt(app, s);
  // Backfill: a repository's own file is read at the commit of the material's time (an index's copies are not).
  const tried = !!(opts.asOf && code && code.space === s.space_id);
  const found = tried ? opts.asOf!(code!) : null;
  const oldText = found ? found.text.replace(/\r\n?/g, "\n") : null;
  const old = oldText !== null && b <= oldText.split("\n").length;
  if (!old && b > text.split("\n").length) return { skip: "beyond" };
  const passage = passageOf(old ? oldText! : text, a, b);
  const from = old ? found!.commit : code?.commit;
  let version = old || code?.verified ? `git:${from}:${code!.path}` : null;
  let kept: { snapshot: string | null; truncated: number } = { snapshot: null, truncated: 0 };
  if (cls === "record") {
    if (code && app.config.citations.codeSnapshot === "git" && (old ? existsSync(code.root) && pin(code.root, from!) : pinned(code, text))) version = `git:${from}:${code.path}`;
    else kept = capped(passage);
  }
  // A passage read at an older commit may have moved or changed since: placed in the text now.
  const p = old ? place({ holder, line_start: a, line_end: b, quote: quoteOf(passage), quote_hash: hashOf(passage), cur_start: null, state: "same" }, text) : { state: "same" as CiteState, start: a, end: b };
  const at = now();
  const origin = opts.backfill ? (old ? "git-backfill" : "backfill") : null;
  await run(app.db, `insert into cite_anchors(holder, source_id, line_start, line_end, space_id, quote, quote_hash, version, snapshot, truncated, cur_start, cur_end, state, checked_at, created_at, origin)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    holder, s.id, a, b, code?.space ?? await anchorSpace(app, s), quoteOf(passage), hashOf(passage), version, kept.snapshot, kept.truncated, p.start, p.end, p.state, at, at, origin);
  return { state: p.state, start: p.start, end: p.end, tried, old };
}

/**
 * Anchor the citations of one material, after it was written. Its rows are replaced, except those
 * whose citation is still in its text: they keep the passage as it was first cited. Returns how many
 * citations it has anchored.
 */
export async function anchorHolder(app: App, holder: string | null | undefined): Promise<number> {
  const h = holder ? holderOf(holder) : null;
  if (!holder || !h) return 0;
  try {
    const held = await h.kind.read(app, h.id);
    const resolve = resolver(app, !!h.kind.pageRefs, held?.spaceId);
    const want = new Map<string, { id: string; a: number; b: number }>();
    for (const c of held ? scan(held.text, !!h.kind.pageRefs) : []) {
      const id = await resolve(c.ref);
      if (id) want.set(keyOf(id, c.a, c.b), { id, a: c.a, b: c.b });
    }
    for (const r of await all<{ source_id: string; line_start: number; line_end: number }>(app.db, "select source_id, line_start, line_end from cite_anchors where holder = ?", holder))
      if (!want.delete(keyOf(r.source_id, r.line_start, r.line_end)))
        await run(app.db, "delete from cite_anchors where holder = ? and source_id = ? and line_start = ? and line_end = ?", holder, r.source_id, r.line_start, r.line_end);
    for (const c of want.values()) await addAnchor(app, holder, h.kind.class, c.id, c.a, c.b);
    return (await one<{ n: number }>(app.db, "select count(*) n from cite_anchors where holder = ?", holder))!.n;
  } catch (e) {
    // Anchoring is bookkeeping: the material itself is saved either way.
    console.warn(`[omem] 没记下 ${holder} 的引用锚：${(e as Error).message}`);
    return 0;
  }
}

/** One citation of a material the backfill went through: anchored (`added`), or why not (`skip`). `ref`: as written. */
export type Backfilled = { ref: string; sourceId: string; a: number; b: number } & (Added | Skipped);

/**
 * Anchor the citations of a material written before anchors existed (cite-backfill.ts, docs/v2/context/cite-anchors.md §7).
 * Nothing happens to a material that has anchors already (null): run again, it adds nothing twice. Code
 * citations are read at the commit `asOf` gives when it can, so a passage that moved or changed since
 * says so; anything else is anchored as it is now. A profile fact whose passage changed is marked stale
 * the way a source change would. Citations of sources not here any more come back as `missing`:
 * the caller may repair them from Git (addRepairedAnchor).
 */
export async function backfillHolder(app: App, holder: string, asOf?: AsOf): Promise<Backfilled[] | null> {
  const h = holderOf(holder);
  if (!h || await one(app.db, "select 1 from cite_anchors where holder = ?", holder)) return null;
  const held = await h.kind.read(app, h.id);
  if (!held) return null;
  const resolve = resolver(app, !!h.kind.pageRefs, held.spaceId);
  const out: Backfilled[] = [];
  const seen = new Set<string>();
  for (const c of scan(held.text, !!h.kind.pageRefs)) {
    const id = await resolve(c.ref) ?? await canonicalSourceId(app, c.ref);
    if (seen.has(keyOf(id, c.a, c.b))) continue;
    seen.add(keyOf(id, c.a, c.b));
    out.push({ ref: c.ref, sourceId: id, a: c.a, b: c.b, ...await addAnchor(app, holder, h.kind.class, id, c.a, c.b, { backfill: true, asOf }) });
  }
  if (out.some((o) => "state" in o && o.state === "changed")) await staleFacts(app, [holder], now());
  return out;
}

/**
 * A record's citation of a source that is gone, read back from Git (cite-backfill.ts): the file at
 * `commit` in repository space `space`. The passage is kept the way addAnchor keeps a record's (text,
 * or in git mode the commit pinned) and the anchor is `gone`, so the reader shows what was cited.
 */
export async function addRepairedAnchor(app: App, holder: string, sourceId: string, a: number, b: number, r: { space: string; root: string; commit: string; path: string; text: string }) {
  const text = r.text.replace(/\r\n?/g, "\n");
  if (b > text.split("\n").length || await one(app.db, "select 1 from cite_anchors where holder = ? and source_id = ? and line_start = ? and line_end = ?", holder, sourceId, a, b)) return false;
  const passage = passageOf(text, a, b);
  const kept = app.config.citations.codeSnapshot === "git" && pin(r.root, r.commit) ? { snapshot: null, truncated: 0 } : capped(passage);
  const at = now();
  await run(app.db, `insert into cite_anchors(holder, source_id, line_start, line_end, space_id, quote, quote_hash, version, snapshot, truncated, cur_start, cur_end, state, checked_at, created_at, origin)
    values(?,?,?,?,?,?,?,?,?,?,null,null,'gone',?,?,'git-repair')`,
    holder, sourceId, a, b, r.space, quoteOf(passage), hashOf(passage), `git:${r.commit}:${r.path}`, kept.snapshot, kept.truncated, at, at);
  return true;
}

/** A material that is gone (a page removed): its anchors go too. */
export async function dropHolder(app: App, holder: string) {
  await run(app.db, "delete from cite_anchors where holder = ?", holder);
}

/** The anchors of a review's findings, before the review is replaced by a resubmission. */
export async function dropReviewAnchors(app: App, codeRunId: string, round: number, check: string) {
  for (const r of await all<{ sync_key: string }>(app.db, "select f.sync_key from review_findings f join reviews v on v.id = f.review_id where v.code_run_id = ? and v.round = ? and v.check_name = ?", codeRunId, round, check))
    await dropHolder(app, `finding:${r.sync_key}`);
}

export const holderAnchors = (app: App, holder: string) => all<Anchor>(app.db, "select * from cite_anchors where holder = ?", holder);

/** A material that moved (a page to a new path): what it cited keeps the passages first cited. */
export async function inheritAnchors(app: App, holder: string, rows: Anchor[]) {
  for (const r of rows)
    await run(app.db, `update cite_anchors set quote = ?, quote_hash = ?, version = ?, snapshot = ?, truncated = ?, cur_start = ?, cur_end = ?, state = ?, checked_at = ?, created_at = ?, origin = ?
      where holder = ? and source_id = ? and line_start = ? and line_end = ?`,
      r.quote, r.quote_hash, r.version, r.snapshot, r.truncated, r.cur_start, r.cur_end, r.state, r.checked_at, r.created_at, r.origin ?? null, holder, r.source_id, r.line_start, r.line_end);
}

// ------------------------------------------------------------------ sources changing

type Placed = Pick<Anchor, "holder" | "line_start" | "line_end" | "quote" | "quote_hash" | "cur_start" | "state">;

function place(r: Placed, text: string) {
  const at = locate(text, { hash: r.quote_hash, quote: r.quote, len: r.line_end - r.line_start + 1, near: r.cur_start ?? r.line_start });
  const state: CiteState = !at ? "changed" : at.lineStart === r.line_start && at.lineEnd === r.line_end ? "same" : "moved";
  return { state, start: at?.lineStart ?? null, end: at?.lineEnd ?? null };
}

/**
 * Profile facts whose citation changed or went away no longer say how things are: they are marked
 * stale (read_profile leaves them out by default; the next profile pass cites them again or drops
 * them). Wiki pages and memories are followed up elsewhere (wiki/upkeep.ts, the memory review).
 */
async function staleFacts(app: App, holders: Iterable<string>, at: string) {
  const facts = [...new Set(holders)].flatMap(h => h.startsWith("pf:") ? [h.slice(3)] : []);
  for (const id of facts) await run(app.db, "update profile_facts set stale_at = ? where id = ? and stale_at is null and superseded_at is null", at, id);
  await indexItems(app, "profiles", facts);
}

/** A source's text changed (or it came back): each anchor looks for its passage in the new text. */
export async function relocateAnchors(app: App, sourceId: string, text: string) {
  const rows = await all<Placed>(app.db, "select holder, line_start, line_end, quote, quote_hash, cur_start, state from cite_anchors where source_id = ?", sourceId);
  if (!rows.length) return { moved: 0, changed: 0 };
  const at = now();
  let moved = 0, changed = 0;
  const lost: string[] = [];
  for (const r of rows) {
    const p = place(r, text);
    if (p.state === "moved") moved++;
    if (p.state === "changed") changed++, lost.push(r.holder);
    await run(app.db, "update cite_anchors set state = ?, cur_start = ?, cur_end = ?, checked_at = ? where holder = ? and source_id = ? and line_start = ? and line_end = ?",
      p.state, p.start, p.end, at, r.holder, sourceId, r.line_start, r.line_end);
  }
  await staleFacts(app, lost, at);
  return { moved, changed };
}

/** A source was deleted or purged: what cited it is told so, and keeps the passage it had. */
export async function goneAnchors(app: App, sourceId: string) {
  const at = now();
  const holders = (await all<{ holder: string }>(app.db, "select holder from cite_anchors where source_id = ? and state <> 'gone'", sourceId)).map((r) => r.holder);
  if (!holders.length) return;
  await run(app.db, "update cite_anchors set state = 'gone', cur_start = null, cur_end = null, checked_at = ? where source_id = ? and state <> 'gone'", at, sourceId);
  await staleFacts(app, holders, at);
}

/**
 * A current material was checked against its sources as they are now (a page confirmed, a memory
 * kept on review, a profile fact seen again) or rewritten: its citations whose passage had changed
 * are anchored again at the lines they name, so they read `same` until the passage changes again.
 * Gone ones stay gone (the source is not there to anchor to). Moved ones keep the passage first cited.
 */
export async function refreshAnchors(app: App, holder: string): Promise<number> {
  await run(app.db, "delete from cite_anchors where holder = ? and state = 'changed'", holder);
  return anchorHolder(app, holder);
}

/** A copy merged into another (sources/duplicates.ts): its anchors move to the copy kept and look for their passage there. */
export async function moveAnchors(app: App, dropId: string, keepId: string, keepText: string) {
  const rows = await all<Placed>(app.db, "select holder, line_start, line_end, quote, quote_hash, cur_start, state from cite_anchors where source_id = ?", dropId);
  const at = now();
  for (const r of rows) {
    if (await one(app.db, "select 1 from cite_anchors where holder = ? and source_id = ? and line_start = ? and line_end = ?", r.holder, keepId, r.line_start, r.line_end)) {
      await run(app.db, "delete from cite_anchors where holder = ? and source_id = ? and line_start = ? and line_end = ?", r.holder, dropId, r.line_start, r.line_end);
      continue;
    }
    const p = place(r, keepText);
    await run(app.db, "update cite_anchors set source_id = ?, state = ?, cur_start = ?, cur_end = ?, checked_at = ? where holder = ? and source_id = ? and line_start = ? and line_end = ?",
      keepId, p.state, p.start, p.end, at, r.holder, dropId, r.line_start, r.line_end);
    if (p.state === "changed") await staleFacts(app, [r.holder], at);
  }
  return rows.length;
}

// ------------------------------------------------------------------ reading

/** The passage as it was cited: the text kept, or the file at the commit it was read from. */
export async function citedPassage(app: App, r: Anchor): Promise<string | null> {
  if (r.snapshot !== null) return r.snapshot;
  const m = /^git:([0-9a-f]{7,64}):(.+)$/.exec(r.version ?? "");
  const root = m && r.space_id ? (await one<{ root_path: string | null }>(app.db, "select root_path from spaces where id = ?", r.space_id))?.root_path : null;
  if (!m || !root || !existsSync(root)) return null;
  const shown = git(root, ["show", `${m[1]}:./${m[2]}`]);
  return shown.ok ? passageOf(shown.stdout.replace(/\r\n?/g, "\n"), r.line_start, r.line_end) : null;
}

/** The anchors of one material's citations of a source (an old id of a merged copy finds the one kept); `from` / `to` pick the citation. */
export async function anchorsOf(app: App, holder: string, sourceRef: string, from?: number, to?: number): Promise<Anchor[]> {
  const ref = sourceRef.replace(/^src:/, "").replace(/#.*$/, "");
  const ids = [...new Set([ref, await canonicalSourceId(app, ref)])];
  const rows = await seqFlatMap(ids, (id) => all<Anchor>(app.db, "select * from cite_anchors where holder = ? and source_id = ? order by line_start, line_end", holder, id));
  if (from === undefined) return rows;
  const end = to ?? from;
  const exact = rows.filter((r) => r.line_start === from && r.line_end === end);
  return exact.length ? exact : rows.filter((r) => r.line_start <= end && r.line_end >= from);
}

/** What a reader is told about one citation (the web page's citation drawer). */
export async function citeView(app: App, r: Anchor) {
  return {
    holder: r.holder, class: holderClass(r.holder), state: r.state, lines: [r.line_start, r.line_end] as [number, number],
    current: r.state === "same" || r.state === "moved" ? [r.cur_start, r.cur_end] as [number | null, number | null] : null,
    version: r.version, snapshot: await citedPassage(app, r), truncated: !!r.truncated, quote: r.quote, checkedAt: r.checked_at,
  };
}

export type CiteCounts = { moved: number; changed: number; gone: number };

/**
 * How many of each material's citations moved, changed or are gone (a list's marks, docs/v2/context/cite-anchors.md §5),
 * counting only citations of spaces in `spaces` (null: every space). Materials with none are left out. One query.
 */
export async function anchorSummary(app: App, holders: string[], spaces: string[] | null): Promise<Record<string, CiteCounts>> {
  const want = [...new Set(holders)].filter(Boolean);
  if (!want.length || spaces?.length === 0) return {};
  const marks = (n: number) => Array(n).fill("?").join(",");
  const rows = await all<{ holder: string; state: CiteState; n: number }>(app.db,
    `select holder, state, count(*) as n from cite_anchors where holder in (${marks(want.length)}) and state in ('moved', 'changed', 'gone')${spaces ? ` and space_id in (${marks(spaces.length)})` : ""} group by holder, state`,
    ...want, ...(spaces ?? []));
  const out: Record<string, CiteCounts> = {};
  for (const r of rows) (out[r.holder] ??= { moved: 0, changed: 0, gone: 0 })[r.state as keyof CiteCounts] = r.n;
  return out;
}

/** One citation of a material that is not `same` any more, as the list mark's popover shows it. */
export type CiteListed = {
  sourceId: string; title: string | null; uri: string | null; lines: [number, number]; current: [number, number] | null;
  state: Exclude<CiteState, "same">; /** The passage as cited can be read (text kept, or a commit to read it from). */ kept: boolean;
};

/**
 * Which of a material's citations moved, changed or are gone (what the list mark stands for), counting only
 * citations of spaces in `spaces` (null: every space), as anchorSummary does. Title and path are null when the
 * source is gone. One static query.
 */
export async function holderCiteList(app: App, holder: string, spaces: string[] | null): Promise<CiteListed[]> {
  if (!holder || spaces?.length === 0) return [];
  const rows = await all<{ source_id: string; line_start: number; line_end: number; cur_start: number | null; cur_end: number | null; state: CiteState; kept: number; space_id: string | null; sid: string | null; title: string | null; uri: string | null; deleted_at: string | null }>(app.db,
    `select a.source_id, a.line_start, a.line_end, a.cur_start, a.cur_end, a.state, case when a.snapshot is not null or a.version is not null then 1 else 0 end as kept, a.space_id, s.id as sid, s.title, s.uri, s.deleted_at
       from cite_anchors a left join sources s on s.id = a.source_id
     where a.holder = ? and a.state in ('moved', 'changed', 'gone')
     order by a.source_id, a.line_start, a.line_end`,
    holder);
  // A material has a handful of citations: the spaces are checked here, keeping the query static.
  const allowed = spaces ? new Set(spaces) : null;
  return rows.filter((r) => !allowed || (r.space_id !== null && allowed.has(r.space_id))).map((r) => {
    const gone = r.sid === null || !!r.deleted_at;
    return {
      sourceId: r.source_id, title: gone ? null : r.title, uri: gone ? null : r.uri, lines: [r.line_start, r.line_end],
      current: r.state === "moved" && r.cur_start !== null && r.cur_end !== null ? [r.cur_start, r.cur_end] : null,
      state: r.state as CiteListed["state"], kept: !!r.kept,
    };
  });
}

const lineSpec = (a: number, b: number) => (a === b ? `#L${a}` : `#L${a}-L${b}`);

/**
 * A material's text as an agent reads it: citations of passages that moved point at their lines now;
 * those changed or gone are marked (材料已改 / 材料已删). The stored text is not changed.
 * `footer`: say once how to read what was cited (when there is something kept to read).
 */
export async function citeText(app: App, holder: string | null | undefined, text: string, opts: { footer?: boolean } = {}): Promise<string> {
  const t = await citeTranslate(app, holder, text);
  return t.flagged && t.kept && opts.footer !== false ? t.text + citedFooter(holder!) : t.text;
}

/** How an agent reads what a citation marked 材料已改 / 材料已删 pointed at (`holder`: the material, or a pattern such as `mem:<记忆 id>`). */
export const citedFooter = (holder: string) => `\n（标“材料已改 / 材料已删”的引用，引用时的内容用 read_source 读：source 填那个材料 id，as_cited="${holder}"）`;

/**
 * citeText without the footer, saying whether a citation was marked (`flagged`) and has its passage as cited
 * to read (`kept`): a tool listing several materials (search results) says once at its end how to read them.
 */
export async function citeTranslate(app: App, holder: string | null | undefined, text: string): Promise<{ text: string; flagged: boolean; kept: boolean }> {
  const { changes, ...t } = await citeChangesIn(app, holder, text);
  return { text: changed(text, changes), ...t };
}

/** What citeTranslate changes in the text, by where it is. */
export async function citeChangesIn(app: App, holder: string | null | undefined, text: string) {
  const changes: Change[] = [], out = { changes, flagged: false, kept: false };
  const h = holder ? holderOf(holder) : null;
  if (!holder || !h || (!text.includes("src:") && !(h.kind.pageRefs && text.includes("omem:")))) return out;
  const rows = await all<Anchor>(app.db, "select * from cite_anchors where holder = ? and state <> 'same'", holder);
  if (!rows.length) return out;
  const by = new Map(rows.map((r) => [keyOf(r.source_id, r.line_start, r.line_end), r]));
  const resolve = resolver(app, !!h.kind.pageRefs, h.kind.pageRefs ? h.id.slice(0, h.id.indexOf("/")) : null);
  for (const c of scan(text, !!h.kind.pageRefs)) {
    const id = await resolve(c.ref);
    const r = id ? by.get(keyOf(id, c.a, c.b)) : undefined;
    if (!r) continue;
    if (r.state === "moved" && r.cur_start !== null && r.cur_end !== null)
      changes.push({ at: c.at, end: c.end, text: lineSpec(r.cur_start, r.cur_end) });
    else if (r.state === "changed" || r.state === "gone") {
      changes.push({ at: c.noteAt, end: c.noteAt, text: r.state === "changed" ? "（材料已改）" : "（材料已删）" });
      out.flagged = true;
      out.kept ||= r.snapshot !== null || r.version !== null;
    }
  }
  return out;
}

/** The marks are the reading's, not the text's: a page handed back with them is saved without. */
export const withoutMarks = (text: string) => text.replace(/(?<=[)>])（材料已[改删]）/g, "");

/** citeText for a review finding's text, by the finding's local id (a lookup only when it cites something). */
export const citeFinding = async (app: App, id: number, text: string, opts: { footer?: boolean } = {}) =>
  text.includes("src:") ? await citeText(app, await findingHolder(app, id), text, opts) : text;

// ------------------------------------------------------------------ following up (current class)

/** How much of each passage a follow-up prompt shows (the agent reads the rest with read_source). */
const CHANGE_CHARS = 800;
const clip = (s: string) => (s.length > CHANGE_CHARS ? `${s.slice(0, CHANGE_CHARS)}…` : s);

export type CiteChange = {
  sourceId: string; uri: string | null; title: string | null; lines: [number, number]; state: "changed" | "gone";
  /** The passage as cited: kept text, the file at the commit it was read from, or else only its beginning (`partial`). */
  cited: string; partial: boolean;
  /** What the source holds at the cited lines now (null when it is gone or shorter). */
  now: string | null;
};

/** A material's citations whose passage changed or whose source is gone, with the passage as cited and what is at those lines now. */
export async function citeChanges(app: App, holder: string, visible?: (sourceId: string) => boolean | Promise<boolean>): Promise<CiteChange[]> {
  const rows = await all<Anchor>(app.db, "select * from cite_anchors where holder = ? and state in ('changed','gone') order by source_id, line_start, line_end", holder);
  const texts = new Map<string, { uri: string; title: string; text: string | null } | null>();
  return seqMap(await seqFilter(rows, async r => !visible || await visible(r.source_id)), async (r) => {
    if (!texts.has(r.source_id)) {
      const s = await one<{ uri: string; title: string; text: string; deleted_at: string | null }>(app.db, "select uri, title, text, deleted_at from sources where id = ?", r.source_id);
      texts.set(r.source_id, s ? { uri: s.uri, title: s.title, text: s.deleted_at ? null : s.text.replace(/\r\n?/g, "\n") } : null);
    }
    const s = texts.get(r.source_id);
    const full = await citedPassage(app, r);
    const lineCount = s?.text ? s.text.split("\n").length : 0;
    return {
      sourceId: r.source_id, uri: s?.uri ?? null, title: s?.title ?? null, lines: [r.line_start, r.line_end] as [number, number], state: r.state as "changed" | "gone",
      cited: full ?? r.quote, partial: full === null,
      now: r.state === "changed" && s?.text && r.line_end <= lineCount ? passageOf(s.text, r.line_start, r.line_end) : null,
    };
  });
}

/**
 * citeChanges as text for an agent's task: one block per citation, the passage as cited against the lines now. Of a
 * deleted material the passage is not given: whoever looks again goes by what is left (docs/v2/context/capture-privacy.md 4.2).
 */
export function citeChangesText(changes: CiteChange[], indent = ""): string {
  return changes.map((c) => {
    const at = `src:${c.sourceId}${lineSpec(c.lines[0], c.lines[1])}`;
    const head = `${indent}- ${at}${c.uri ? `（${c.uri}）` : ""}：${c.state === "gone" ? "材料已删" : "被引的段落改了"}`;
    if (c.state === "gone") return `${head}\n${indent}  引用时的原文不再给出，按剩下的依据判断`;
    const cited = `${indent}  引用时${c.partial ? "（开头一段）" : ""}：${clip(c.cited).replace(/\n/g, `\n${indent}    `)}`;
    const cur = c.now === null ? `${indent}  现在：材料已不到这几行` : `${indent}  现在这几行：${clip(c.now).replace(/\n/g, `\n${indent}    `)}`;
    return [head, cited, cur].join("\n");
  }).join("\n");
}

/** Source kinds whose changes send a memory citing them back to review (the owner's choice: code and documents). */
export const RECHECK_KINDS = ["code", "doc", "note", "web"] as const; // also spelled out in citedForReview's query

/**
 * Active memories one of whose cited passages (in code or a document) changed, or whose source went,
 * since the memory was last reviewed; oldest change first. A memory kept on review is anchored again
 * (refreshAnchors) and its review time passes the change, so it comes back only when a passage
 * changes again. Not done in upsertSource: the memory review's hourly scheduling asks (agents/jobs.ts).
 * `by`: whose memories. What a person wrote or changed is not reviewed by an agent; the review only counts those.
 */
export async function citedForReview(app: App, limit: number, spaceId?: string, by: "agent" | "user" = "agent"): Promise<{ id: string; spaceId: string; at: string }[]> {
  if (limit <= 0) return [];
  return (await all<{ id: string; space_id: string; at: string }>(app.db,
    `select m.id, m.space_id, min(a.checked_at) at from memories m
       join cite_anchors a on a.holder = 'mem:' || m.id
       left join sources s on s.id = a.source_id
     where m.status = 'active' and m.created_by = ? and not ${awaitsRewrite("memory", "m.id")} and (? is null or m.space_id = ?) and a.state in ('changed','gone')
       and (m.reviewed_at is null or a.checked_at > m.reviewed_at) and (s.id is null or s.kind in ('code','doc','note','web'))
     group by m.id, m.space_id order by at, m.id limit ?`,
    by, spaceId ?? null, spaceId ?? null, limit)).map((r) => ({ id: r.id, spaceId: r.space_id, at: r.at }));
}
