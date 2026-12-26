import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one, run, dbTurn, dbAfter } from "../../../core/db.ts";
import { git } from "../../../core/git.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { findSpace } from "../../../core/spaces.ts";
import { OWNER } from "../../../core/users.ts";
import { HttpError, newId, now, truncate } from "../../../core/util.ts";
import { audit, canAccessRun } from "../../../kernel/identity/permissions.ts";
import { ciProviders } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";
import type { CiStatus } from "../../../kernel/modules/plugins/types.ts";
import { cancelAsk, createAsk, registerAskHandler, type Ask } from "../../../kernel/asks/asks.ts";
import { addRunEvent, getRun, runUser, setRunOutput } from "../../../kernel/agent/run/runs.ts";

/**
 * After omem pushes a work branch, the commit's CI is watched through a plugin's CI provider (the GitHub
 * plugin's for a GitHub remote; the host knows no platform). The result goes back to the delegation (its
 * events and `output.ci`, where the run page, read_run and the follow-up see it). A failure is handed
 * back to the same delegation as a task while it is open, or to a follow-on delegation on the same branch
 * once it was confirmed, up to `agents.codeCi.maxFixRounds` times on one line of pushes (a `lineage`:
 * one delegation, one repository, one branch, and the fixes that came after); then, or when it does not
 * look like the code, or the same place fails again after a fix, the owner is asked. Polled with backoff:
 * omem seldom gets webhooks.
 */

export type CiState = "watching" | "passed" | "failed" | "fixing" | "gave-up" | "stopped" | "none";
type Row = {
  id: string; user_id: string; root_run_id: string | null; run_id: string | null; space_id: string;
  provider: string; repo: string; branch: string; sha: string; state: CiState; attempt: number; lineage: string;
  checks: string | null; failure: string | null; url: string | null; note: string | null; ask_id: string | null;
  errors: number; next_check_at: string; checked: number; created_at: string; updated_at: string; ended_at: string | null;
};
export type CiWatch = {
  id: string; userId: string; rootRunId: string | null; runId: string | null; spaceId: string; provider: string;
  repo: string; branch: string; sha: string; state: CiState; attempt: number; lineage: string;
  checks: CiStatus["checks"]; failure: CiStatus["failure"] | null; url: string | null; note: string | null;
  askId: string | null; errors: number; nextCheckAt: string; checked: number; createdAt: string; updatedAt: string; endedAt: string | null;
};
const toWatch = (r: Row): CiWatch => ({
  id: r.id, userId: r.user_id, rootRunId: r.root_run_id, runId: r.run_id, spaceId: r.space_id, provider: r.provider,
  repo: r.repo, branch: r.branch, sha: r.sha, state: r.state, attempt: r.attempt, lineage: r.lineage,
  checks: r.checks ? JSON.parse(r.checks) : [], failure: r.failure ? JSON.parse(r.failure) : null, url: r.url, note: r.note,
  askId: r.ask_id, errors: r.errors, nextCheckAt: r.next_check_at, checked: r.checked, createdAt: r.created_at, updatedAt: r.updated_at, endedAt: r.ended_at,
});
export async function getWatch(app: App, id: string): Promise<CiWatch> {
  const r = await one<Row>(app.db, "select * from ci_watches where id = ?", id);
  if (!r) throw new HttpError(404, "没有这条 CI 记录");
  return toWatch(r);
}
export const watchesOfRoot = async (app: App, rootId: string) =>
  (await all<Row>(app.db, "select * from ci_watches where root_run_id = ? or (root_run_id is null and run_id = ?) order by created_at, rowid", rootId, rootId)).map(toWatch);

const STATE_TEXT: Record<CiState, string> = { watching: "在跑", passed: "通过", failed: "没过", fixing: "没过，在修", "gave-up": "等太久，不等了", stopped: "不盯了", none: "这个提交没有 CI" };
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const short = (sha: string) => sha.slice(0, 8);
/** First check soon after the push, then slower and slower. */
const PENDING_DELAYS = [30_000, 60_000, 120_000, 300_000];
const FIRST_CHECK_MS = 20_000;
const CHECK_TIMEOUT_MS = 30_000;
const PER_TICK = 4;
const SUMMARY_MAX = 12_000;

const statusSchema = z.object({
  state: z.enum(["none", "pending", "success", "failure"]),
  checks: z.array(z.object({ name: z.string().max(300), state: z.enum(["pending", "success", "failure", "skipped"]), url: z.string().max(2000).optional() })).max(500),
  url: z.string().max(2000).optional(),
  failure: z.object({ summary: z.string(), signature: z.string().max(4000), cause: z.enum(["code", "infra", "unknown"]) }).optional(),
});

