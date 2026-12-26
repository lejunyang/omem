import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx, dbTurn, dbStart } from "../../../core/db.ts";
import { defaultBaseRefAsync, fetchBranchAsync, listBranches, git, gitAsync, gitBlobBatchAsync, repoRefsAsync, resolveRefAsync } from "../../../core/git.ts";
import { findSpace, getSpace, listSpaces, type Space } from "../../../core/spaces.ts";
import { HttpError, json, now } from "../../../core/util.ts";
import { resolveCodeRefs } from "../../../context/sources/code/callgraph.ts";
import { mergeSources } from "../../../context/sources/links/duplicates.ts";
import { baselineRefAsync, codeIndexConfig } from "../../../context/sources/code/code-baseline.ts";
import { purgeSources, upsertSource } from "../../../context/sources/store.ts";
import { ensureGrammars } from "../../../context/sources/code/treesitter.ts";
import { changeBase } from "./code-branch.ts";
import { leavesTree } from "./workspaces.ts";

/**
 * The files a delegated coding run changed, searchable while its worktree exists; and the files
 * an existing branch changed, searchable until the index is removed.
 *
 * Each one gets a temporary space (kind `worktree`) over its repository holding only the added or
 * modified files, plus the list of deleted ones. Searching it together with the repository shows
 * the code as it is there: search.ts hides the repository's copies of the files it changed or
 * deleted, without copying the whole repository. Removing a delegation's worktree (apply,
 * discard, or deleting it by hand) drops its space; a branch index goes when it is removed or the
 * branch is gone.
 */

/** `ref` / `tip`: the existing branch a branch review checked out (detached; `branch` is then empty). */
/**
 * `start`: the target branch's commit the work began from; `syncHead`: after a sync (code-sync.ts),
 * the last of the commits it added on top of `start`, delivered by fast-forward on apply.
 */
/** `slot`: a reusable worktree lent to the run (workspaces.ts); `path` is then a link to it. */
export type WorktreeRef = { space: string; path: string; branch: string; base: string; ref?: string; tip?: string; baseRef?: string; targetBranch?: string | null; start?: string; syncHead?: string; slot?: string; inPlace?: boolean;
  /** On a work branch (code-branch.ts): `branch` gets commits; `newBranch` made by this delegation; `cutFrom` the branch it left; `pending` commits not yet on the branch. */
  commits?: boolean; newBranch?: boolean; cutFrom?: string; pending?: string;
  /** An existing branch reused as the work branch: the origin copy's commit the comparison starts from
   * (changeBase), moved forward when a sync pulls origin in; `diffBaseNext`: such a move waiting for a stopped sync to finish. */
  diffBase?: string; diffBaseNext?: string };
/** A delegation's worktree (`runId`, `path`) or a branch index (`branch`, `commit`), both over repository `repo`. */
type WorktreeSettings = { runId?: string; repo: string; path?: string; base: string; branch?: string; baseRef?: string; commit?: string; deleted?: string[];
  /** A branch index: the commit's date, and when a search or a review last asked for it (expiry, code-index.ts). */
  committedAt?: string | null; usedAt?: string;
  /** Being dropped (dropWorktreeSpace), since then: no longer anyone's index, its rows still going. */
  dropping?: string;
  /** An ancestry check interrupted by a restart still has the refs needed to preserve citations. */
  mergeCheck?: { branch: string; commit: string; baseRef: string };
  /** Set with `dropping`: the repository its branch was merged into, whose files its copies become aliases of. */
  mergedInto?: string | null };

const MAX_BYTES = 1_000_000;

export const worktreeSpaceId = (runId: string, repo: string) => `wt-${runId}-${repo}`;

/** The space row of an index over `repo`: created, or its name, description and settings refreshed. */
async function saveIndexSpace(app: App, id: string, name: string, description: string, settings: WorktreeSettings) {
  const at = now();
  await run(
    app.db,
    `insert into spaces(id,name,kind,description,root_path,settings,created_at,updated_at) values(?,?,'worktree',?,null,?,?,?)
     on conflict(id) do update set name = excluded.name, description = excluded.description, settings = excluded.settings, updated_at = excluded.updated_at`,
    id,
    name,
    description,
    JSON.stringify(settings),
    at,
    at,
  );
}

