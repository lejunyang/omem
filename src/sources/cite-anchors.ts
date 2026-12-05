import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import type { App } from "../core/app.ts";
import { all, one, run } from "../core/db.ts";
import { git } from "../core/git.ts";
import { json, now } from "../core/util.ts";
import { APPEND_ONLY, hashOf, locate, passageOf, quoteOf } from "./anchor.ts";
import { canonicalSourceId } from "./duplicates.ts";

/**
 * Citation anchors (docs/v2/cite-anchors.md): every `src:<id>#La-Lb` a material cites is recorded with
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
};

/** The longest passage kept as text for one citation; longer ones keep their beginning and are marked truncated. */
export const SNAPSHOT_BYTES = 8192;

type Held = { text: string; spaceId?: string | null };
type HolderKind = { class: HolderClass; /** Wiki pages cite with Markdown links whose target may be a path. */ pageRefs?: boolean; read: (app: App, id: string) => Held | null };

const lines = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join("\n");

/** Each kind of material: its prefix in `holder`, its class and how its text is read. */
export const HOLDERS: Record<string, HolderKind> = {
  page: {
    class: "current", pageRefs: true,
    read: (app, id) => {
      const r = one<{ body: string; space_id: string }>(app.db, "select body, space_id from pages where id = ?", id);
      return r ? { text: r.body, spaceId: r.space_id } : null;
    },
  },
  mem: {
    class: "current",
    read: (app, id) => {
      const r = one<{ content: string; source_refs: string; space_id: string }>(app.db, "select content, source_refs, space_id from memories where id = ?", id);
      return r ? { text: lines(r.content, ...json<string[]>(r.source_refs, [])), spaceId: r.space_id } : null;
    },
  },
  pf: {
    class: "current",
    read: (app, id) => {
      const r = one<{ text: string; refs: string }>(app.db, "select text, refs from profile_facts where id = ?", id);
      return r ? { text: lines(r.text, ...json<string[]>(r.refs, [])) } : null;
    },
  },
  /** `design:<id>@<revision>`: one version of a design. */
  design: {
    class: "record",
    read: (app, id) => {
      const at = id.lastIndexOf("@");
      const r = at > 0 ? one<{ body: string }>(app.db, "select body from design_revisions where design_id = ? and revision = ?", id.slice(0, at), Number(id.slice(at + 1))) : null;
      return r ? { text: r.body } : null;
    },
  },
  /** `finding:<sync_key>`: a review finding (its integer id is local to a device). */
  finding: {
    class: "record",
    read: (app, key) => {
      const r = one<{ title: string; detail: string; suggestion: string; evidence: string }>(app.db, "select title, detail, suggestion, evidence from review_findings where sync_key = ?", key);
      return r ? { text: lines(r.title, r.detail, r.suggestion, ...json<string[]>(r.evidence, [])) } : null;
    },
  },
  sf: {
    class: "record",
    read: (app, id) => {
      const r = one<{ summary: string; refs: string }>(app.db, "select summary, refs from source_findings where id = ?", id);
      return r ? { text: lines(r.summary, ...json<string[]>(r.refs, [])) } : null;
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
export function findingHolder(app: App, id: number): string | null {
  const r = one<{ sync_key: string }>(app.db, "select sync_key from review_findings where id = ?", id);
  return r?.sync_key ? `finding:${r.sync_key}` : null;
}

// ------------------------------------------------------------------ citations in a text

type Cite = { ref: string; a: number; b: number; /** where `#L…` starts and ends */ at: number; end: number; /** where a note goes (after a Markdown link's `)`) */ noteAt: number };

const ID_CITE = /(?<![\w/])src:([A-Za-z0-9_-]+)#L(\d+)(?:-L?(\d+))?/g;
const PAGE_CITE = /\]\(src:([^)#\s]+)#L(\d+)(?:-L?(\d+))?\)/g;

function scan(text: string, page: boolean): Cite[] {
  const out: Cite[] = [];
  for (const m of text.matchAll(page ? PAGE_CITE : ID_CITE)) {
    const a = Number(m[2]), b = Number(m[3] ?? m[2]);
    if (a < 1 || b < a) continue;
    let ref = m[1];
    if (page) try { ref = decodeURIComponent(ref); } catch { continue; }
    const at = m.index + m[0].indexOf("#L");
    const end = m.index + m[0].length - (page ? 1 : 0);
    const link = !page && text[end] === ")" && text.slice(m.index - 2, m.index) === "](";
    out.push({ ref, a, b, at, end, noteAt: page || link ? end + 1 : end });
  }
  return out;
}

/** A cited reference as a source id: an id (a merged copy's gives the one kept), else, in a page, a path in its space. */
function resolver(app: App, page: boolean, spaceId?: string | null) {
  const seen = new Map<string, string | null>();
  return (ref: string) => {
    if (seen.has(ref)) return seen.get(ref)!;
    const id = canonicalSourceId(app, ref);
    // A page may cite by path, as wiki/store.ts resolveSourceRef reads it.
    const r = one<{ id: string }>(app.db, "select id from sources where id = ?", id)
      ?? (page && spaceId ? one<{ id: string }>(app.db, "select id from sources where space_id = ? and uri = ?", spaceId, ref) : undefined)
      ?? (page ? one<{ id: string }>(app.db, "select id from sources where uri = ? order by updated_at desc", ref) : undefined);
    const out = r?.id ?? (one(app.db, "select 1 from cite_anchors where source_id = ? limit 1", id) ? id : null);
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
type CodeAt = { space: string; root: string; commit: string; path: string; verified: boolean };

/**
 * Where a code source's text came from in Git: a repository space's baseline (`codeIndexState.commit`,
 * verified when the text is the blob the sync read), a branch index's copy (`meta.commit`, not
 * verified here). A delegation's worktree copy has no commit to point at: null.
 */
function codeAt(app: App, s: SourceRow): CodeAt | null {
  const meta = json<{ blob?: string; commit?: string; worktree?: string; repo?: string }>(s.meta, {});
  const sp = one<{ kind: string; root_path: string | null; settings: string }>(app.db, "select kind, root_path, settings from spaces where id = ?", s.space_id);
  if (!sp) return null;
  const settings = json<{ repo?: string; codeIndexState?: { commit?: string | null } }>(sp.settings, {});
  if (sp.kind === "worktree") {
    const repo = settings.repo ?? meta.repo;
    const root = repo ? one<{ root_path: string | null }>(app.db, "select root_path from spaces where id = ?", repo)?.root_path : null;
    return repo && root && meta.commit && !meta.worktree ? { space: repo, root, commit: meta.commit, path: s.uri, verified: false } : null;
  }
  const commit = settings.codeIndexState?.commit;
  if (!commit || !sp.root_path || (s.kind !== "code" && !meta.blob)) return null;
  return { space: s.space_id, root: sp.root_path, commit, path: s.uri, verified: !!meta.blob && meta.blob === gitBlobId(s.text) };
}

/** The space a citation of this source answers to (an index's copies: the repository it is over). */
function anchorSpace(app: App, s: SourceRow) {
  const sp = one<{ kind: string; settings: string }>(app.db, "select kind, settings from spaces where id = ?", s.space_id);
  return sp?.kind === "worktree" ? (json<{ repo?: string }>(sp.settings, {}).repo ?? s.space_id) : s.space_id;
}

/** Pin the commit (so Git keeps it) once its file is checked to hold exactly the text cited. */
function pinned(c: CodeAt, text: string) {
  if (!existsSync(c.root)) return false;
  if (!c.verified) {
    const r = git(c.root, ["rev-parse", "--verify", "--quiet", `${c.commit}:./${c.path}`]);
    if (!r.ok || r.stdout.trim() !== gitBlobId(text)) return false;
  }
  return git(c.root, ["update-ref", `refs/omem/cited/${c.commit}`, c.commit]).ok;
}

function capped(passage: string) {
  const buf = Buffer.from(passage, "utf8");
  if (buf.length <= SNAPSHOT_BYTES) return { snapshot: passage, truncated: 0 };
  return { snapshot: buf.subarray(0, SNAPSHOT_BYTES).toString("utf8").replace(/�$/, ""), truncated: 1 };
}

function addAnchor(app: App, holder: string, cls: HolderClass, sourceId: string, a: number, b: number) {
  const s = one<SourceRow>(app.db, "select id, space_id, kind, uri, text, meta, deleted_at from sources where id = ?", sourceId);
  if (!s || s.deleted_at || APPEND_ONLY.has(s.kind)) return false;
  const text = s.text.replace(/\r\n?/g, "\n");
  if (b > text.split("\n").length) return false;
  const passage = passageOf(text, a, b);
  const code = codeAt(app, s);
  let version = code?.verified ? `git:${code.commit}:${code.path}` : null;
  let kept: { snapshot: string | null; truncated: number } = { snapshot: null, truncated: 0 };
  if (cls === "record") {
    if (code && app.config.citations.codeSnapshot === "git" && pinned(code, text)) version = `git:${code.commit}:${code.path}`;
    else kept = capped(passage);
  }
  const at = now();
  run(app.db, `insert into cite_anchors(holder, source_id, line_start, line_end, space_id, quote, quote_hash, version, snapshot, truncated, cur_start, cur_end, state, checked_at, created_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,'same',?,?)`,
    holder, s.id, a, b, code?.space ?? anchorSpace(app, s), quoteOf(passage), hashOf(passage), version, kept.snapshot, kept.truncated, a, b, at, at);
  return true;
}

/**
 * Anchor the citations of one material, after it was written. Its rows are replaced, except those
 * whose citation is still in its text: they keep the passage as it was first cited. Returns how many
 * citations it has anchored.
 */
export function anchorHolder(app: App, holder: string | null | undefined): number {
  const h = holder ? holderOf(holder) : null;
  if (!holder || !h) return 0;
  try {
    const held = h.kind.read(app, h.id);
    const resolve = resolver(app, !!h.kind.pageRefs, held?.spaceId);
    const want = new Map<string, { id: string; a: number; b: number }>();
    for (const c of held ? scan(held.text, !!h.kind.pageRefs) : []) {
      const id = resolve(c.ref);
      if (id) want.set(keyOf(id, c.a, c.b), { id, a: c.a, b: c.b });
    }
    for (const r of all<{ source_id: string; line_start: number; line_end: number }>(app.db, "select source_id, line_start, line_end from cite_anchors where holder = ?", holder))
      if (!want.delete(keyOf(r.source_id, r.line_start, r.line_end)))
        run(app.db, "delete from cite_anchors where holder = ? and source_id = ? and line_start = ? and line_end = ?", holder, r.source_id, r.line_start, r.line_end);
    for (const c of want.values()) addAnchor(app, holder, h.kind.class, c.id, c.a, c.b);
    return one<{ n: number }>(app.db, "select count(*) n from cite_anchors where holder = ?", holder)!.n;
  } catch (e) {
    // Anchoring is bookkeeping: the material itself is saved either way.
    console.warn(`[omem] 没记下 ${holder} 的引用锚：${(e as Error).message}`);
    return 0;
  }
}

/** A material that is gone (a page removed): its anchors go too. */
export function dropHolder(app: App, holder: string) {
  run(app.db, "delete from cite_anchors where holder = ?", holder);
}

/** The anchors of a review's findings, before the review is replaced by a resubmission. */
export function dropReviewAnchors(app: App, codeRunId: string, round: number, check: string) {
  for (const r of all<{ sync_key: string }>(app.db, "select f.sync_key from review_findings f join reviews v on v.id = f.review_id where v.code_run_id = ? and v.round = ? and v.check_name = ?", codeRunId, round, check))
    dropHolder(app, `finding:${r.sync_key}`);
}

export const holderAnchors = (app: App, holder: string) => all<Anchor>(app.db, "select * from cite_anchors where holder = ?", holder);

/** A material that moved (a page to a new path): what it cited keeps the passages first cited. */
export function inheritAnchors(app: App, holder: string, rows: Anchor[]) {
  for (const r of rows)
    run(app.db, `update cite_anchors set quote = ?, quote_hash = ?, version = ?, snapshot = ?, truncated = ?, cur_start = ?, cur_end = ?, state = ?, checked_at = ?, created_at = ?
      where holder = ? and source_id = ? and line_start = ? and line_end = ?`,
      r.quote, r.quote_hash, r.version, r.snapshot, r.truncated, r.cur_start, r.cur_end, r.state, r.checked_at, r.created_at, holder, r.source_id, r.line_start, r.line_end);
}

// ------------------------------------------------------------------ sources changing

type Placed = Pick<Anchor, "holder" | "line_start" | "line_end" | "quote" | "quote_hash" | "cur_start" | "state">;

function place(r: Placed, text: string) {
  const at = locate(text, { hash: r.quote_hash, quote: r.quote, len: r.line_end - r.line_start + 1, near: r.cur_start ?? r.line_start });
  const state: CiteState = !at ? "changed" : at.lineStart === r.line_start && at.lineEnd === r.line_end ? "same" : "moved";
  return { state, start: at?.lineStart ?? null, end: at?.lineEnd ?? null };
}

/** A source's text changed (or it came back): each anchor looks for its passage in the new text. */
export function relocateAnchors(app: App, sourceId: string, text: string) {
  const rows = all<Placed>(app.db, "select holder, line_start, line_end, quote, quote_hash, cur_start, state from cite_anchors where source_id = ?", sourceId);
  if (!rows.length) return { moved: 0, changed: 0 };
  const at = now();
  let moved = 0, changed = 0;
  for (const r of rows) {
    const p = place(r, text);
    if (p.state === "moved") moved++;
    if (p.state === "changed") changed++;
    run(app.db, "update cite_anchors set state = ?, cur_start = ?, cur_end = ?, checked_at = ? where holder = ? and source_id = ? and line_start = ? and line_end = ?",
      p.state, p.start, p.end, at, r.holder, sourceId, r.line_start, r.line_end);
  }
  return { moved, changed };
}

/** A source was deleted or purged: what cited it is told so, and keeps the passage it had. */
export function goneAnchors(app: App, sourceId: string) {
  run(app.db, "update cite_anchors set state = 'gone', cur_start = null, cur_end = null, checked_at = ? where source_id = ? and state <> 'gone'", now(), sourceId);
}

/** A copy merged into another (sources/duplicates.ts): its anchors move to the copy kept and look for their passage there. */
export function moveAnchors(app: App, dropId: string, keepId: string, keepText: string) {
  const rows = all<Placed>(app.db, "select holder, line_start, line_end, quote, quote_hash, cur_start, state from cite_anchors where source_id = ?", dropId);
  const at = now();
  for (const r of rows) {
    if (one(app.db, "select 1 from cite_anchors where holder = ? and source_id = ? and line_start = ? and line_end = ?", r.holder, keepId, r.line_start, r.line_end)) {
      run(app.db, "delete from cite_anchors where holder = ? and source_id = ? and line_start = ? and line_end = ?", r.holder, dropId, r.line_start, r.line_end);
      continue;
    }
    const p = place(r, keepText);
    run(app.db, "update cite_anchors set source_id = ?, state = ?, cur_start = ?, cur_end = ?, checked_at = ? where holder = ? and source_id = ? and line_start = ? and line_end = ?",
      keepId, p.state, p.start, p.end, at, r.holder, dropId, r.line_start, r.line_end);
  }
  return rows.length;
}

// ------------------------------------------------------------------ reading

/** The passage as it was cited: the text kept, or the file at the commit it was read from. */
export function citedPassage(app: App, r: Anchor): string | null {
  if (r.snapshot !== null) return r.snapshot;
  const m = /^git:([0-9a-f]{7,64}):(.+)$/.exec(r.version ?? "");
  const root = m && r.space_id ? one<{ root_path: string | null }>(app.db, "select root_path from spaces where id = ?", r.space_id)?.root_path : null;
  if (!m || !root || !existsSync(root)) return null;
  const shown = git(root, ["show", `${m[1]}:./${m[2]}`]);
  return shown.ok ? passageOf(shown.stdout.replace(/\r\n?/g, "\n"), r.line_start, r.line_end) : null;
}

/** The anchors of one material's citations of a source (an old id of a merged copy finds the one kept); `from` / `to` pick the citation. */
export function anchorsOf(app: App, holder: string, sourceRef: string, from?: number, to?: number): Anchor[] {
  const ref = sourceRef.replace(/^src:/, "").replace(/#.*$/, "");
  const ids = [...new Set([ref, canonicalSourceId(app, ref)])];
  const rows = ids.flatMap((id) => all<Anchor>(app.db, "select * from cite_anchors where holder = ? and source_id = ? order by line_start, line_end", holder, id));
  if (from === undefined) return rows;
  const end = to ?? from;
  const exact = rows.filter((r) => r.line_start === from && r.line_end === end);
  return exact.length ? exact : rows.filter((r) => r.line_start <= end && r.line_end >= from);
}

/** What a reader is told about one citation (the web page's citation drawer). */
export function citeView(app: App, r: Anchor) {
  return {
    holder: r.holder, class: holderClass(r.holder), state: r.state, lines: [r.line_start, r.line_end] as [number, number],
    current: r.state === "same" || r.state === "moved" ? [r.cur_start, r.cur_end] as [number | null, number | null] : null,
    version: r.version, snapshot: citedPassage(app, r), truncated: !!r.truncated, quote: r.quote, checkedAt: r.checked_at,
  };
}

const lineSpec = (a: number, b: number) => (a === b ? `#L${a}` : `#L${a}-L${b}`);

/**
 * A material's text as an agent reads it: citations of passages that moved point at their lines now;
 * those changed or gone are marked (原件已改 / 原件已删). The stored text is not changed.
 * `footer`: say once how to read what was cited (when there is something kept to read).
 */
export function citeText(app: App, holder: string | null | undefined, text: string, opts: { footer?: boolean } = {}): string {
  const h = holder ? holderOf(holder) : null;
  if (!holder || !h || !text.includes("src:")) return text;
  const rows = all<Anchor>(app.db, "select * from cite_anchors where holder = ? and state <> 'same'", holder);
  if (!rows.length) return text;
  const by = new Map(rows.map((r) => [keyOf(r.source_id, r.line_start, r.line_end), r]));
  const resolve = resolver(app, !!h.kind.pageRefs, h.kind.pageRefs ? h.id.slice(0, h.id.indexOf("/")) : null);
  let out = "", last = 0, flagged = false, kept = false;
  for (const c of scan(text, !!h.kind.pageRefs)) {
    const id = resolve(c.ref);
    const r = id ? by.get(keyOf(id, c.a, c.b)) : undefined;
    if (!r) continue;
    if (r.state === "moved" && r.cur_start !== null && r.cur_end !== null) {
      out += text.slice(last, c.at) + lineSpec(r.cur_start, r.cur_end);
      last = c.end;
    } else if (r.state === "changed" || r.state === "gone") {
      out += text.slice(last, c.noteAt) + (r.state === "changed" ? "（原件已改）" : "（原件已删）");
      last = c.noteAt;
      flagged = true;
      kept ||= r.snapshot !== null || r.version !== null;
    }
  }
  out += text.slice(last);
  if (flagged && kept && opts.footer !== false) out += `\n（标“原件已改 / 原件已删”的引用，引用时的内容用 read_source 读：source 填那个原件 id，as_cited="${holder}"）`;
  return out;
}

/** citeText for a review finding's text, by the finding's local id (a lookup only when it cites something). */
export const citeFinding = (app: App, id: number, text: string, opts: { footer?: boolean } = {}) =>
  text.includes("src:") ? citeText(app, findingHolder(app, id), text, opts) : text;