async function rootOf(app: App, runId: string | null | undefined): Promise<string | null> {
  if (!runId) return null;
  try {
    const r = await getRun(app, runId);
    if (r.kind === "review" && typeof r.input.codeRunId === "string") return await rootOf(app, r.input.codeRunId);
    return r.kind === "code" ? String(r.input.continueFrom ?? r.id) : null;
  } catch { return null; }
}

/** The provider whose `match` takes this space's remote, and the repository key. */
async function providerFor(app: App, spaceId: string, remote: string) {
  const root = (await findSpace(app, spaceId))?.rootPath;
  if (!root) return null;
  const got = git(root, ["remote", "get-url", remote]);
  if (!got.ok) return null;
  const url = got.stdout.trim();
  for (const [id, entry] of ciProviders) {
    if (entry.spaces.length && !entry.spaces.includes(spaceId)) continue;
    try {
      const repo = await entry.def.match(url);
      if (repo) return { id, repo };
    } catch (e) { console.warn(`[omem] CI 提供者 ${id} 认远端地址出错：${(e as Error).message}`); }
  }
  return null;
}

/** The run page, read_run and the follow-up read the watches of a delegation from its first run's output. */
async function writeBack(app: App, w: CiWatch, text: string) {
  const link = w.url ? `（${w.url}）` : "";
  if (w.runId) {
    try { await addRunEvent(app, w.runId, "status", { text: `CI：${text}${link}`, ci: { id: w.id, state: w.state, repo: w.repo, branch: w.branch, sha: w.sha } }); }
    catch { /* The run is gone: the watch keeps its own record. */ }
  }
  const root = w.rootRunId ?? w.runId;
  if (!root) return;
  try {
    await getRun(app, root);
    await setRunOutput(app, root, { ci: (await watchesOfRoot(app, root)).map((x) => ({ id: x.id, space: x.spaceId, branch: x.branch, sha: x.sha, state: x.state, url: x.url, at: x.updatedAt, checks: x.checks.length, failed: x.checks.filter((c) => c.state === "failure").length, attempt: x.attempt, ...(x.note ? { note: x.note } : {}) })) });
  } catch { /* As above. */ }
}

async function update(app: App, id: string, patch: Partial<Pick<Row, "state" | "attempt" | "checks" | "failure" | "url" | "note" | "ask_id" | "errors" | "next_check_at" | "checked" | "ended_at" | "created_at">>) {
  const keys = Object.keys(patch) as (keyof typeof patch)[];
  await run(app.db, `update ci_watches set ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? where id = ?`, ...keys.map((k) => patch[k] ?? null), now(), id);
  return getWatch(app, id);
}

/** Ended for good, its open question withdrawn. */
async function end(app: App, w: CiWatch, state: CiState, note: string | null, text: string) {
  if (w.askId) await cancelAsk(app, w.askId, note ?? STATE_TEXT[state]);
  const done = await update(app, w.id, { state, note, ended_at: now(), ask_id: null });
  await writeBack(app, done, text);
  return done;
}

export type Pushed = { space: string; branch: string; head: string; remote?: string };

/**
 * Start watching what was just pushed (each push point calls this after a push that went through; its
 * failure never undoes the push). `manual`: a push the owner made by hand, not a delegation's work branch:
 * a failure is told, not fixed. Nothing is watched when no provider takes the remote.
 */