const docKind = (rel: string) => (/\.(md|markdown|mdx|txt|rst|adoc)$/i.test(rel) ? "doc" : "code");

/** How long one go at the main thread may take while indexing or dropping an index; then it lets the rest run. */
let SLICE_MS = 150;
/** Tests: a shorter slice (0: one source per slice, nothing at once). */
export function setIndexSliceForTests(ms: number | null) {
  SLICE_MS = ms ?? 150;
}
const pause = () => new Promise<void>((r) => setTimeout(r, 10));

/**
 * Copies leaving a branch index whose branch is merged into its base (`repoId`; null: not merged, they
 * are purged). The repository now has those files: what pointed at a copy — `src:<id>` in pages,
 * memories, designs, notes — moves to the repository's file of the same path and the old id becomes an
 * alias of it (sources/duplicates.ts `mergeSources`, notes re-anchored to their passage), so citations
 * keep resolving. The copy itself goes; the alias records the commit it was read from, where the text
 * cited is still in Git. A copy whose path the repository has not: purged. How many went, within `budgetMs`.
 */
async function retireCopies(app: App, repoId: string | null, ids: string[], budgetMs = Infinity) {
  if (!repoId) return purgeSources(app, ids, budgetMs);
  const start = performance.now();
  let n = 0;
  for (const id of ids) {
    const s = await one<{ uri: string; meta: string; deleted_at: string | null }>(app.db, "select uri, meta, deleted_at from sources where id = ?", id);
    const keep = s && !s.deleted_at ? await one<{ id: string }>(app.db, "select id from sources where space_id = ? and uri = ? and deleted_at is null", repoId, s.uri) : null;
    if (s && keep)
      await tx(app.db, async () => {
        if (await mergeSources(app, id, keep.id, "branch-merged"))
          await run(app.db, "update source_aliases set detail = json_set(detail, '$.commit', ?, '$.uri', ?) where alias_id = ?", json<{ commit?: string }>(s.meta, {}).commit ?? null, s.uri, id);
      });
    await purgeSources(app, [id]);
    n++;
    if (performance.now() - start >= budgetMs) break;
  }
  return n;
}

/** The repository a branch index's branch is merged into (its commit is on the base), else null. */
async function mergedRepo(app: App, st: WorktreeSettings): Promise<string | null> {
  if (!st.branch || st.runId || !st.commit || !st.baseRef) return null;
  const root = (await findSpace(app, st.repo))?.rootPath;
  const base = root && existsSync(root) ? await resolveRefAsync(root, st.baseRef) : null;
  return root && base && (await gitAsync(root, ["merge-base", "--is-ancestor", st.commit, base.commit])).ok ? st.repo : null;
}

/**
 * Index `files` (path → reader returning the text, or null when too big or binary) into space `id`,
 * dropping what is no longer there (`mergedInto`: a branch merged into that repository, see retireCopies).
 */
async function indexFiles(app: App, id: string, files: [string, () => string | null | Promise<string | null>][], meta: Record<string, unknown>, mergedInto: string | null = null) {
  const keep = new Set<string>();
  await ensureGrammars(files.map(([rel]) => rel));
  // A delegation over a large repository changes thousands of files: indexed in slices, so the
  // service answers meanwhile.
  let slice = performance.now();
  for (const [rel, read] of files) {
    if (performance.now() - slice > SLICE_MS) {
      await pause();
      slice = performance.now();
    }
    try {
      const text = await read();
      if (text === null) continue;
      await upsertSource(app, { spaceId: id, kind: docKind(rel), uri: rel, title: rel, text, meta });
      keep.add(rel);
    } catch {
      // unreadable: leave it out
    }
  }
  const stale = (await all<{ id: string; uri: string }>(app.db, "select id, uri from sources where space_id = ?", id)).filter((s) => !keep.has(s.uri)).map((s) => s.id);
  for (let i = 0; i < stale.length; ) {
    i += await retireCopies(app, mergedInto, stale.slice(i, i + 500), SLICE_MS);
    if (i < stale.length) await pause();
  }
  await resolveCodeRefs(app, id);
  await app.emit({ type: "changed", entity: "space", id });
  return keep.size;
}

