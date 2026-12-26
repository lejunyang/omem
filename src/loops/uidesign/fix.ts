/**
 * The style-only delegation (docs/v2/loops/ui-design.md §7, §10): after a walkthrough, the styles and
 * component props on a development branch are fixed without the full coding loop. It is an ordinary
 * delegation (agents/code.ts) with its switches set: no check before coding, no design, only the
 * functional review, gone through once for the whole batch; its task says only styles and props change, and
 * carries the request and the findings (file, line, value, what is expected and suggested).
 *
 * The host keeps it to the repository's `uidesign.fixPaths`: when the coder's turn ends, the files the
 * turn changed must all be inside them; a turn that went outside is undone (its commits and changes
 * taken back) and the coder is told which files and goes again; twice in a row and the delegation
 * stops and the person who started it is told.
 *
 * The work goes onto a new branch `fix/…` cut from the branch named, never onto that branch or the
 * main line. Who may: the owner, and members with `uidesign.fix` on the repository (a limited exception
 * to “only the owner delegates coding”); a member's runs are kept in the sandbox and on their own AI
 * account first, as any member's run. When the delegation is done, the findings it was given are
 * checked again in its workspace and the ones gone are marked `fixed`.
 */
import { seqMap } from "../../core/seq.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { App, AppEvent } from "../../core/app.ts";
import { one, dbBegun, dbTurn, dbTurnAtFirstQuery } from "../../core/db.ts";
import { git, resolveRef } from "../../core/git.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { getSpace } from "../../core/spaces.ts";
import { accessibleSpaces, OWNER, userName } from "../../core/users.ts";
import { HttpError, newId, truncate } from "../../core/util.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { getRun, setRunOutput } from "../../kernel/agent/run/runs.ts";
import { workDirOf } from "../coding/branch/workspaces.ts";
import type { WorktreeRef } from "../coding/branch/worktree-index.ts";
import { fixPathsOf, inProtoPaths } from "./protos/repo-proto.ts";

/** What a style-only delegation's first run keeps in its input: where it may write and what it was for. */
export type FixMark = {
  repo: string;
  /** The branch it was asked on, and the new branch the work goes to. */
  from: string;
  branch: string;
  paths: string[];
  findings: string[];
  by: string;
};

/** How many turns in a row may go outside the paths before the delegation stops. */
export const FIX_STRIKES = 2;

export async function fixOf(app: App, rootId: string): Promise<FixMark | null> {
  try {
    return ((await getRun(app, rootId)).input.uidesignFix as FixMark | undefined) ?? null;
  } catch {
    return null;
  }
}

/** May this person start a style-only delegation in this repository. */
export async function mayFix(app: App, userId: string, repo: string) {
  return userId === OWNER || await can(app, userId, "uidesign.fix", repo);
}

type FindingRow = { id: string; space_id: string; rule: string; level: string; file: string | null; line: number | null; node: string | null; expected: string | null; actual: string | null; fix: string | null; status: string };

/** The findings asked for, each one the person may read; unknown or unreadable ones are refused by id. */
async function findingsFor(app: App, userId: string, ids: string[]): Promise<FindingRow[]> {
  const spaces = await accessibleSpaces(app, userId);
  const rows: FindingRow[] = [];
  const missing: string[] = [];
  for (const id of [...new Set(ids)].slice(0, 200)) {
    const r = await one<FindingRow>(app.db, "select id, space_id, rule, level, file, line, node, expected, actual, fix, status from uidesign_findings where id = ?", id);
    if (!r || (spaces && !spaces.includes(r.space_id))) missing.push(id);
    else rows.push(r);
  }
  if (missing.length) throw new HttpError(404, `没有这些问题（或你看不了）：${missing.join("、")}。问题 id 是 uidesign_findings 列出的那一列（ufd…）`);
  return rows;
}

const findingLine = (f: FindingRow) => {
  const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : f.node ? `页面节点 ${f.node}` : "（没有位置）";
  return `- [${f.id}] ${f.level === "error" ? "错" : f.level === "warn" ? "提醒" : "规范"} ${f.rule} ${where}：现在 ${f.actual ?? "—"}${f.expected ? `，期望 ${f.expected}` : ""}${f.fix ? `；建议：${f.fix}` : ""}`;
};