export async function watchPush(app: App, input: { userId: string; runId?: string | null; pushed: Pushed[]; manual?: boolean }): Promise<CiWatch[]> {
  if (!moduleEnabled("coding")) return [];
  const cfg = app.config.agents.codeCi;
  if (!cfg.enabled) return [];
  const rootId = input.manual ? null : await rootOf(app, input.runId);
  const rootInput = rootId ? (await getRun(app, rootId)).input : {};
  const made: CiWatch[] = [];
  for (const p of input.pushed) {
    if (!p.head) continue;
    const found = await providerFor(app, p.space, p.remote ?? "origin");
    if (!found) continue;
    // The same commit may have different checks, recipients and follow-up work on each push line.
    const same = await one<Row>(app.db, `select * from ci_watches where provider = ? and repo = ? and sha = ? and state != 'stopped'
      and user_id = ? and space_id = ? and branch = ? and coalesce(root_run_id, '') = ? order by created_at desc limit 1`,
      found.id, found.repo, p.head, input.userId, p.space, p.branch, rootId ?? "");
    if (same) { made.push(toWatch(same)); continue; }
    // One line of pushes: this delegation's (or the one it fixes the CI of) on this repository and branch.
    const before = await one<{ lineage: string }>(app.db, `select lineage from ci_watches where root_run_id is ? and repo = ? and branch = ?
      and user_id = ? and space_id = ? and provider = ? order by created_at desc limit 1`, rootId, found.repo, p.branch, input.userId, p.space, found.id);
    const lineage = (typeof rootInput.ciLineage === "string" ? rootInput.ciLineage : null) ?? before?.lineage ?? newId("cil");
    const attempt = (await one<{ n: number | null }>(app.db, "select max(attempt) n from ci_watches where lineage = ?", lineage))?.n ?? 0;
    for (const old of (await all<Row>(app.db, "select * from ci_watches where lineage = ? and state in ('watching', 'failed')", lineage)).map(toWatch)) {
      // Older manual pushes could share a lineage across users or spaces.
      if (old.userId !== input.userId || old.spaceId !== p.space || old.provider !== found.id || old.repo !== found.repo || old.branch !== p.branch) continue;
      if (old.state === "watching") await end(app, old, "stopped", `被新的推送 ${short(p.head)} 取代`, `${old.branch} 有了新的推送 ${short(p.head)}，不再盯 ${short(old.sha)}`);
      else if (old.askId) { await cancelAsk(app, old.askId, "有了新的推送"); await update(app, old.id, { ask_id: null }); }
    }
    const id = newId("ci");
    const t = now();
    await run(app.db, `insert into ci_watches(id,user_id,root_run_id,run_id,space_id,provider,repo,branch,sha,state,attempt,lineage,next_check_at,created_at,updated_at)
      values(?,?,?,?,?,?,?,?,?,'watching',?,?,?,?,?)`, id, input.userId, rootId, input.runId ?? null, p.space, found.id, found.repo, p.branch, p.head, attempt, lineage, at(FIRST_CHECK_MS), t, t);
    const w = await getWatch(app, id);
    await writeBack(app, w, `开始盯 ${found.repo} ${p.branch} 的提交 ${short(p.head)}`);
    made.push(w);
  }
  return made;
}

/** The push points call this without waiting: a failure is logged, the push stands. */
export function watchPushLater(app: App, input: Parameters<typeof watchPush>[1]) {
  void dbTurn(() => watchPush(app, input)).catch((e) => console.warn(`[omem] 推送后开始盯 CI 失败：${(e as Error).message}`));
}

const notConnected = (e: unknown) => (e as { code?: string })?.code === "CI_NOT_CONNECTED" || /请先.{0,6}连接|没有连接/.test((e as Error)?.message ?? "");

/** One look at a watch's commit: its state moves on, and what changed is written back. */
export async function checkWatch(app: App, id: string): Promise<CiWatch> {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  let w = await getWatch(app, id);
  if (w.state !== "watching") return w;
  const cfg = app.config.agents.codeCi;
  const entry = ciProviders.get(w.provider);
  const age = Date.now() - Date.parse(w.createdAt);
  let status: CiStatus;
  try {
    if (!entry) throw new Error(`CI 提供者 ${w.provider} 不在了（插件没有加载）`);
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
    status = statusSchema.parse(await entry.def.status(await entry.context(app, w.userId, w.spaceId, signal), { repo: w.repo, sha: w.sha, branch: w.branch })) as CiStatus;
  } catch (e) {
    if (notConnected(e)) {
      return end(app, w, "stopped", (e as Error).message, "没有连接 GitHub，没盯 CI；在账号页连接后可以在运行页点重新检查");
    }
    const errors = w.errors + 1;
    w = await update(app, w.id, { errors, note: truncate((e as Error).message, 300), next_check_at: at(Math.min(900_000, 30_000 * 2 ** errors)) });
    return age > cfg.timeoutMinutes * 60_000 ? await giveUp(app, w) : w;
  }
  const failure = status.failure ? { ...status.failure, summary: truncate(status.failure.summary, SUMMARY_MAX) } : null;
  w = await update(app, w.id, { checked: w.checked + 1, errors: 0, note: null, checks: JSON.stringify(status.checks), url: status.url ?? w.url, failure: failure ? JSON.stringify(failure) : null });
  if (status.state === "success") {
    w = await end(app, w, "passed", null, `${w.repo} ${w.branch} 的 ${short(w.sha)} 通过了（${status.checks.length} 项检查）`);
    await notify(app, { userId: w.userId, title: `CI 通过：${w.repo} ${w.branch}`, body: `提交 ${short(w.sha)} 的 ${status.checks.length} 项检查都过了`, link: w.runId ? `#/runs/${w.runId}` : w.url, urgency: "later", runId: w.runId });
    return w;
  }
  if (status.state === "failure") {
    w = await update(app, w.id, { state: "failed", ended_at: now() });
    await writeBack(app, w, `${w.repo} ${w.branch} 的 ${short(w.sha)} 没过：${failedNames(w)}`);
    await onFailure(app, w);
    return getWatch(app, w.id);
  }
  if (status.state === "none" && age > cfg.noneAfterMinutes * 60_000) return end(app, w, "none", null, `${w.repo} 的 ${short(w.sha)} 推送 ${cfg.noneAfterMinutes} 分钟后还没有任何检查，当作没有 CI`);
  if (age > cfg.timeoutMinutes * 60_000) return giveUp(app, w);
  return update(app, w.id, { next_check_at: at(PENDING_DELAYS[Math.min(w.checked - 1, PENDING_DELAYS.length - 1)]) });
}