/** Read a branch or coding round from one commit, regardless of edits still in the checkout. */
async function committedFiles(root: string, commit: string, added: string[]) {
  // Check sizes in one process, then read bounded batches rather than starting Git per file.
  // Newlines cannot be represented in cat-file's line protocol; those paths use single reads.
  const objects = added.filter((rel) => !rel.includes("\n")).map((rel) => `${commit}:./${rel}`);
  const checked = objects.length ? await gitAsync(root, ["cat-file", "--batch-check"], { input: objects.join("\n") + "\n" }) : null;
  const sizes = new Map<string, { size: number; type: string }>();
  if (checked?.ok) checked.stdout.trimEnd().split("\n").forEach((line, i) => {
    const [, type, bytes] = line.split(" ");
    if (bytes) sizes.set(objects[i], { size: Number(bytes), type });
  });
  const readable = objects.filter((object) => {
    const info = sizes.get(object);
    return info?.type === "blob" && info.size > 0 && info.size <= MAX_BYTES;
  });
  const batchOf = new Map(readable.map((object, i) => [object, Math.floor(i / 100)]));
  let batch = -1;
  let blobs = new Map<string, Buffer>();
  return added.map((rel): [string, () => Promise<string | null>] => [rel, async () => {
    const object = `${commit}:./${rel}`;
    const size = sizes.get(object)?.size ?? Number((await gitAsync(root, ["cat-file", "-s", object])).stdout.trim());
    if (!size || size > MAX_BYTES) return null;
    const next = batchOf.get(object);
    if (next !== undefined && next !== batch) {
      // Only one batch stays in memory, even when a branch changes thousands of large files.
      blobs = await gitBlobBatchAsync(root, readable.slice(next * 100, (next + 1) * 100));
      batch = next;
    }
    const buf = blobs.get(object);
    const text = buf ? buf.toString("utf8") : await gitAsync(root, ["show", object]).then((r) => r.ok ? r.stdout : null);
    return text === null || text.slice(0, 8000).includes("\0") ? null : text;
  }]);
}

/** Index (or re-index) the files changed in one worktree since its base commit. */
export async function indexWorktree(app: App, runId: string, wt: WorktreeRef): Promise<{ space: string; files: number }> {
  const repo = await getSpace(app, wt.space);
  const id = worktreeSpaceId(runId, repo.id);
  // Never stage the files a repository check left outside a completed round's commit.
  const commit = wt.commits ? git(wt.path, ["rev-parse", "--verify", "HEAD"]).stdout.trim() : "";
  if (wt.commits && !commit) throw new Error(`找不到 ${wt.space} 本轮的提交`);
  if (!commit) git(wt.path, ["add", "-A"]);
  const base = commit ? changeBase(wt.path, wt, commit) : wt.base;
  const range = commit ? [base, commit] : ["--cached", base];
  const names = (filter: string) => git(wt.path, ["diff", "--name-only", "--no-renames", `--diff-filter=${filter}`, "-z", ...range]).stdout.split("\0").filter(Boolean);
  await saveIndexSpace(
    app,
    id,
    wt.ref ? `${repo.name} · 分支 ${wt.ref}` : `${repo.name} · 交办 ${runId.slice(-6)}`,
    wt.ref
      ? `分支评审 ${runId} 检出的 ${repo.id} 分支 ${wt.ref}（${(wt.tip ?? "").slice(0, 8)}）相对 ${wt.baseRef ?? wt.base.slice(0, 8)} 改过的文件；和 ${repo.id} 一起检索时以这里为准。评审工作区删除后这个空间连同索引一起删除。`
      : `交办运行 ${runId} 在 ${repo.id} 里改过的文件（只含新增和修改的文件，其余以 ${repo.id} 为准）。工作区删除后这个空间连同索引一起删除。`,
    { runId, repo: repo.id, path: wt.path, base, deleted: names("D") },
  );
  const added = names("ACM");
  const files = commit ? await committedFiles(wt.path, commit, added) : added.map((rel): [string, () => string | null] => [rel, () => {
    const full = join(wt.path, rel);
    if (leavesTree(wt.path, full) || statSync(full).size > MAX_BYTES) return null;
    const buf = readFileSync(full);
    return buf.subarray(0, 8000).includes(0) ? null : buf.toString("utf8");
  }]);
  return { space: id, files: await indexFiles(app, id, files, { worktree: runId, repo: repo.id }) };
}