/** A name for the new branch: `fix/<the branch's last part>-<short id>`. */
function fixBranchName(root: string, from: string): string {
  const tail = from.replace(/^refs\/heads\//, "").replace(/^origin\//, "").split("/").pop()!.replace(/[^\w.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 40) || "branch";
  for (let i = 0; i < 5; i++) {
    const name = `fix/${tail}-${newId("").slice(-6).toLowerCase()}`;
    if (git(root, ["check-ref-format", `refs/heads/${name}`]).ok && !resolveRef(root, `refs/heads/${name}`)) return name;
  }
  throw new HttpError(500, "没能起一个新的 fix/ 分支名");
}

export type FixInput = {
  userId: string;
  repoSpace: string;
  /** The development branch to fix (local or on origin). */
  branch: string;
  request?: string;
  /** Finding ids (uidesign_findings) whose file, line, value and suggestion go into the task. */
  findings?: string[];
  itemId?: string;
  /** The run it was asked from (the assistant's turn), so the results come back there. */
  parentRunId?: string | null;
};

/**
 * Start a style-only delegation: checked here (who may, the paths, a member's sandbox, the branch),
 * the new branch `fix/…` cut at the named branch's tip, then one delegation queued on it.
 */
export async function startFix(app: App, a: FixInput): Promise<{ runId: string; branch: string; task: string }> {
  const request = a.request?.trim() ?? "";
  if (!request && !a.findings?.length) throw new HttpError(400, "写清要改什么（request），或给检查里的问题（findings）");
  const repo = await getSpace(app, a.repoSpace);
  const spaces = await accessibleSpaces(app, a.userId);
  if (spaces && !spaces.includes(repo.id)) throw new HttpError(404, `没有这个空间：${a.repoSpace}`);
  if (repo.kind !== "repo" || !repo.rootPath) throw new HttpError(400, `空间 ${repo.id} 不是关联了 Git 目录的仓库空间`);
  if (!await mayFix(app, a.userId, repo.id)) throw new HttpError(403, `${await userName(app, a.userId)}在 ${repo.name} 没有“只改样式的交办”的权限（uidesign.fix），请本人在成员设置里按仓库打开`);
  const paths = fixPathsOf(repo);
  if (!paths?.length) throw new HttpError(400, `仓库空间 ${repo.name}（${repo.id}）还没有配 uidesign.fixPaths（只改样式的交办可以改的路径，如 src/**/*.vue、src/styles/**）：没配的仓库不能用这个工具`);
  if (a.userId !== OWNER) {
    const { sandboxSupport } = await import("../../kernel/agent/sandbox/sandbox.ts");
    const sb = sandboxSupport();
    if (!sb.ok) throw new HttpError(403, `成员发起的只改样式的交办要在沙箱里跑，这台机器不能把成员的运行放进沙箱（${sb.reason ?? "没有可用的沙箱"}），请本人发起`);
  }
  const root = repo.rootPath;
  const from = a.branch.trim();
  const start = resolveRef(root, from);
  if (!start) throw new HttpError(404, `${repo.id} 里没有分支 ${from}；用 list_branches 查看`);
  const rows = a.findings?.length ? await findingsFor(app, a.userId, a.findings) : [];
  // The item, when the person may write it; another repository than the item's code makes it background only.
  let itemId: string | undefined;
  let contextItemId: string | undefined;
  if (a.itemId) {
    const { findItem } = await import("../../context/items/store.ts");
    const { itemAccess } = await import("../../context/items/access.ts");
    const item = await findItem(app, a.itemId);
    if (!item || !await itemAccess(app, a.userId, item, "read")) throw new HttpError(404, `没有这个事项：${a.itemId}`);
    if (await itemAccess(app, a.userId, item, "write")) {
      const { workItem } = await import("../../context/items/work/materials.ts");
      ({ itemId, contextItemId } = await workItem(app, a.itemId, [repo.id]));
    }
  }
  const branch = fixBranchName(root, from);
  const made = git(root, ["branch", branch, start.commit]);
  if (!made.ok) throw new HttpError(409, `没能建分支 ${branch}：${made.stderr.trim().slice(0, 300)}`);
  const task = fixTask({ repo: repo.name, from, branch, startCommit: start.commit, paths, request, findings: rows, by: a.userId === OWNER ? "本人" : await userName(app, a.userId) });
  const { homeSpace } = await import("../coding/code.ts");
  const { queueCodeWork } = await import("../coding/code-delegate.ts");
  const mark: FixMark = { repo: repo.id, from, branch, paths, findings: rows.map((r) => r.id), by: a.userId };
  let r;
  try {
    r = await queueCodeWork(app, {
      spaceId: await homeSpace(app, undefined, itemId, [repo.id]),
      title: truncate(`只改样式：${request.split("\n")[0] || `${rows.length} 个界面问题`}`, 80),
      input: {
        task, repos: [repo.id], fromBranches: { [repo.id]: branch },
        // Its own switches: no check before coding, no design, one pass of the functional review (its guard's reviewOnce), no task loop.
        taskMode: false, preCheck: false, design: "never",
        ...(itemId ? { itemId } : {}), ...(contextItemId ? { contextItemId } : {}),
        uidesignFix: mark,
      },
      ...(a.parentRunId ? { parentId: a.parentRunId } : {}),
      userId: a.userId,
    });
  } catch (e) {
    git(root, ["branch", "-D", branch]);
    throw e;
  }
  return { runId: r.id, branch, task };
}

/** The delegation's task: what to change, the limits the host holds it to, the findings. */
export function fixTask(o: { repo: string; from: string; branch: string; startCommit: string; paths: string[]; request: string; findings: FindingRow[]; by: string }): string {
  return [
    `# 只改样式：${o.request.split("\n")[0] ? truncate(o.request.split("\n")[0], 60) : `${o.findings.length} 个界面问题`}`,
    `这是一次“只改样式”的交办（${o.by}发起）：在仓库 ${o.repo} 的分支 ${o.from}（${o.startCommit.slice(0, 10)}）上按走查的意见改样式和组件的外观属性。评审也按这一点看：只看样式改得对不对、有没有用规范的 token、有没有碰到逻辑。`,
    "## 硬要求",
    [
      "1. 只改样式：样式文件（CSS、Less、SCSS）、组件的 style / class、组件的外观属性（size、type、variant 这一类）。不改事件、数据、接口、状态、路由和流程，不加依赖。",
      `2. 只能改这些路径：${o.paths.join("、")}。你这一轮结束时宿主核对改过的文件（提交的和没提交的、新加的），有不在里面的，这一轮的改动整轮作废（全部回退），宿主告诉你是哪些文件，你再来一次；连续两次越界，交办停下交给发起的人。`,
      "3. 值用设计规范的 token（变量、类名或主题里的名字），不写字面量；改完用 uidesign_lint 查改过的文件，有问题改掉，确实要留的在最后的说明里写理由。",
      `4. 不要新建、切换或推送分支：工作分支是 ${o.branch}（从 ${o.from} 分出），结果只放在它上面，不进 ${o.from}，也不进主干。按改动分几次提交。`,
      "5. 改不了的（要动结构、要改逻辑才做得到、找不到对应的样式）不要硬改，在最后的说明里列出来和原因。",
    ].join("\n"),
    o.request ? `## 要改的\n\n${o.request}` : "",
    o.findings.length ? `## 检查里的问题（${o.findings.length} 条）\n\n行号是检查那一刻的，代码动过时按现在的值和规则找。\n\n${o.findings.map(findingLine).join("\n")}` : "",
    "## 最后的说明里写清",
    "- 改了哪些文件、各改了什么（属性、原值、新值、用的 token）；\n- 每条问题改了没有，没改的原因；\n- 改不了、留给人定的。",
  ].filter(Boolean).join("\n\n");
}

// ---- the paths, at the end of each coding turn (agents/code.ts) ---------------------------------------

/** Where each workspace stood before the coder's turn: its commit and the files already untracked then. */
export type TurnStart = { space: string; dir: string; head: string; untracked: string[] }[];

const untrackedOf = (dir: string) => git(dir, ["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"]).stdout.split("\0").filter(Boolean);

export function turnStart(worktrees: WorktreeRef[]): TurnStart {
  return worktrees.map((wt) => {
    const dir = workDirOf(wt);
    return { space: wt.space, dir, head: git(dir, ["rev-parse", "HEAD"]).stdout.trim(), untracked: untrackedOf(dir) };
  });
}

/** The files this turn changed (committed, staged, in the working tree, new), per workspace. */
export function turnChanges(start: TurnStart): { space: string; files: string[] }[] {
  return start.map((s) => {
    const tracked = git(s.dir, ["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", "-z", s.head]).stdout.split("\0");
    const before = new Set(s.untracked);
    const fresh = untrackedOf(s.dir).filter((f) => !before.has(f));
    return { space: s.space, files: [...new Set([...tracked, ...fresh].filter(Boolean))].sort() };
  });
}

/** Files of this turn outside the paths; empty when it kept inside them. */
export function outsidePaths(start: TurnStart, paths: string[]): { space: string; files: string[] }[] {
  return turnChanges(start).map((c) => ({ space: c.space, files: c.files.filter((f) => !inProtoPaths(f, paths)) })).filter((c) => c.files.length);
}

/** Take the turn back: each workspace to the commit it was at, the files it added removed. */
export function undoTurn(start: TurnStart) {
  for (const s of start) {
    const before = new Set(s.untracked);
    const fresh = untrackedOf(s.dir).filter((f) => !before.has(f));
    git(s.dir, ["reset", "-q", "--hard", s.head]);
    for (const f of fresh) git(s.dir, ["clean", "-q", "-f", "--", f]);
  }
}

const listText = (out: { space: string; files: string[] }[], multi: boolean) =>
  out.map((o) => o.files.slice(0, 30).map((f) => `- ${multi ? `${o.space}/` : ""}${f}`).join("\n") + (o.files.length > 30 ? `\n- 另有 ${o.files.length - 30} 个` : "")).join("\n");

/**
 * A turn went outside the paths: it is undone and counted. Returns what the coder is told to go again,
 * or null when it was the last strike (the delegation stops; whoever started it is told).
 */
export async function strikeTurn(app: App, rootId: string, start: TurnStart, out: { space: string; files: string[] }[]): Promise<{ strikes: number; retry: string | null; stop: string | null }> {
  const mark = (await fixOf(app, rootId))!;
  undoTurn(start);
  const root = await getRun(app, rootId);
  const strikes = Number(root.output.fixStrikes ?? 0) + 1;
  const files = listText(out, start.length > 1);
  await setRunOutput(app, rootId, { fixStrikes: strikes, fixLastOutside: out });
  if (strikes >= FIX_STRIKES) {
    // Thrown by the round (agents/code.ts): the run fails and its stop card goes to whoever started it
    // (code-stops.ts notifyCodeStop, which shows the first line), with “重试” on it.
    const names = out.flatMap((o) => o.files);
    const stop = `只改样式的交办连续 ${strikes} 次改了允许范围以外的文件（${truncate(names.slice(0, 5).join("、"), 120)}${names.length > 5 ? ` 等 ${names.length} 个` : ""}），改动已回退，交办停下。\n允许的范围：${mark.paths.join("、")}\n越界的文件：\n${files}\n要么把这些文件加进仓库空间的 uidesign.fixPaths（本人在空间设置里改），要么把要求改得更明确再发起一次。`;
    await setRunOutput(app, rootId, { fixStopped: { at: new Date().toISOString(), files: out } });
    return { strikes, retry: null, stop };
  }
  return {
    strikes, stop: null,
    retry: [
      "# 这一轮作废了",
      `你这一轮改了允许范围以外的文件，宿主已经把这一轮的改动全部回退（工作区回到这一轮开始时的提交）。只能改这些路径：${mark.paths.join("、")}。`,
      `越界的文件：\n${files}`,
      `重新做一遍，只改范围里的样式文件和组件属性；做不到的写进最后的说明，不要去改范围外的文件。再越界一次交办就停下（已经 ${strikes} 次）。`,
    ].join("\n\n"),
  };
}

/** A turn that kept inside the paths: the count starts over. */
export async function clearStrikes(app: App, rootId: string) {
  if (Number((await getRun(app, rootId)).output.fixStrikes ?? 0)) await setRunOutput(app, rootId, { fixStrikes: 0 });
}

// ---- when it is done: the findings checked again, the person told ------------------------------------

const sameness = (f: { rule: string; file?: string | null; actual?: string | null }) => [f.rule, f.file ?? "", f.actual ?? ""].join("\u0001");

/**
 * The findings the delegation was given, checked again in its workspace (whole files: lines moved):
 * those not found again are marked `fixed`. Findings without a file (a page's) are left as they are.
 */
export async function recheckFindings(app: App, rootId: string): Promise<{ fixed: string[]; still: string[]; unchecked: string[]; note?: string }> {
  const mark = await fixOf(app, rootId);
  if (!mark?.findings.length) return { fixed: [], still: [], unchecked: [] };
  const rows = (await seqMap(mark.findings, (id) => one<FindingRow>(app.db, "select id, space_id, rule, level, file, line, node, expected, actual, fix, status from uidesign_findings where id = ?", id))).filter((r): r is FindingRow => !!r);
  const { worktreesOf } = await import("../coding/code.ts");
  const wt = (await worktreesOf(app, rootId)).find((w) => w.space === mark.repo);
  const dir = wt ? workDirOf(wt) : null;
  const rel = (f: string) => (f.startsWith(`${mark.repo}/`) ? f.slice(mark.repo.length + 1) : f);
  const fileOf = (r: FindingRow) => (r.file ? rel(r.file) : null);
  const checkable = rows.filter((r) => r.status === "open" && fileOf(r) && dir && existsSync(join(dir, fileOf(r)!)));
  const unchecked = rows.filter((r) => !checkable.includes(r) && r.status === "open").map((r) => r.id);
  if (!checkable.length || !dir) return { fixed: [], still: [], unchecked, ...(!dir ? { note: "交办的工作区已经不在了，没有重查" } : {}) };
  const { lintWorkspaces } = await import("./lint.ts");
  let found;
  try {
    found = await lintWorkspaces(app, [{ dir, space: mark.repo }], { paths: [...new Set(checkable.map((r) => fileOf(r)!))], all: true });
  } catch (e) {
    return { fixed: [], still: [], unchecked: rows.filter((r) => r.status === "open").map((r) => r.id), note: `重查没跑成：${(e as Error).message}` };
  }
  const now = found.result?.findings ?? null;
  if (!now) return { fixed: [], still: [], unchecked: rows.filter((r) => r.status === "open").map((r) => r.id), note: truncate(found.text, 300) };
  const left = new Map<string, number>();
  for (const f of now) left.set(sameness(f), (left.get(sameness(f)) ?? 0) + 1);
  const fixed: string[] = [];
  const still: string[] = [];
  for (const r of checkable) {
    const key = sameness({ rule: r.rule, file: fileOf(r), actual: r.actual });
    const n = left.get(key) ?? 0;
    if (n > 0) {
      left.set(key, n - 1);
      still.push(r.id);
    } else fixed.push(r.id);
  }
  if (fixed.length) {
    const { updateFindings } = await import("./checks.ts");
    await updateFindings(app, { userId: "host", runId: rootId, conversationId: null }, null, fixed.map((id) => ({ id, status: "fixed" as const, note: `只改样式的交办 ${rootId} 改完后重查，没再出现` })));
  }
  return { fixed, still, unchecked };
}

/**
 * The delegation passed its review (or was pushed): the findings are checked again and whoever started
 * it is told the branch and what changed. Once per delegation; safe to call any time.
 */
export async function settleFix(app: App, rootId: string): Promise<boolean> {
  const mark = await fixOf(app, rootId);
  if (!mark) return false;
  const root = await getRun(app, rootId);
  if (root.output.fixSettled) return false;
  const { codeWork } = await import("../coding/tasks/code-works.ts");
  const w = await codeWork(app, rootId);
  if (!w) return false;
  const last = w.roundList.at(-1);
  const approved = last?.status === "done" && last.verdict === "approved";
  const shipped = w.stage.key === "ended" && w.stage.cls === "ok";
  if (!approved && !shipped) return false;
  await setRunOutput(app, rootId, { fixSettled: new Date().toISOString() });
  const re = await recheckFindings(app, rootId);
  await setRunOutput(app, rootId, { fixRecheck: re });
  const latest = await getRun(app, w.latestId);
  const stat = String(latest.output.diffStat ?? root.output.diffStat ?? "").trim();
  const said = String(latest.output.coderSummary ?? root.output.coderSummary ?? "").trim();
  await notify(app, {
    userId: mark.by,
    title: `只改样式的交办做完了：${truncate(root.title, 60)}`,
    body: [
      `改动在新分支 ${mark.branch}（从 ${mark.from} 分出，没有动 ${mark.from} 和主干）${approved ? "，评审通过" : "，已推送"}。`,
      stat ? `改了：\n${truncate(stat, 1500)}` : "",
      mark.findings.length ? `检查里的问题：重查后 ${re.fixed.length} 条已改好${re.still.length ? `，${re.still.length} 条还在` : ""}${re.unchecked.length ? `，${re.unchecked.length} 条没法重查（没有文件位置或文件不在了）` : ""}。${re.note ? re.note : ""}` : "",
      said ? `编码 Agent 的说明：\n${truncate(said, 1500)}` : "",
    ].filter(Boolean).join("\n\n"),
    link: `#/runs/${rootId}`, runId: rootId, need: "result",
  });
  return true;
}

const watched = new WeakSet<App>();
/** Notice a style-only delegation finishing: any code round or review of one that ends. */
export function watchFixes(app: App) {
  if (watched.has(app)) return;
  watched.add(app);
  const listener = (e: AppEvent) => dbTurnAtFirstQuery(async () => {
    if (e.type !== "run" || e.status !== "done") return;
    const r = await one<{ kind: string }>(app.db, "select kind from runs where id = ?", e.runId);
    if (r?.kind !== "code" && r?.kind !== "review") return;
    void dbTurn(async () => {
      const { workRootOf } = await import("../coding/tasks/code-tasks.ts");
      const root = await workRootOf(app, e.runId);
      if (await fixOf(app, root)) await settleFix(app, root);
    }).catch((err: Error) => console.warn(`[omem] 只改样式的交办收尾失败：${err.message}`)); await dbBegun();
  });
  app.events.on("event", listener);
  app.events.once("close", () => app.events.off("event", listener));
}