async function giveUp(app: App, w: CiWatch) {
  const minutes = app.config.agents.codeCi.timeoutMinutes;
  const done = await end(app, w, "gave-up", w.note, `等了 ${minutes} 分钟还没出结果，不等了${w.note ? `（最后一次：${w.note}）` : ""}`);
  await audit(app, "host", "code.ci.gave-up", w.rootRunId ?? w.runId ?? w.id, { watch: w.id, repo: w.repo, branch: w.branch, sha: w.sha, minutes });
  await notify(app, { userId: w.userId, title: `CI 等太久了：${w.repo} ${w.branch}`, body: `提交 ${short(w.sha)} 推送后 ${minutes} 分钟还没有结果，omem 不再盯它。在运行页可以重新检查。`, link: w.runId ? `#/runs/${w.runId}` : w.url, runId: w.runId });
  return done;
}

const failedNames = (w: CiWatch) => w.checks.filter((c) => c.state === "failure").map((c) => c.name).slice(0, 8).join("、") || "（提供者没列出检查）";

function fixText(app: App, w: CiWatch) {
  return [
    `推送后 CI 没过：提交 ${short(w.sha)} 在 ${w.repo} 的这些检查失败：${failedNames(w)}`,
    w.url ? `检查页：${w.url}` : "",
    w.failure?.summary ? `失败的地方：\n\n${w.failure.summary}` : "",
    "修到这些检查通过；本机能跑的先在本机复现。",
  ].filter(Boolean).join("\n\n");
}

/** Why the host stops here and asks, or null to fix on its own. */
async function stopReason(app: App, w: CiWatch): Promise<string | null> {
  const f = w.failure;
  if (f?.cause === "infra") return "看起来不是代码的问题（运行器、网络、密钥或权限）";
  const prev = await one<Row>(app.db, "select * from ci_watches where lineage = ? and id != ? and failure is not null and created_at <= ? order by created_at desc, rowid desc limit 1", w.lineage, w.id, w.createdAt);
  if (prev && prev.state === "fixing" && f && JSON.parse(prev.failure!).signature === f.signature) return "修了一轮之后同一个地方又失败了";
  if (w.attempt >= app.config.agents.codeCi.maxFixRounds) return `已经自动修了 ${w.attempt} 轮，到了上限`;
  return null;
}

async function onFailure(app: App, w: CiWatch) {
  if (!w.rootRunId) {
    await notify(app, { userId: w.userId, title: `CI 没过：${w.repo} ${w.branch}`, body: `提交 ${short(w.sha)}：${failedNames(w)}${w.url ? `\n${w.url}` : ""}`, link: w.url ?? (w.runId ? `#/runs/${w.runId}` : null), runId: w.runId });
    return;
  }
  const root = await getRun(app, w.rootRunId);
  if (root.output.discardedAt) return;
  const reason = await stopReason(app, w);
  if (reason) return askOwner(app, w, reason);
  try {
    await fixWatch(app, w.id, { by: "host" });
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    await askOwner(app, w, `没能自动交回去修：${e.message}`);
  }
}