export const branchSpaceId = (repo: string, branch: string) =>
  `br-${repo}-${branch.replace(/[^\w.-]+/g, "-").slice(0, 40)}-${createHash("sha1").update(branch).digest("hex").slice(0, 6)}`;

export type BranchIndex = { space: string; repo: string; branch: string; baseRef: string; base: string; commit: string; files: number; deleted: number; refreshed: boolean };

/**
 * Index an existing branch of a repository space: the files it added or changed since it left
 * `base` (default: origin's default branch), read from the commit (`git show`), no checkout. Only
 * re-reads when the branch or the base moved. `fetch` first updates both from origin.
 */
export async function indexBranch(app: App, repoId: string, branch: string, opts: { base?: string; fetch?: boolean; touch?: boolean; refs?: Map<string, string> | null } = {}): Promise<BranchIndex> {
  const repo = await getSpace(app, repoId);
  const root = repo.rootPath;
  if (repo.kind === "worktree" || !root || !existsSync(root) || (opts.refs == null && !(await gitAsync(root, ["rev-parse", "--git-dir"])).ok)) throw new HttpError(400, `空间 ${repoId} 没有关联 Git 仓库`);
  const id = branchSpaceId(repo.id, branch);
  const before = (await findSpace(app, id))?.settings as WorktreeSettings | undefined;
  // Compared with the repository's baseline when it has one (docs/v2/context/code-index.md), else origin's default branch.
  const baseRef = opts.base ?? before?.baseRef ?? await repoBaseline(repo, opts.refs) ?? await defaultBaseRefAsync(root, opts.refs);
  if (!baseRef) throw new HttpError(400, `${repoId} 找不到默认分支（main / master），请指定 base`);
  if (opts.fetch) {
    for (const name of new Set([branch, baseRef])) {
      const f = await fetchBranchAsync(root, name);
      if (!f.ok && !await resolveRefAsync(root, name)) throw new HttpError(400, `从 origin 拉取 ${name} 失败：${f.stderr.trim().slice(0, 300)}`);
    }
  }
  const refs = opts.fetch ? undefined : opts.refs;
  const tip = await resolveRefAsync(root, branch, refs);
  if (!tip) throw new HttpError(404, `${repoId} 里没有分支 ${branch}${opts.fetch ? "" : "（远端新建的分支先拉取：fetch）"}`);
  const baseTip = await resolveRefAsync(root, baseRef, refs);
  if (!baseTip) throw new HttpError(404, `${repoId} 里没有 ${baseRef}`);
  const mb = await gitAsync(root, ["merge-base", baseTip.commit, tip.commit]);
  if (!mb.ok) throw new HttpError(400, `${branch} 和 ${baseRef} 没有共同的提交`);
  const base = mb.stdout.trim();
  const usedAt = opts.touch === false ? before?.usedAt : now();
  if (before && before.commit === tip.commit && before.base === base && before.baseRef === baseRef) {
    if (usedAt !== before.usedAt) await run(app.db, "update spaces set settings = json_set(settings, '$.usedAt', ?) where id = ?", usedAt ?? null, id);
    const files = (await one<{ n: number }>(app.db, "select count(*) n from sources where space_id = ?", id))!.n;
    return { space: id, repo: repo.id, branch, baseRef, base, commit: tip.commit, files, deleted: before.deleted?.length ?? 0, refreshed: false };
  }
  // Paths relative to the space's directory, which may be a folder inside the repository (`--relative`, `<commit>:./path`).
  const changes = (await gitAsync(root, ["diff", "--name-status", "--no-renames", "--relative", "-z", base, tip.commit])).stdout.split("\0").filter(Boolean);
  const added: string[] = [];
  const deleted: string[] = [];
  for (let i = 0; i + 1 < changes.length; i += 2) (changes[i] === "D" ? deleted : added).push(changes[i + 1]);
  const committedAt = (await gitAsync(root, ["show", "-s", "--format=%cI", tip.commit])).stdout.trim() || null;
  await saveIndexSpace(app, id, `${repo.name} · 分支 ${branch}`,
    `${repo.id} 的分支 ${branch}（${tip.commit.slice(0, 8)}）相对 ${baseRef} 改过的文件；和 ${repo.id} 一起检索时以这里为准，其余文件以 ${repo.id} 为准。`,
    { repo: repo.id, branch, baseRef, base, commit: tip.commit, deleted, committedAt, ...(usedAt ? { usedAt } : {}) });
  const files = await committedFiles(root, tip.commit, added);
  // Merged into the base (its tip is where they meet): the copies' files are in the repository now.
  const n = await indexFiles(app, id, files, { branch, repo: repo.id, commit: tip.commit }, base === tip.commit ? repo.id : null);
  return { space: id, repo: repo.id, branch, baseRef, base, commit: tip.commit, files: n, deleted: deleted.length, refreshed: true };
}

