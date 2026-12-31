import { seqFlatMap, seqMap } from "../../../core/seq.ts";
import { existsSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import { all, iterate, one, run, withinTx, dbTurn } from "../../../core/db.ts";
import { git } from "../../../core/git.ts";
import { json, now } from "../../../core/util.ts";
import { addRepairedAnchor, backfillHolder, holderClass, type AsOf, type Backfilled, type CiteState } from "./cite-anchors.ts";

/**
 * Anchors for materials written before citation anchors existed (docs/v2/context/cite-anchors.md §7, §13).
 *
 * Every kind of holder is gone through in a fixed order, by key; a material that has anchors already
 * is left alone, so the job can run again and adds nothing twice. Code citations of a repository's
 * files are read at the commit of the material's time (the first-parent history of what the index
 * holds now, the last commit at or before that time), anchored there and placed in the file as it is
 * now: moved and changed passages show up for the first time. Everything else is anchored as it is now.
 *
 * Citations of sources that are no longer here (a delegation's worktree index dropped, a branch index
 * expired) are repaired for records (review findings, designs, answers, item timeline entries) when the file and the commit can be
 * found: where the copy was comes from the source's tombstone, or from what the runs around the material
 * printed when they read or found it (`材料 <id> · <space>:<path>`), else the finding's own file; the commit
 * from the branch index's commit those runs printed, the finding's `reviewed_head`, the delegation's
 * reviewed heads, or the repository at the material's time. What cannot be found is listed with the reason.
 *
 * It works in slices of the main thread (like indexing a worktree), and each material is one
 * transaction together with the progress kept in kv: a restart continues where it was.
 */

const KEY = "cite_anchors_backfill";
/** New kinds go at the end: a server whose run finished before they existed goes through just those (resumeCiteBackfill). */
const KINDS = ["finding", "design", "mem", "pf", "sf", "page", "msg", "item-event"] as const;
type Kind = (typeof KINDS)[number];
/** The kinds of the first version: a run finished then went through these (its state has no `covered`). */
const FIRST_KINDS: readonly Kind[] = ["finding", "design", "mem", "pf", "sf", "page"];
/** At most this many unrecoverable citations are listed (all are counted). */
const LOST_MAX = 200;
const BATCH = 20;

type KindReport = {
  /** Materials gone through (those with anchors already are not counted), and those that got at least one anchor. */
  holders: number; anchored: number; anchors: number;
  /** Code citations read at the commit of the material's time; those for which that file could not be read (anchored as now). */
  oldCommit: number; fellBack: number;
  states: Record<CiteState, number>;
  /** Moved passages by line offset (now − then), as counts. */
  drift: Record<string, number>;
  /** Not anchored: chats and other append-only sources, citations past the end of the file. */
  skipped: number;
  /** Citations of sources not here any more (or deleted), and how many of them were read back from Git. */
  dead: number; repaired: number; unrecoverable: number; errors: number;
};
type Lost = { holder: string; sourceId: string; lines: [number, number]; reason: string };
export type BackfillState = {
  status: "running" | "done" | "failed" | "stopped";
  startedAt: string; updatedAt: string; finishedAt: string | null; error: string | null;
  /** Where it is: the kind (index in KINDS) and the last material's key gone through. */
  kind: number; after: string | null;
  /** The kinds gone through to the end (missing in a state written before there were more kinds: see FIRST_KINDS). */
  covered?: Kind[];
  /** Kinds added after a run had finished, gone through on their own (when, and which). */
  extended?: { at: string; kinds: Kind[] }[];
  kinds: Partial<Record<Kind, KindReport>>;
  /** How repaired citations were found: `<where the file came from>+<where the commit came from>`. */
  repairedVia: Record<string, number>;
  lost: Lost[]; lostTotal: number;
};

const blank = (): KindReport => ({ holders: 0, anchored: 0, anchors: 0, oldCommit: 0, fellBack: 0, states: { same: 0, moved: 0, changed: 0, gone: 0 }, drift: {}, skipped: 0, dead: 0, repaired: 0, unrecoverable: 0, errors: 0 });
const fresh = (): BackfillState => ({ status: "running", startedAt: now(), updatedAt: now(), finishedAt: null, error: null, kind: 0, after: null, covered: [], kinds: {}, repairedVia: {}, lost: [], lostTotal: 0 });

/** The kinds a state has gone through to the end. */
function coveredOf(st: BackfillState): Kind[] {
  if (st.covered) return st.covered;
  return st.status === "done" ? [...FIRST_KINDS] : KINDS.slice(0, Math.min(st.kind, FIRST_KINDS.length));
}

export async function citeBackfillState(app: App): Promise<BackfillState | null> {
  return json<BackfillState | null>((await one<{ value: string }>(app.db, "select value from kv where key = ?", KEY))?.value, null);
}

async function save(app: App, st: BackfillState) {
  st.updatedAt = now();
  const value = JSON.stringify(st);
  await withinTx(app.db, async () => {
    if (!Number((await run(app.db, "update kv set value = ? where key = ?", value, KEY)).changes)) await run(app.db, "insert into kv(key, value) values(?, ?)", KEY, value);
  });
}

// ------------------------------------------------------------------ materials, in order

type Row = {
  key: string; holder: string; at: string;
  /** Review findings: the head reviewed, the file named, the delegation run and its repositories. */
  head?: string | null; file?: string | null; codeRun?: string; repos?: string[];
  /** Runs whose events may say where a cited copy was (a design's runs; with their children, as are the delegation's reviewers). */
  runs?: string[];
};

async function children(app: App, ids: (string | null | undefined)[]) {
  const roots = [...new Set(ids.filter((x): x is string => !!x))];
  return [...new Set([...roots, ...await seqFlatMap(roots, async (id) => (await all<{ id: string }>(app.db, "select id from runs where parent_id = ? order by created_at", id)).map((r) => r.id))])];
}

async function nextRows(app: App, kind: Kind, after: string | null): Promise<Row[]> {
  switch (kind) {
    case "finding":
      return (await all<{ id: number; sync_key: string; reviewed_head: string | null; file_path: string | null; code_run_id: string; created_at: string; input: string | null; space_id: string | null }>(app.db,
        `select f.id, f.sync_key, f.reviewed_head, f.file_path, v.code_run_id, v.created_at, r.input, r.space_id
           from review_findings f join reviews v on v.id = f.review_id left join runs r on r.id = v.code_run_id
          where f.id > ? and f.sync_key <> '' and (f.detail like '%src:%' or f.evidence like '%src:%' or f.title like '%src:%' or f.suggestion like '%src:%')
          order by f.id limit ?`, Number(after ?? 0), BATCH))
        .map((r) => ({
          key: String(r.id), holder: `finding:${r.sync_key}`, at: r.created_at, head: r.reviewed_head, file: r.file_path, codeRun: r.code_run_id,
          repos: json<{ repos?: string[] }>(r.input, {}).repos ?? (r.space_id ? [r.space_id] : []),
        }));
    case "design": {
      const at = after?.lastIndexOf("@") ?? -1;
      const id = at > 0 ? after!.slice(0, at) : "", rev = at > 0 ? Number(after!.slice(at + 1)) : -1;
      return (await all<{ design_id: string; revision: number; run_id: string | null; at: string; design_run: string | null }>(app.db,
        `select v.design_id, v.revision, v.run_id, v.at, d.run_id as design_run from design_revisions v left join designs d on d.id = v.design_id
          where (v.design_id > ? or (v.design_id = ? and v.revision > ?)) and v.body like '%src:%'
          order by v.design_id, v.revision limit ?`, id, id, rev, BATCH))
        .map((r) => ({ key: `${r.design_id}@${r.revision}`, holder: `design:${r.design_id}@${r.revision}`, at: r.at, runs: [r.run_id, r.design_run].filter((x): x is string => !!x) }));
    }
    case "mem":
      return (await all<{ id: string; created_at: string }>(app.db, `select id, created_at from memories where id > ? and status = 'active' and (content like '%src:%' or source_refs like '%src:%') order by id limit ?`, after ?? "", BATCH))
        .map((r) => ({ key: r.id, holder: `mem:${r.id}`, at: r.created_at }));
    case "pf":
      return (await all<{ id: string; created_at: string }>(app.db, `select id, created_at from profile_facts where id > ? and superseded_at is null and retracted = 0 and (text like '%src:%' or refs like '%src:%') order by id limit ?`, after ?? "", BATCH))
        .map((r) => ({ key: r.id, holder: `pf:${r.id}`, at: r.created_at }));
    case "sf":
      return (await all<{ id: string; created_at: string; run_id: string | null }>(app.db, `select id, created_at, run_id from source_findings where id > ? and (summary like '%src:%' or refs like '%src:%') order by id limit ?`, after ?? "", BATCH))
        .map((r) => ({ key: r.id, holder: `sf:${r.id}`, at: r.created_at }));
    case "page":
      return (await all<{ id: string; updated_at: string }>(app.db, `select id, updated_at from pages where id > ? and (body like '%src:%' or body like '%omem://spaces/%#L%') order by id limit ?`, after ?? "", BATCH))
        .map((r) => ({ key: r.id, holder: `page:${r.id}`, at: r.updated_at }));
    case "msg":
      // Answers: the run that wrote one (and its children, as with a delegation's reviewers) read what it cited.
      return (await all<{ id: string; created_at: string; run_id: string | null }>(app.db, `select id, created_at, run_id from messages where id > ? and role = 'assistant' and text like '%src:%' order by id limit ?`, after ?? "", BATCH))
        .map((r) => ({ key: r.id, holder: `msg:${r.id}`, at: r.created_at, runs: r.run_id ? [r.run_id] : [] }));
    case "item-event":
      // Timeline entries: the run that wrote one when it was recorded, else the item's runs up to then (the latest few).
      return seqMap(await all<{ id: number; sync_key: string; at: string; run_id: string | null; item_id: string }>(app.db,
        `select id, sync_key, at, run_id, item_id from item_events where id > ? and sync_key <> '' and (text like '%src:%' or source_refs like '%src:%') order by id limit ?`, Number(after ?? 0), BATCH), async (r) => ({
          key: String(r.id), holder: `item-event:${r.sync_key}`, at: r.at,
          runs: r.run_id ? [r.run_id] : (await all<{ run_id: string }>(app.db,
            "select s.run_id from run_scope s join runs r on r.id = s.run_id where s.kind = 'item' and s.key = ? and r.created_at <= ? order by r.created_at desc limit 5", r.item_id, r.at)).map((x) => x.run_id),
        }));
  }
}

// ------------------------------------------------------------------ Git, cached for one run of the job

/** A small cache that forgets the oldest entries. */
class Lru<V> {
  private m = new Map<string, V>();
  private max: number;
  constructor(max: number) { this.max = max; }
  get(k: string) {
    if (!this.m.has(k)) return undefined;
    const v = this.m.get(k)!;
    this.m.delete(k);
    this.m.set(k, v);
    return v;
  }
  has(k: string) { return this.m.has(k); }
  set(k: string, v: V) {
    this.m.set(k, v);
    if (this.m.size > this.max) this.m.delete(this.m.keys().next().value!);
    return v;
  }
}

type Located = { space: string; uri: string; commit: string | null };
const cache = {
  /** First-parent history of a repository's tip: [commit, seconds] newest first. */
  history: new Lru<[string, number][]>(8),
  /** A file's text at a commit (null: not there). */
  files: new Lru<string | null>(300),
  /** A short or full commit name to the full id (null: not in the repository). */
  commits: new Lru<string | null>(2000),
  /** Per run: where its events said each source id was. */
  runs: new Lru<Map<string, Located>>(100),
};
function clearCaches() {
  cache.history = new Lru(8);
  cache.files = new Lru(300);
  cache.commits = new Lru(2000);
  cache.runs = new Lru(100);
}

/** The commit the history of `tip` was at, at `at`: the last first-parent commit made at or before then (`git log -1 --first-parent --before`). */
function commitAt(root: string, tip: string, at: string): string | null {
  const key = `${root}\0${tip}`;
  let h = cache.history.get(key);
  if (!h) {
    const r = git(root, ["log", "--first-parent", "--format=%H %ct", tip]);
    h = cache.history.set(key, r.ok ? r.stdout.split("\n").filter(Boolean).map((l) => { const [c, t] = l.split(" "); return [c, Number(t)] as [string, number]; }) : []);
  }
  const t = Date.parse(at) / 1000;
  if (!Number.isFinite(t)) return null;
  return h.find(([, ct]) => ct <= t)?.[0] ?? null;
}

function fullCommit(root: string, name: string): string | null {
  const key = `${root}\0${name}`;
  if (cache.commits.has(key)) return cache.commits.get(key)!;
  const r = /^[0-9a-f]{7,64}$/i.test(name) ? git(root, ["rev-parse", "--verify", "--quiet", `${name}^{commit}`]) : null;
  return cache.commits.set(key, r?.ok ? r.stdout.trim() : null);
}

function fileAt(root: string, commit: string, path: string): string | null {
  const key = `${root}\0${commit}\0${path}`;
  if (cache.files.has(key)) return cache.files.get(key)!;
  const r = path.startsWith("/") || path.split("/").includes("..") ? null : git(root, ["show", `${commit}:./${path}`]);
  return cache.files.set(key, r?.ok ? r.stdout : null);
}

/** A material's time → the repository file at the commit of that time. */
const asOfTime = (at: string): AsOf => (code) => {
  if (!existsSync(code.root)) return null;
  const commit = commitAt(code.root, code.commit, at);
  const text = commit ? fileAt(code.root, commit, code.path) : null;
  return commit && text !== null ? { commit, text } : null;
};

// ------------------------------------------------------------------ repairing citations of sources gone

type Repo = { id: string; root: string | null; tip: string | null };

async function repos(app: App): Promise<Repo[]> {
  return (await all<{ id: string; root_path: string; settings: string }>(app.db, "select id, root_path, settings from spaces where root_path is not null"))
    .map((s) => ({ id: s.id, root: s.root_path, tip: json<{ codeIndexState?: { commit?: string | null } }>(s.settings, {}).codeIndexState?.commit ?? null }));
}

/** The repository a space is (or was) over: a repository itself, an index's `settings.repo`, else read from its id (`wt-<run>-<repo>`, `br-<repo>-<branch>-<hash>`). */
async function repoOf(app: App, all_: Repo[], space: string): Promise<{ repo: Repo; run: string | null } | null> {
  const row = await one<{ kind: string; root_path: string | null; settings: string }>(app.db, "select kind, root_path, settings from spaces where id = ?", space);
  const byId = (id: string | undefined) => all_.find((r) => r.id === id);
  if (row?.root_path) return byId(space) ? { repo: byId(space)!, run: null } : null;
  if (row?.kind === "worktree") {
    const st = json<{ repo?: string; runId?: string }>(row.settings, {});
    if (byId(st.repo)) return { repo: byId(st.repo)!, run: st.runId ?? null };
  }
  const longest = (rs: Repo[]) => rs.sort((a, b) => b.id.length - a.id.length)[0];
  if (space.startsWith("wt-")) {
    const r = longest(all_.filter((r) => space.endsWith(`-${r.id}`) && space.length > r.id.length + 4));
    return r ? { repo: r, run: space.slice(3, space.length - r.id.length - 1) } : null;
  }
  if (space.startsWith("br-")) {
    const r = longest(all_.filter((r) => space.startsWith(`br-${r.id}-`)));
    return r ? { repo: r, run: null } : null;
  }
  return null;
}

// What read_source prints first (agents/tools.ts), the code's origin on its next line, and a search hit.
const READ_HEAD = /材料 ([A-Za-z0-9_-]+) · ([^\s:·]+):(.+?) · [\w-]+ · 共 \d+ 行/;
const READ_FROM = /代码来自：分支 .+? 的提交 ([0-9a-f]{7,40})/;
const HIT = /〔空间 ([^〕\s]+)〕材料 ([A-Za-z0-9_-]+) (\S+) L\d+/g;

function strings(v: unknown, out: string[] = [], depth = 0): string[] {
  if (typeof v === "string") out.push(v);
  else if (v && typeof v === "object" && depth < 6) for (const x of Object.values(v)) strings(x, out, depth + 1);
  return out;
}

/** Where the runs' tool results said each source was (read_source's heading, search hits). */
async function locatedByRun(app: App, runId: string): Promise<Map<string, Located>> {
  const hit = cache.runs.get(runId);
  if (hit) return hit;
  const m = new Map<string, Located>();
  for await (const e of iterate<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'tool' and data like '%材料 %'", runId)) {
    let d: unknown;
    try { d = JSON.parse(e.data); } catch { continue; }
    for (const s of strings(d)) {
      if (!s.includes("材料 ")) continue;
      const head = READ_HEAD.exec(s);
      // A read names the branch index's commit it was at: the best there is; a later read of the same copy may name a newer one, the first is kept.
      if (head && !m.get(head[1])?.commit) m.set(head[1], { space: head[2], uri: head[3], commit: READ_FROM.exec(s)?.[1] ?? null });
      for (const h of s.matchAll(HIT)) if (!m.has(h[2])) m.set(h[2], { space: h[1], uri: h[3], commit: null });
    }
  }
  // A copy only found by a search is in the same branch index as one read in the same run: that read named the index's commit.
  const bySpace = new Map<string, string>();
  for (const l of m.values()) if (l.commit && !bySpace.has(l.space)) bySpace.set(l.space, l.commit);
  for (const l of m.values()) l.commit ??= bySpace.get(l.space) ?? null;
  return cache.runs.set(runId, m);
}

type Repair = { ok: true; via: string } | { ok: false; reason: string };

async function repair(app: App, ctx: { repos: Repo[] }, kind: Kind, row: Row, c: Backfilled, deadIds: number): Promise<Repair> {
  const short = (s: string) => s.slice(0, 9);
  // Where the file was: the tombstone, what the runs printed, or the finding's own file.
  let where = "", loc: Located | null = null;
  const tomb = await one<{ space_id: string; uri: string }>(app.db, "select space_id, uri from sources where id = ?", c.sourceId);
  if (tomb) where = "墓碑", loc = { space: tomb.space_id, uri: tomb.uri, commit: null };
  if (!loc) for (const r of await children(app, [...(row.runs ?? []), row.codeRun])) {
    const l = (await locatedByRun(app, r)).get(c.sourceId);
    if (l) { where = "运行记录", loc = l; break; }
  }
  let repo: { repo: Repo; run: string | null } | null = loc ? await repoOf(app, ctx.repos, loc.space) : null;
  if (loc && !repo) return { ok: false, reason: where === "墓碑" ? `材料已删除，它所在的空间 ${loc.space} 不是仓库，内容取不回` : `认不出空间 ${loc.space} 是哪个仓库的` };
  const findingRepo = kind === "finding" ? (row.repos!.length === 1 ? row.repos![0] : row.repos!.find((r) => row.file?.startsWith(`${r}/`))) : undefined;
  if (!loc && kind === "finding" && row.file && deadIds === 1 && findingRepo) {
    const r = ctx.repos.find((x) => x.id === findingRepo);
    if (r) {
      where = "评审意见的文件";
      loc = { space: r.id, uri: row.repos!.length > 1 ? row.file.slice(r.id.length + 1) : row.file, commit: null };
      repo = { repo: r, run: null };
    }
  }
  if (!loc || !repo) return { ok: false, reason: kind === "finding" ? "找不到这个材料当时是哪个文件（运行记录里没有它，评审意见没写文件或引用了不止一个已删的材料）" : "找不到这个材料当时是哪个文件（运行记录里没有它）" };
  const root = repo.repo.root;
  if (!root || !existsSync(root)) return { ok: false, reason: `仓库 ${repo.repo.id} 的目录不在这台设备上` };

  // Which commit: the branch index's as printed, the head the finding reviewed, the delegation's reviewed heads, the repository at the material's time.
  const tries: [string, string | null | undefined][] = [["分支索引的提交", loc.commit]];
  if (kind === "finding" && (!findingRepo || findingRepo === repo.repo.id)) tries.push(["reviewed_head", row.head]);
  for (const id of new Set([repo.run, row.codeRun].filter((x): x is string => !!x))) {
    const out = json<{ reviewHeads?: Record<string, string>; lookReviewHeads?: Record<string, string> }>((await one<{ output: string }>(app.db, "select output from runs where id = ?", id))?.output, {});
    tries.push(["交办评审时的提交", out.reviewHeads?.[repo.repo.id]], ["交办评审时的提交", out.lookReviewHeads?.[repo.repo.id]]);
  }
  // The repository's own history only holds its own files (an index's copy differed from it).
  if (loc.space === repo.repo.id) tries.push(["材料写下时的仓库", commitAt(root, repo.repo.tip ?? "HEAD", row.at)]);
  let reason = "找不到当时的提交";
  const seen = new Set<string>();
  for (const [how, name] of tries) {
    if (!name) continue;
    const commit = fullCommit(root, name);
    if (!commit) { reason = `提交 ${short(name)} 已不在仓库里`; continue; }
    if (seen.has(commit)) continue;
    seen.add(commit);
    const text = fileAt(root, commit, loc.uri);
    if (text === null) { reason = `提交 ${short(commit)} 里没有 ${loc.uri}`; continue; }
    if (c.b > text.replace(/\r\n?/g, "\n").split("\n").length) { reason = `提交 ${short(commit)} 里的 ${loc.uri} 不到第 ${c.b} 行`; continue; }
    if (await addRepairedAnchor(app, row.holder, c.sourceId, c.a, c.b, { space: repo.repo.id, root, commit, path: loc.uri, text })) return { ok: true, via: `${where}+${how}` };
  }
  return { ok: false, reason };
}

// ------------------------------------------------------------------ one material, one slice

async function doHolder(app: App, st: BackfillState, ctx: { repos: Repo[] }, kind: Kind, row: Row) {
  const out = await backfillHolder(app, row.holder, asOfTime(row.at));
  if (!out) return;
  const rep = (st.kinds[kind] ??= blank());
  rep.holders++;
  let made = 0;
  const lost = (c: Backfilled, reason: string) => {
    rep.unrecoverable++;
    st.lostTotal++;
    if (st.lost.length < LOST_MAX) st.lost.push({ holder: row.holder, sourceId: c.sourceId, lines: [c.a, c.b], reason });
  };
  const dead = out.filter((c) => "skip" in c && (c.skip === "missing" || c.skip === "deleted"));
  const deadIds = new Set(dead.map((c) => c.sourceId)).size;
  for (const c of out) {
    if ("state" in c) {
      made++;
      rep.anchors++;
      rep.states[c.state]++;
      if (c.old) rep.oldCommit++;
      else if (c.tried) rep.fellBack++;
      if (c.state === "moved" && c.start !== null) {
        const off = String(c.start - c.a);
        rep.drift[off] = (rep.drift[off] ?? 0) + 1;
      }
    } else if (c.skip === "missing" || c.skip === "deleted") {
      rep.dead++;
      if (holderClass(row.holder) !== "record") {
        lost(c, `材料${c.skip === "deleted" ? "已删除" : "已不在"}；现状类材料不补引用时的内容，复查时按现在的材料处理`);
        continue;
      }
      if (kind === "sf") {
        lost(c, `材料${c.skip === "deleted" ? "已删除" : "已不在"}；只给评审意见、方案、回答和事项时间线从 Git 补`);
        continue;
      }
      const r = await repair(app, ctx, kind, row, c, deadIds);
      if (r.ok) {
        made++;
        rep.repaired++;
        rep.anchors++;
        rep.states.gone++;
        st.repairedVia[r.via] = (st.repairedVia[r.via] ?? 0) + 1;
      } else lost(c, r.reason);
    } else rep.skipped++;
  }
  if (made) rep.anchored++;
}

/**
 * Go on for about `budgetMs` (at least one material); keeps where it is in kv. True when everything
 * has been gone through. Each material is a transaction with its progress, so nothing is done twice.
 */
export async function backfillSlice(app: App, st: BackfillState, budgetMs: number, known?: { repos: Awaited<ReturnType<typeof repos>> }): Promise<boolean> {
  const ctx = known ?? { repos: await repos(app) };
  const start = performance.now();
  st.covered = coveredOf(st);
  for (;;) {
    // Kinds gone through already (a run extended to new kinds) are passed over.
    while (st.kind < KINDS.length && st.covered.includes(KINDS[st.kind]) && st.after === null) st.kind++;
    if (st.kind >= KINDS.length) {
      st.status = "done";
      st.finishedAt = now();
      await save(app, st);
      return true;
    }
    const kind = KINDS[st.kind];
    const rows = await nextRows(app, kind, st.after);
    if (!rows.length) {
      if (!st.covered.includes(kind)) st.covered.push(kind);
      st.kind++;
      st.after = null;
      await save(app, st);
      if (performance.now() - start >= budgetMs) return false;
      continue;
    }
    for (const row of rows) {
      try {
        await withinTx(app.db, async () => {
          await doHolder(app, st, ctx, kind, row);
          st.after = row.key;
          await save(app, st);
        });
      } catch (e) {
        // One material that cannot be done does not stop the rest.
        (st.kinds[kind] ??= blank()).errors++;
        st.after = row.key;
        await save(app, st);
        console.warn(`[omem] 补建 ${row.holder} 的引用锚失败：${(e as Error).message}`);
      }
      if (performance.now() - start >= budgetMs) return false;
    }
  }
}

// ------------------------------------------------------------------ running it

let SLICE_MS = 150;
/** Tests: a shorter slice (0: one material per slice). */
export function setBackfillSliceForTests(ms: number | null) {
  SLICE_MS = ms ?? 150;
}
const pause = () => new Promise<void>((r) => setTimeout(r, 10));
let active: { app: App; stop: boolean; done: Promise<void> } | null = null;

async function loop(app: App, st: BackfillState, me: { stop: boolean }) {
  // The first slice waits a turn too: the request that started it answers first ("running").
  await pause();
  const ctx = { repos: await repos(app) };
  try {
    while (!me.stop) {
      if (await backfillSlice(app, st, SLICE_MS, ctx)) {
        const r = report(st);
        console.log(`[omem] 引用锚补建完成：${r.totals.holders} 份材料建了 ${r.totals.anchors} 处锚，从 Git 补回 ${r.totals.repaired} 处失效引用，${r.totals.unrecoverable} 处补不回`);
        break;
      }
      await pause();
    }
  } catch (e) {
    st.status = "failed";
    st.error = (e as Error).message;
    try { await save(app, st); } catch { /* the database closed under it */ }
    console.warn(`[omem] 引用锚补建失败：${st.error}`);
  } finally {
    clearCaches();
  }
}

/**
 * Start the backfill (POST /api/cite-anchors/backfill). One cut short by a restart continues where it
 * was unless `fresh`; a finished, failed or stopped one starts over (materials anchored since are skipped).
 * While it runs, this says so and starts nothing.
 */
export async function startCiteBackfill(app: App, opts: { fresh?: boolean } = {}): Promise<{ started: boolean; state: BackfillState }> {
  if (active && active.app === app) return { started: false, state: (await citeBackfillState(app))! };
  const prev = await citeBackfillState(app);
  const st = prev && prev.status === "running" && !opts.fresh ? prev : fresh();
  await save(app, st);
  const me = { app, stop: false, done: Promise.resolve() };
  me.done = dbTurn(() => loop(app, st, me)).finally(() => { if (active === me) active = null; });
  active = me;
  return { started: true, state: st };
}

/**
 * At startup: started once if it never finished, and continued if a restart cut it short. A finished one
 * whose run did not have every kind there is now (kinds added since, docs/v2/context/cite-anchors.md §15) goes
 * through just those, keeping the report of the others. A failed or stopped one waits for the owner.
 */
export async function resumeCiteBackfill(app: App) {
  const st = await citeBackfillState(app);
  if (!st || st.status === "running") return (await startCiteBackfill(app)).started;
  if (st.status !== "done" || (active && active.app === app)) return false;
  const covered = coveredOf(st);
  const missing = KINDS.filter((k) => !covered.includes(k));
  if (!missing.length) return false;
  st.covered = covered;
  (st.extended ??= []).push({ at: now(), kinds: missing });
  st.status = "running";
  st.finishedAt = null;
  st.kind = KINDS.indexOf(missing[0]);
  st.after = null;
  await save(app, st);
  return (await startCiteBackfill(app)).started;
}

/** Stop after the slice in progress (`status: stopped`, or left `running` to continue at the next start when `keep`). */
export async function stopCiteBackfill(opts: { keep?: boolean } = {}) {
  const me = active;
  if (!me) return;
  me.stop = true;
  await me.done;
  const st = await citeBackfillState(me.app);
  if (st && st.status === "running" && !opts.keep) {
    st.status = "stopped";
    await save(me.app, st);
  }
}

/** Tests: wait for the run in progress. */
export const citeBackfillDone = () => active?.done ?? Promise.resolve();

// ------------------------------------------------------------------ the report

function driftSummary(d: Record<string, number>) {
  const offs = Object.entries(d).map(([k, n]) => [Number(k), n] as const).sort((a, b) => Math.abs(a[0]) - Math.abs(b[0]));
  const total = offs.reduce((s, [, n]) => s + n, 0);
  if (!total) return { moved: 0, median: null, max: null, down: 0, up: 0, buckets: {} as Record<string, number> };
  let seen = 0, median = 0;
  for (const [o, n] of offs) {
    seen += n;
    if (seen * 2 >= total) { median = Math.abs(o); break; }
  }
  const buckets: Record<string, number> = { "1-5": 0, "6-20": 0, "21-100": 0, ">100": 0 };
  for (const [o, n] of offs) {
    const a = Math.abs(o);
    buckets[a <= 5 ? "1-5" : a <= 20 ? "6-20" : a <= 100 ? "21-100" : ">100"] += n;
  }
  return {
    moved: total, median, max: Math.abs(offs[offs.length - 1][0]),
    /** Passages now further down (lines added above them) and further up. */
    down: offs.filter(([o]) => o > 0).reduce((s, [, n]) => s + n, 0), up: offs.filter(([o]) => o < 0).reduce((s, [, n]) => s + n, 0),
    buckets,
  };
}

function report(st: BackfillState) {
  const kinds = Object.fromEntries(KINDS.filter((k) => st.kinds[k]).map((k) => {
    const { drift, ...rest } = st.kinds[k]!;
    return [k, { ...rest, drift: driftSummary(drift) }];
  }));
  const sum = (f: (r: KindReport) => number) => KINDS.reduce((s, k) => s + (st.kinds[k] ? f(st.kinds[k]!) : 0), 0);
  return {
    status: st.status, startedAt: st.startedAt, updatedAt: st.updatedAt, finishedAt: st.finishedAt, error: st.error,
    at: st.status === "running" ? { kind: KINDS[st.kind] ?? null, after: st.after } : null,
    covered: coveredOf(st), extended: st.extended ?? [],
    kinds,
    totals: { holders: sum((r) => r.holders), anchors: sum((r) => r.anchors), oldCommit: sum((r) => r.oldCommit), moved: sum((r) => r.states.moved), changed: sum((r) => r.states.changed), dead: sum((r) => r.dead), repaired: sum((r) => r.repaired), unrecoverable: sum((r) => r.unrecoverable) },
    repairedVia: st.repairedVia,
    unrecoverable: st.lost, unrecoverableTotal: st.lostTotal,
  };
}

/** GET /api/cite-anchors/backfill: the last (or current) run's report, and the anchors it left, by origin and state. */
export async function citeBackfillReport(app: App) {
  const st = await citeBackfillState(app);
  const stored = await all<{ origin: string; state: CiteState; n: number }>(app.db, "select origin, state, count(*) as n from cite_anchors where origin is not null group by origin, state");
  const anchors: Record<string, Partial<Record<CiteState, number>>> = {};
  for (const r of stored) (anchors[r.origin] ??= {})[r.state] = r.n;
  if (!st) return { status: "never" as const, running: false, anchors };
  return { ...report(st), running: !!active && active.app === app, anchors };
}