async function askOwner(app: App, w: CiWatch, reason: string) {
  const head = (w.failure?.summary ?? "").split("\n").filter((l) => l.trim()).slice(0, 8).join("\n");
  const ask = await createAsk(app, {
    runId: w.runId,
    userId: w.userId,
    question: [
      `**${w.repo} 的提交 ${short(w.sha)}（${w.branch}）CI 没过**`,
      `已经自动修了 ${w.attempt} 轮，这次停下：${reason}。`,
      `没过的检查：${failedNames(w)}`,
      head ? "```\n" + head + "\n```" : "",
      w.url ?? "",
    ].filter(Boolean).join("\n\n"),
    options: [{ label: "再修一轮" }, { label: "我自己处理" }],
    context: { handler: "code-ci", watchId: w.id },
  });
  await update(app, w.id, { ask_id: ask.id, note: reason });
  if (w.rootRunId) void import("../../supervise/supervisor-code.ts").then((m) => dbAfter(() => m.signalCodeWork(app, w.rootRunId!, `CI 没过，等本人决定：${reason}`))).catch(() => {});
  return ask;
}

registerAskHandler("code-ci", async (app: App, ask: Ask, ctx) => {
  const w = await getWatch(app, String(ctx.watchId));
  if (w.askId !== ask.id) return;
  await update(app, w.id, { ask_id: null });
  const again = ask.choice === 0 || (ask.choice === null && /^\s*再修/.test(ask.answer ?? ""));
  if (!again) {
    await update(app, w.id, { note: "本人自己处理" });
    await writeBack(app, await getWatch(app, w.id), `${short(w.sha)} 的 CI 失败由本人自己处理`);
    return;
  }
  try {
    await fixWatch(app, w.id, { by: ask.userId });
  } catch (e) {
    await notify(app, { userId: ask.userId, title: `没能再修一轮：${w.repo} ${w.branch}`, body: (e as Error).message, link: w.runId ? `#/runs/${w.runId}` : null });
  }
});

const isApplied = async (app: App, rootId: string) =>
  (await all<{ output: string }>(app.db, "select output from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?)", rootId, rootId))
    .some((r) => { const o = JSON.parse(r.output); return !!o.appliedAt; });

/**
 * Hand a failed watch back to be fixed: a task on the delegation while it is open (its next round starts
 * when none is running, within its budget), else a follow-on delegation on the same branch (or a task on
 * one already open there). `by`: "host" when the host decided, else who asked (the owner's "再修一轮",
 * the code_ci tool): either way the round limit does not apply to a request.
 */