/** 查已有分支不用开编码；显式刷新会联系远端并改本地引用。 */
export async function readRepositoryBranches(root: string, fetch = false) {
  if (fetch) {
    if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭，不能刷新分支");
    await fetchBranchAsync(root, "*");
  }
  return listBranches(root);
}

/** Branch indexes over a repository space (or all of them). */
export async function branchIndexes(app: App, repoId?: string): Promise<(Space & { settings: WorktreeSettings })[]> {
  return (await listSpaces(app, { worktrees: true })).filter((s): s is Space & { settings: WorktreeSettings } => {
    const st = s.settings as WorktreeSettings;
    return s.kind === "worktree" && !!st.branch && !st.runId && (!repoId || st.repo === repoId);
  });
}

/** The repository space a worktree or branch index is over (null for any other space). */
export async function overlayRepo(app: App, id: string): Promise<string | null> {
  const s = await findSpace(app, id);
  return s?.kind === "worktree" ? ((s.settings as WorktreeSettings).repo ?? null) : null;
}

const dropping = new Map<string, Promise<void>>();
const dropChecks = new Map<string, Promise<void>>();

/** Wait for ancestry and the first slice, leaving a large purge to continue in the background. */
export async function startDropWorktreeSpace(app: App, id: string) {
  await dbStart(() => dropWorktreeSpace(app, id));
  await dropChecks.get(id);
}

/**
 * Drop a worktree space and its index. A delegation's index over a large repository holds thousands
 * of files; purging them in one go held the main thread for minutes (applying a delegation in the
 * plugin's repository: three minutes). What fits in a slice goes at once; the rest a slice at a time,
 * and the promise settles when the space is gone (it never rejects). Until then the space is no
 * longer anyone's index (no run, no branch): searches and reviews stop finding it, indexing the same
 * branch again takes it over, and after a restart expireOverlays finishes the job.
 */