export async function fixWatch(app: App, id: string, opts: { by: string }): Promise<{ mode: "task" | "delegation"; runId: string | null; text: string }> {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const w = await getWatch(app, id);
  if (w.state !== "failed" || !w.failure && !w.checks.some((c) => c.state === "failure")) throw new HttpError(409, `这条 CI 现在是「${STATE_TEXT[w.state]}」，没有要修的失败`);
  if (!w.rootRunId) throw new HttpError(409, "这次推送不是交办推的，没有可以接着修的交办");
  const root = await getRun(app, w.rootRunId);
  if (root.output.discardedAt) throw new HttpError(409, "这次交办已经丢弃了");
  const text = fixText(app, w);
  const { ownerNote } = await import("../code-loop.ts");
  const { lastRound } = await import("../tasks/code-tasks.ts");
  let result: { mode: "task" | "delegation"; runId: string | null; text: string };
  if (!await isApplied(app, root.id)) {
    if (!root.input.taskMode) throw new HttpError(409, "这次交办不按修改项推进，不能自动加修改项");
    const r = await ownerNote(app, (await lastRound(app, root.id)).id, text, "supervisor", { asTask: true });
    result = { mode: "task", runId: r?.next?.id ?? r?.handedTo?.id ?? null, text: r?.next ? `交回交办，第 ${r.next.input.round ?? "?"} 轮开始修` : "交回交办，记成待做项" };
  } else {
    const { openDelegationOn } = await import("../review/review-fix.ts");
    const open = await openDelegationOn(app, [w.spaceId], w.branch, await runUser(app, root.id));
    if (open && (await getRun(app, String(open.input.continueFrom ?? open.id))).input.taskMode) {
      const r = await ownerNote(app, open.id, text, "supervisor", { asTask: true });
      result = { mode: "task", runId: r?.next?.id ?? String(open.input.continueFrom ?? open.id), text: `交给这条分支上开着的交办 ${String(open.input.continueFrom ?? open.id)}` };
    } else {
      const first = typeof root.input.ciOf === "string" ? root.input.ciOf : root.id;
      const origin = await getRun(app, first);
      const { workState } = await import("../tasks/code-tasks.ts");
      const ws = await workState(app, root.id);
      const i = root.input as Record<string, unknown>;
      const checks = (i.checks ?? {}) as Record<string, string>;
      const { queueCodeWork } = await import("../code-delegate.ts");
      const r = await queueCodeWork(app, {
        spaceId: root.spaceId ?? w.spaceId,
        title: truncate(`修 CI：${origin.title}`, 80),
        userId: await runUser(app, root.id),
        parentId: root.id,
        input: {
          task: `${text}\n\n这是「${origin.title}」推送后的 CI 修复，接着那个分支做。`,
          repos: [w.spaceId],
          fromBranches: { [w.spaceId]: w.branch },
          ...(ws.execution ?? i.execution ? { execution: ws.execution ?? i.execution } : {}),
          ...(ws.reviewExecution ?? i.reviewExecution ? { reviewExecution: ws.reviewExecution ?? i.reviewExecution } : {}),
          ...(i.reviewExecutions ? { reviewExecutions: i.reviewExecutions } : {}),
          ...(i.reviewChecks ? { reviewChecks: i.reviewChecks } : {}),
          ...(typeof i.checkCommand === "string" ? { checkCommand: i.checkCommand } : {}),
          ...(checks[w.spaceId] ? { checks: { [w.spaceId]: checks[w.spaceId] } } : {}),
          ...(typeof i.itemId === "string" ? { itemId: i.itemId } : {}),
          // The same work going on: where it runs stays as it was settled when that began.
          executor: root.input.executor,
          ciOf: first,
          ciLineage: w.lineage,
        },
      });
      await addRunEvent(app, root.id, "status", { text: `CI 没过（${short(w.sha)}），接着这个分支发起了修复交办 ${r.id}`, ci: { id: w.id, followOn: r.id } });
      result = { mode: "delegation", runId: r.id, text: `发起修复交办 ${r.id}` };
    }
  }
  const done = await update(app, w.id, { state: "fixing", attempt: w.attempt + 1, note: result.text });
  await writeBack(app, done, `${short(w.sha)} 没过，${result.text}（这条线上第 ${done.attempt} 轮修 CI）`);
  await audit(app, opts.by === "host" ? "host" : opts.by, "code.ci.fix", root.id, { watch: w.id, repo: w.repo, branch: w.branch, sha: w.sha, attempt: done.attempt, mode: result.mode, run: result.runId, signature: w.failure?.signature ?? null });
  return result;
}

/** What is watched now, for the tick: due ones first, a few at a time. */
let ticking = false;
export async function tickCiWatches(app: App) {
  if (!moduleEnabled("coding")) return;
  if (ticking) return 0;
  ticking = true;
  try {
    const due = await all<{ id: string }>(app.db, "select id from ci_watches where state = 'watching' and next_check_at <= ? order by next_check_at limit ?", now(), PER_TICK);
    await Promise.all(due.map(({ id }) => dbTurn(() => checkWatch(app, id).catch((e) => console.warn(`[omem] 查 CI ${id} 失败：${(e as Error).message}`)))));
    // A question whose delegation was discarded since is withdrawn.
    for (const r of await all<Row>(app.db, "select * from ci_watches where ask_id is not null and root_run_id is not null limit 50")) {
      const root = await one<{ output: string }>(app.db, "select output from runs where id = ?", r.root_run_id);
      if (!root || JSON.parse(root.output).discardedAt) { await cancelAsk(app, r.ask_id!, "交办已经丢弃"); await update(app, r.id, { ask_id: null }); }
    }
    return due.length;
  } finally { ticking = false; }
}

export function startCiWatch(app: App) {
  if (!moduleEnabled("coding")) return;
  const tick = () => void dbAfter(() => tickCiWatches(app)).catch((e) => console.warn(`[omem] 盯 CI 失败：${(e as Error).message}`));
  setTimeout(tick, 10_000).unref();
  setInterval(tick, 30_000).unref();
}

/**
 * The work is done and its confirm card is made (code-loop.ts `completed`; for a follow-on fix it is
 * held back until this is through, and never sent when the push here settles it). With `redeliver: auto`, a fix
 * of the CI on a branch the owner already had pushed goes out again by itself: a follow-on delegation is
 * confirmed (pushed and ended), an open one pushed again with its card left for the owner. Anything the
 * push refuses (the remote moved, it would need a force) stays with the card.
 */