export async function dropWorktreeSpace(app: App, id: string): Promise<void> {
  const busy = dropping.get(id);
  if (busy) return busy;
  const s = await one<{ kind: string; settings: string }>(app.db, "select kind, settings from spaces where id = ?", id);
  if (!s || s.kind !== "worktree") return Promise.resolve();
  await run(app.db, "delete from space_members where space_id = ?", id);
  await run(app.db, "delete from space_relations where space_a = ? or space_b = ?", id, id);
  const st = json<WorktreeSettings>(s.settings, { repo: "", base: "" });
  // A branch merged into its base: its copies become aliases of the repository's files (retireCopies).
  const mergeCheck = st.mergeCheck ?? (!st.dropping && st.branch && !st.runId && st.commit && st.baseRef ? { branch: st.branch, commit: st.commit, baseRef: st.baseRef } : null);
  if (!st.dropping) await run(app.db, "update spaces set settings = ? where id = ?", JSON.stringify({ repo: st.repo, base: st.base, dropping: now(), mergedInto: null, ...(mergeCheck ? { mergeCheck } : {}) }), id);
  if (mergeCheck) {
    let checked!: () => void;
    const ready = new Promise<void>((resolve) => { checked = resolve; });
    dropChecks.set(id, ready);
    let pending!: Promise<void>;
    pending = dbTurn(async () => {
      try {
        const mergedInto = await mergedRepo(app, { ...st, ...mergeCheck });
        const current = json<WorktreeSettings>((await one<{ settings: string }>(app.db, "select settings from spaces where id = ?", id))?.settings, { repo: "", base: "" });
        if (!current.dropping) return;
        const { mergeCheck: _check, ...settings } = current;
        await run(app.db, "update spaces set settings = ? where id = ?", JSON.stringify({ ...settings, mergedInto }), id);
        dropping.delete(id);
        const done = dbTurn(() => dropWorktreeSpace(app, id));
        checked();
        await done;
      } catch (e) {
        console.warn(`[omem] 删除索引 ${id} 没有做完（之后再接着删）：${(e as Error).message}`);
      } finally {
        checked();
        if (dropChecks.get(id) === ready) dropChecks.delete(id);
        if (dropping.get(id) === pending) dropping.delete(id);
      }
    });
    dropping.set(id, pending);
    return pending;
  }
  const start = performance.now();
  while (performance.now() - start < SLICE_MS) if (await dropSlice(app, id)) return Promise.resolve();
  const before = line;
  const p = dbTurn(async () => {
    try {
      await before;
      for (;;) {
        await pause();
        if (!json<WorktreeSettings>((await one<{ settings: string }>(app.db, "select settings from spaces where id = ?", id))?.settings, { repo: "", base: "" }).dropping) return;
        if (await dropSlice(app, id)) return;
      }
    } catch (e) {
      console.warn(`[omem] 删除索引 ${id} 没有做完（之后再接着删）：${(e as Error).message}`);
    } finally {
      dropping.delete(id);
    }
  });
  dropping.set(id, p);
  line = p;
  return p;
}
/** What does not fit in the first slice goes one index after another: fifty at once would leave nobody else a gap to write in. */
let line: Promise<void> = Promise.resolve();

/** One slice of dropping space `id`: true once the space itself is gone. */
async function dropSlice(app: App, id: string) {
  const ids = (await all<{ id: string }>(app.db, "select id from sources where space_id = ? limit 500", id)).map((r) => r.id);
  if (ids.length) {
    const st = json<WorktreeSettings>((await one<{ settings: string }>(app.db, "select settings from spaces where id = ?", id))?.settings, { repo: "", base: "" });
    await retireCopies(app, st.mergedInto ?? null, ids, SLICE_MS);
    return false;
  }
  await run(app.db, "delete from spaces where id = ?", id);
  await app.emit({ type: "changed", entity: "space", id });
  return true;
}

/**
 * The indexes of a delegation's or branch review's worktrees, every round's: each round indexes under
 * its own run id (wt-<round>-<repo>), and asking with any round finds them all. Dropping only the
 * applied or first round's left the other rounds' spaces behind for good when the worktree path
 * stayed (a reused slot, a work branch's worktree).
 */