/** Whether finishing this work confirms (pushes and ends) it by itself: a follow-on fix of the CI with `redeliver: auto`, its first delegation pushed already. */
export async function autoConfirms(app: App, rootId: string): Promise<boolean> {
  const cfg = app.config.agents.codeCi;
  if (!cfg.enabled || cfg.redeliver !== "auto") return false;
  const followOn = (await getRun(app, rootId)).input.ciOf;
  return typeof followOn === "string" && await isApplied(app, followOn);
}

export async function afterWorkCompleted(app: App, rootId: string, waitMs = 600_000) {
  if (!moduleEnabled("coding")) return null;
  const cfg = app.config.agents.codeCi;
  if (!cfg.enabled || cfg.redeliver !== "auto") return null;
  const root = await getRun(app, rootId);
  const { lastRound, workState } = await import("../tasks/code-tasks.ts");
  const followOn = typeof root.input.ciOf === "string" ? root.input.ciOf : null;
  const latest = await one<Row>(app.db, "select * from ci_watches where root_run_id = ? order by created_at desc, rowid desc limit 1", rootId);
  const fixingHere = !followOn && latest?.state === "fixing" && !!(await workState(app, rootId)).delivered?.length;
  if (followOn ? !await isApplied(app, followOn) : !fixingHere) return null;
  // The round's run finishes after its review decided: wait for it.
  for (const until = Date.now() + waitMs; ["queued", "running"].includes((await lastRound(app, rootId)).status);) {
    if (Date.now() > until) return null;
    await new Promise((r) => setTimeout(r, 2000));
  }
  const last = await lastRound(app, rootId);
  if ((await getRun(app, rootId)).output.appliedAt || (await getRun(app, rootId)).output.discardedAt) return null;
  try {
    if (followOn) {
      const { applyCodeRun } = await import("../code.ts");
      const res = await applyCodeRun(app, last.id) as { pushed?: { branch: string }[] };
      await addRunEvent(app, last.id, "status", { text: `CI 修好了，按设置自动确认并推送：${(res.pushed ?? []).map((p) => p.branch).join("、") || "没有要推送的"}` });
      await audit(app, "host", "code.ci.redeliver", rootId, { mode: "confirm", ciOf: followOn, pushed: res.pushed ?? [] });
      return "confirmed";
    }
    const { deliverWork } = await import("../code-loop.ts");
    const res = await deliverWork(app, rootId);
    await addRunEvent(app, last.id, "status", { text: `CI 修好了，按设置自动再推送：${res.pushed.map((p) => `${p.branch}（${short(p.head)}）`).join("、") || "没有要推送的"}；整份交办仍等你确认` });
    await audit(app, "host", "code.ci.redeliver", rootId, { mode: "deliver", pushed: res.pushed });
    return "delivered";
  } catch (e) {
    await addRunEvent(app, last.id, "status", { text: `CI 修好了，但自动推送没成功：${(e as Error).message}；等你在卡片上确认` });
    return null;
  }
}

// ---- reading and acting (code_ci, /api/runs/:id/ci) ---------------------------------------------

export type CiTarget = { runId: string } | { space: string; branch: string };

/** The watches someone may see: of a delegation they may read, or of a repository and branch in their spaces. */
export async function ciWatchesFor(app: App, userId: string, target: CiTarget, spaces: string[] | null): Promise<CiWatch[]> {
  if ("runId" in target) {
    const rootId = await rootOf(app, target.runId) ?? target.runId;
    if (!await canAccessRun(app, userId, target.runId, "runs.view")) throw new HttpError(404, "找不到运行");
    const r = await getRun(app, rootId);
    if (spaces && r.spaceId && !spaces.includes(r.spaceId)) throw new HttpError(403, "不能访问该运行的空间");
    return (await watchesOfRoot(app, rootId)).filter((w) => !spaces || spaces.includes(w.spaceId));
  }
  if (spaces && !spaces.includes(target.space)) throw new HttpError(403, "不能访问该仓库");
  return (await all<Row>(app.db, "select * from ci_watches where space_id = ? and branch = ? order by created_at desc, rowid desc limit 20", target.space, target.branch))
    .map(toWatch).filter((w) => userId === OWNER || w.userId === userId);
}

export function describeWatch(w: CiWatch) {
  const failed = w.checks.filter((c) => c.state === "failure");
  return [
    `- ${w.id} · ${w.repo} ${w.branch} @ ${short(w.sha)}：${STATE_TEXT[w.state]}${w.checks.length ? `，${w.checks.length} 项检查${failed.length ? `，没过 ${failed.length} 项（${failedNames(w)}）` : ""}` : ""}${w.attempt ? `，这条线上已修 ${w.attempt} 轮` : ""}${w.note ? `；${w.note}` : ""}${w.url ? `\n  ${w.url}` : ""}`,
    w.failure && ["failed", "fixing"].includes(w.state) ? `  失败摘要（${w.failure.cause === "infra" ? "像是环境问题" : w.failure.cause === "code" ? "像是代码问题" : "原因不确定"}）：\n${w.failure.summary.split("\n").map((l) => `    ${l}`).join("\n")}` : "",
  ].filter(Boolean).join("\n");
}

/**
 * recheck: look again now (a watch that ended starts over on the same commit); with nothing watched yet,
 * the pushed branches start being watched. stop: stop watching. fix: hand the latest failure back once more.
 */
export async function ciAction(app: App, userId: string, target: CiTarget, action: "recheck" | "stop" | "fix", spaces: string[] | null, watchId?: string): Promise<{ watches: CiWatch[]; text: string }> {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const seen = await ciWatchesFor(app, userId, target, spaces);
  if ("runId" in target && userId !== OWNER && !await canAccessRun(app, userId, target.runId, "runs.operate")) throw new HttpError(403, "只能操作自己的交办");
  const picked = watchId ? seen.filter((w) => w.id === watchId) : seen;
  if (watchId && !picked.length) throw new HttpError(404, "没有这条 CI 记录");
  // The latest watch of each line.
  const latest = [...new Map([...picked].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((w) => [w.lineage, w])).values()];
  if (action === "stop") {
    const open = latest.filter((w) => w.state === "watching" || w.askId);
    for (const w of open) {
      if (w.state === "watching") await end(app, w, "stopped", "本人不让盯了", `不再盯 ${short(w.sha)}`);
      else { await cancelAsk(app, w.askId!, "不再盯"); await update(app, w.id, { ask_id: null }); }
    }
    return { watches: await ciWatchesFor(app, userId, target, spaces), text: open.length ? `不再盯 ${open.length} 个提交` : "没有在盯的" };
  }
  if (action === "fix") {
    const failed = latest.filter((w) => w.state === "failed");
    if (!failed.length) throw new HttpError(409, "没有没过、还没交回去修的 CI");
    const out = [];
    for (const w of failed) out.push((await fixWatch(app, w.id, { by: userId })).text);
    return { watches: await ciWatchesFor(app, userId, target, spaces), text: out.join("；") };
  }
  if (!latest.length) {
    const started = await watchUnwatched(app, userId, target);
    if (!started.length) throw new HttpError(409, "找不到推送过的分支，或者仓库的远端没有可用的 CI 提供者");
    for (const w of started) await checkWatch(app, w.id);
    return { watches: await ciWatchesFor(app, userId, target, spaces), text: `开始盯 ${started.length} 个提交` };
  }
  for (const w of latest) {
    if (w.state !== "watching") {
      if (w.askId) await cancelAsk(app, w.askId, "重新检查");
      // Starts over: the waiting limits count from now.
      await update(app, w.id, { state: "watching", ended_at: null, ask_id: null, errors: 0, note: null, created_at: now(), next_check_at: now() });
    }
    await checkWatch(app, w.id);
  }
  return { watches: await ciWatchesFor(app, userId, target, spaces), text: `重新查了 ${latest.length} 个提交` };
}

/** Recheck with nothing watched: the delegation's pushed branches, or the branch's commit on origin. */
async function watchUnwatched(app: App, userId: string, target: CiTarget) {
  if (!("runId" in target)) {
    const root = (await findSpace(app, target.space))?.rootPath;
    const head = root ? git(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${target.branch}`]).stdout.trim() : "";
    return head ? watchPush(app, { userId, pushed: [{ space: target.space, branch: target.branch, head }], manual: true }) : [];
  }
  const rootId = await rootOf(app, target.runId) ?? target.runId;
  const out = (await getRun(app, rootId)).output as { pushed?: { space: string; branch: string; head?: string }[]; work?: { delivered?: { branches: { space: string; branch: string; head: string }[] }[] } };
  const pushed = new Map<string, Pushed>();
  for (const p of [...(out.work?.delivered ?? []).flatMap((d) => d.branches), ...(out.pushed ?? [])]) if (p.head) pushed.set(`${p.space}\0${p.branch}`, { space: p.space, branch: p.branch, head: p.head });
  return watchPush(app, { userId: await runUser(app, rootId), runId: rootId, pushed: [...pushed.values()] });
}