export async function worktreeSpacesOf(app: App, runId: string): Promise<Space[]> {
  const r = await one<{ id: string; input: string }>(app.db, "select id, input from runs where id = ?", runId);
  const root = r ? ((JSON.parse(r.input || "{}") as { continueFrom?: string }).continueFrom ?? r.id) : runId;
  const rounds = new Set([runId, root, ...(await all<{ id: string }>(app.db, "select id from runs where json_extract(input, '$.continueFrom') = ?", root)).map((x) => x.id)]);
  return (await listSpaces(app, { worktrees: true })).filter((s) => s.kind === "worktree" && rounds.has(String((s.settings as WorktreeSettings).runId ?? "")));
}

/**
 * The worktree indexes this run belongs with: it is a round of a delegation or branch review, or a
 * run started under one (a review check, a helper). Searches of such a run include them; others see
 * only the repositories' baselines (docs/v2/context/code-index.md).
 */
export async function runOverlaySpaces(app: App, runId: string | null | undefined): Promise<string[]> {
  const out = new Set<string>();
  let id: string | null | undefined = runId;
  for (let depth = 0; id && depth < 6; depth++) {
    const r = await one<{ id: string; kind: string; parent_id: string | null }>(app.db, "select id, kind, parent_id from runs where id = ?", id);
    if (!r) break;
    if (r.kind === "code" || r.kind === "review") for (const s of await worktreeSpacesOf(app, r.id)) out.add(s.id);
    id = r.parent_id;
  }
  return [...out];
}

/** The ref a repository space's index follows, when it is indexed from a baseline. */
async function repoBaseline(repo: Space, refs?: Map<string, string> | null) {
  const c = codeIndexConfig(repo);
  return c.mode === "baseline" && repo.rootPath ? baselineRefAsync(repo.rootPath, c, refs) : null;
}

/** Worktree spaces whose worktree is gone (removed by hand, or the run was cleaned up); branch indexes whose repository or branch is gone. */
export async function sweepWorktreeSpaces(app: App): Promise<number> {
  const getRefs = refReader();
  let n = 0;
  for (const s of await listSpaces(app, { worktrees: true })) {
    if (s.kind !== "worktree") continue;
    const st = s.settings as WorktreeSettings;
    // Already going (dropWorktreeSpace); expireOverlays picks one up again after a restart.
    if (st.dropping) continue;
    if (st.branch && !st.runId) {
      const root = (await findSpace(app, st.repo))?.rootPath;
      if (root && existsSync(root) && await resolveRefAsync(root, st.branch, await getRefs(root))) continue;
    } else if (st.path && existsSync(st.path)) continue;
    await startDropWorktreeSpace(app, s.id);
    n++;
  }
  return n;
}

/** Re-read branch indexes whose branch moved (repository sync). */
export async function refreshBranchIndexes(app: App) {
  const getRefs = refReader();
  for (const s of await branchIndexes(app)) {
    try {
      const root = (await findSpace(app, s.settings.repo))?.rootPath;
      await indexBranch(app, s.settings.repo, s.settings.branch!, { base: s.settings.baseRef, touch: false, refs: root ? await getRefs(root) : null });
    } catch (e) {
      console.warn(`[omem] 更新分支索引 ${s.id} 失败：${(e as Error).message}`);
    }
  }
}

/** Spaces inside one repository or worktrees share a ref listing for this refresh only. */
function refReader() {
  const roots = new Map<string, Promise<Map<string, string> | null>>();
  const repos = new Map<string, Promise<Map<string, string> | null>>();
  return (root: string) => {
    let pending = roots.get(root);
    if (!pending) {
      pending = (async () => {
        const common = await gitAsync(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
        const key = common.ok ? common.stdout.trim() : root;
        let refs = repos.get(key);
        if (!refs) { refs = repoRefsAsync(root); repos.set(key, refs); }
        return refs;
      })();
      roots.set(root, pending);
    }
    return pending;
  };
}
