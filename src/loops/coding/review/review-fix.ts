import { seqFilter, seqFind, seqFlatMap, seqMap, seqSome } from "../../../core/seq.ts";
import { createCodeRound } from "../../supervise/supervisor-code.ts";
import { existsSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import { findingEvent } from "../../../kernel/modules/plugins/hooks/event-store.ts";
import { all, one, run, withinTx, tx } from "../../../core/db.ts";
import { HttpError, now, truncate } from "../../../core/util.ts";
import { anchorHolder, anchorItemEvent, citeFinding, findingHolder } from "../../../context/sources/links/cite-anchors.ts";
import { cancelHostAsks, ROUND_ASKS } from "../../../kernel/asks/asks.ts";
import { isBranchReview, othersReviewOf, worktreesOf } from "../code.ts";
import { canReborrowWorkspace, isBranchWork } from "../branch/code-branch.ts";
import { SEVERITY_LABEL, type FindingRow, type ReviewPlan } from "./review.ts";
import { getRun, runUser, type Run } from "../../../kernel/agent/run/runs.ts";
import type { Execution } from "../../../kernel/agent/execution.ts";
import { markNotesDelivered, notesText, pendingNotes, type RoundReview } from "../code-steer.ts";
import { workOwner } from "../tasks/code-tasks.ts";
import { OWNER } from "../../../core/users.ts";

/**
 * What the owner does with a review's findings (docs/v2/loops/coding/review.md §6): each one is fixed now
 * (`fix`), left for later (`later`), or not changed at all (`wontfix`, with the business reason).
 * Later reviews of the same work are told about the last two so they stop raising them, and a
 * `wontfix` reason is a decision on the item's timeline. A fix starts from the chosen findings plus
 * whatever else the owner writes: a round of the same delegation, or coding on a reviewed branch.
 */
export type Decision = "fix" | "later" | "wontfix";
export const DECISION_LABEL: Record<Decision, string> = { fix: "要改", later: "暂不改", wontfix: "不改" };
type Row = FindingRow & { check_name: string; round: number; code_run_id: string; decision: Decision | null; decision_note: string };

/** The first round of the work a run belongs to, and every round since. */
export async function workRuns(app: App, runId: string): Promise<string[]> {
  const r = await getRun(app, runId);
  const root = (r.input as { continueFrom?: string; codeRunId?: string }).continueFrom ?? (r.input as { codeRunId?: string }).codeRunId ?? r.id;
  return (await all<{ id: string }>(app.db, "select id from runs where id = ? or (kind = 'code' and json_extract(input, '$.continueFrom') = ?) order by created_at", root, root)).map((x) => x.id);
}

/** A targeted re-review narrows that round alone. Walk back to the last complete plan, also for work without a chat chain. */
export async function previousReviewChecks(app: App, runId: string, rounds?: string[]) {
  const ids = rounds ?? await workRuns(app, runId);
  const index = ids.indexOf(runId);
  let fallback: string[] | undefined;
  for (let i = (index < 0 ? ids.length : index) - 1; i >= 0; i--) {
    const r = await getRun(app, ids[i]);
    const checks = (r.output.reviewPlan as ReviewPlan | undefined)?.checks;
    if (!checks?.length) continue;
    if (!(r.input.reviewOnly as string[] | undefined)?.length || (r.input.roundReview as RoundReview | undefined)?.checks?.length) return checks;
    fallback ??= checks;
  }
  return fallback;
}

async function findingOf(app: App, runIds: string[], id: number) {
  const marks = runIds.map(() => "?").join(",");
  return one<Row>(app.db, `select f.*, r.check_name, r.round, r.code_run_id from review_findings f join reviews r on r.id = f.review_id where f.id = ? and r.code_run_id in (${marks})`, id, ...runIds);
}

export async function setFindingDecision(app: App, runId: string, findingId: number, decision: Decision | null, note = "", actor: "agent" | "user" = "user") {
  const f = await findingOf(app, await workRuns(app, runId), findingId);
  if (!f) throw new HttpError(404, `问题 #${findingId} 不属于这次交办或评审`);
  if (decision === "wontfix" && !note.trim()) throw new HttpError(400, "不改要写一句理由（业务上怎么定的）");
  const reason = decision ? note.trim() : "";
  if (f.decision === decision && f.decision_note === reason) return { id: findingId, decision, note: reason };
  await withinTx(app.db, async () => {
    await run(app.db, "update review_findings set decision = ?, decision_note = ? where id = ?", decision, reason, findingId);
    // A business decision outlives this review: it goes on the item, which later work reads.
    const ownerRun = await getRun(app, f.code_run_id);
    const itemId = (ownerRun.input as { itemId?: string }).itemId;
    if (decision === "wontfix" && itemId && await one(app.db, "select 1 from items where id = ?", itemId)) {
      await anchorItemEvent(app, (await run(app.db, "insert into item_events(item_id, at, kind, text, source_refs, actor) values(?,?,?,?,?,?)", itemId, now(), "decision", `评审问题「${f.title}」不改：${note.trim()}`, "[]", "user")).lastInsertRowid);
    }
    await findingEvent(app, "finding.decision", { id: ownerRun.id, spaceId: ownerRun.spaceId, userId: await runUser(app, ownerRun.id) }, f, decision, reason, actor);
  });
  return { id: findingId, decision, note: reason };
}

/**
 * The owner rewrites a finding's suggestion so the coder does not misread the reviewer's: the
 * original stays, the next round gets the owner's version. An empty text goes back to the original.
 * A finding nobody decided on yet is then one to fix.
 */
export async function setFindingSuggestion(app: App, runId: string, findingId: number, text: string) {
  const f = await findingOf(app, await workRuns(app, runId), findingId);
  if (!f) throw new HttpError(404, `问题 #${findingId} 不属于这次交办或评审`);
  const t = text.trim();
  await run(app.db, "update review_findings set owner_suggestion = ? where id = ?", t && t !== f.suggestion.trim() ? t : null, findingId);
  if (t && !f.decision) await setFindingDecision(app, runId, findingId, "fix");
  const after = (await one<{ owner_suggestion: string | null; decision: Decision | null }>(app.db, "select owner_suggestion, decision from review_findings where id = ?", findingId))!;
  return { id: findingId, ownerSuggestion: after.owner_suggestion, decision: after.decision };
}

/**
 * A finding re-described (the owner could not follow it): a new title, detail and, when given,
 * suggestion, written after reading the code again. The reviewer's first wording stays in `revised`
 * (kept from the first rewrite on), shown under the new one.
 */
export async function reviseFinding(app: App, runId: string, findingId: number, next: { title?: string; detail: string; suggestion?: string }) {
  const f = await findingOf(app, await workRuns(app, runId), findingId);
  if (!f) throw new HttpError(404, `问题 #${findingId} 不属于这次交办或评审`);
  const original = f.revised ?? JSON.stringify({ title: f.title, detail: f.detail, suggestion: f.suggestion, at: now() });
  const title = next.title?.trim() || f.title;
  const suggestion = next.suggestion?.trim() ? next.suggestion.trim() : f.suggestion;
  await run(app.db, "update review_findings set title = ?, detail = ?, suggestion = ?, revised = ? where id = ?", title, next.detail.trim(), suggestion, original, findingId);
  await anchorHolder(app, await findingHolder(app, findingId));
  return { id: findingId, title };
}

const bareBranch = (b: string) => b.replace(/^refs\/heads\//, "").replace(/^origin\//, "");

/** The branch each repository of a work is on: the reviewed branch, the one it started from, or the one it lands on. */
async function workBranches(app: App, rootId: string): Promise<Record<string, string>> {
  const input = (await getRun(app, rootId)).input as { branches?: Record<string, { branch: string }>; fromBranches?: Record<string, string>; branchNames?: Record<string, string> };
  if (input.branches) return Object.fromEntries(Object.entries(input.branches).map(([s, b]) => [s, bareBranch(b.branch)]));
  const out: Record<string, string> = {};
  for (const w of await worktreesOf(app, rootId)) {
    const b = input.fromBranches?.[w.space] ?? input.branchNames?.[w.space] ?? w.targetBranch ?? (w.commits ? w.branch : null);
    if (b) out[w.space] = bareBranch(b);
  }
  for (const [s, b] of Object.entries({ ...input.branchNames, ...input.fromBranches })) out[s] ??= bareBranch(b);
  return out;
}

type BranchWork = { rootId: string; latestId: string; title: string; rootTitle: string; branchReview: boolean; status: string; applied: boolean; appliedAt: string | null; createdAt: string };

/** Every other delegation and branch review of the last 30 days on a branch of this work, newest first (discarded ones left out). */
async function branchWork(app: App, runId: string, userId: string): Promise<BranchWork[]> {
  const rootId = (await workRuns(app, runId))[0];
  const mine = Object.entries(await workBranches(app, rootId));
  if (!mine.length) return [];
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const roots = await all<{ id: string }>(app.db, "select id from runs where kind = 'code' and id != ? and json_extract(input, '$.continueFrom') is null and coalesce(user_id, ?) = ? and created_at > ? order by created_at desc limit 100", rootId, OWNER, userId, since);
  const out: BranchWork[] = [];
  for (const { id } of roots) {
    const theirs = await workBranches(app, id);
    if (!mine.some(([space, b]) => theirs[space] === b)) continue;
    const rounds = await seqMap(await workRuns(app, id), (x) => getRun(app, x));
    if (rounds.some((r) => r.output.discardedAt)) continue;
    const last = rounds.at(-1)!;
    out.push({ rootId: id, latestId: last.id, title: last.title, rootTitle: rounds[0].title, branchReview: isBranchReview(rounds[0]), status: last.status, applied: rounds.some((r) => r.output.appliedAt), appliedAt: (rounds.map((r) => r.output.appliedAt as string | undefined).filter(Boolean).at(-1)) ?? null, createdAt: rounds[0].createdAt });
  }
  return out;
}

/**
 * The other unfinished delegations and branch reviews on the same branch of the same repositories
 * (two reviews of one branch, by different AIs): their findings can be fixed in one go.
 */
export async function sameBranchWork(app: App, runId: string, userId: string) {
  return (await branchWork(app, runId, userId)).filter((w) => !w.applied).map(({ rootId, latestId, title, branchReview }) => ({ rootId, latestId, title, branchReview }));
}

/**
 * The newest code on the branch beyond what this review saw: a delegation started after it, or (for a
 * branch review) one still holding unapplied changes to the branch. Questions and fixes from this
 * older review look at that code. Other branch reviews change no code and do not count.
 */
export async function newerWork(app: App, runId: string, userId: string) {
  const root = await getRun(app, (await workRuns(app, runId))[0]);
  const review = isBranchReview(root);
  const w = (await branchWork(app, runId, userId)).find((x) => !x.branchReview && (x.createdAt > root.createdAt || (review && !x.applied)));
  return w ? { rootId: w.rootId, latestId: w.latestId, title: w.rootTitle, branchReview: w.branchReview, status: w.status, applied: w.applied } : null;
}

/** Whether a round has a requirement split: its own (req-split / submit_change_points) or one a check gave. */
async function hasSplit(app: App, r: Run) {
  if (((r.output as { changePoints?: { points?: unknown[] } }).changePoints?.points ?? []).length) return true;
  return !!await one(app.db, "select 1 from reviews where code_run_id = ? and change_points is not null and change_points not in ('', '[]')", r.id);
}

/**
 * The requirement split to show for a round that has none of its own (a fix round reviewed without
 * one, a delegation that only changes code style): the latest earlier round of the same work with a
 * split, else the latest round with one in other work on the branch (its branch reviews). Shown with
 * that round's code, since the split's locations point there.
 */
export async function inheritedSplit(app: App, runId: string, userId: string) {
  const own = await workRuns(app, runId);
  const upTo = own.indexOf(runId);
  const earlier = own.slice(0, upTo < 0 ? own.length : upTo).reverse();
  const candidates = [...earlier.map((id) => ({ id, rootId: own[0] })), ...await seqFlatMap(await branchWork(app, runId, userId), async (w) => (await workRuns(app, w.rootId)).reverse().map((id) => ({ id, rootId: w.rootId })))];
  for (const c of candidates) {
    const r = await getRun(app, c.id);
    if (!await hasSplit(app, r)) continue;
    const root = await getRun(app, c.rootId);
    return { runId: r.id, rootId: root.id, title: root.title, round: (r.input as { round?: number }).round ?? 1, sameWork: c.rootId === own[0], branchReview: isBranchReview(root) };
  }
  return null;
}

/**
 * Findings of this review that later work on the branch took on (`by`: a round of it) — set when a
 * fix chooses them, or by the owner for work started elsewhere. `by: null` puts them back to open.
 */
export async function markFindingsFixed(app: App, runId: string, findingIds: number[], by: string | null, userId: string) {
  const runs = await workRuns(app, runId);
  for (const id of findingIds) if (!await findingOf(app, runs, id)) throw new HttpError(404, `问题 #${id} 不属于这次交办或评审`);
  if (by) {
    const target = await one<{ id: string; kind: string }>(app.db, "select id, kind from runs where id = ?", by);
    const ok = !!target && target.kind === "code" && (runs.includes(by) || await seqSome(await branchWork(app, runId, userId), async (w) => (await workRuns(app, w.rootId)).includes(by)));
    if (!ok) throw new HttpError(400, `${by} 不是同一分支上的编码`);
  }
  for (const id of findingIds) await run(app.db, "update review_findings set fixed_by = ? where id = ?", by, id);
  return { ids: findingIds, by };
}

/** The rounds findings were handed to, as a review shows them (修改中 / 已修改 / 已应用; a discarded one no longer counts). */
export async function fixedByInfo(app: App, runIds: string[]) {
  const out: Record<string, { rootId: string; title: string; status: string; applied: boolean; discarded: boolean }> = {};
  for (const id of new Set(runIds)) {
    if (!await one(app.db, "select 1 from runs where id = ?", id)) continue;
    const rounds = await seqMap(await workRuns(app, id), (x) => getRun(app, x));
    const round = rounds.find((x) => x.id === id) ?? rounds.at(-1)!;
    out[id] = { rootId: rounds[0].id, title: rounds[0].title, status: round.status, applied: rounds.some((x) => x.output.appliedAt), discarded: rounds.some((x) => x.output.discardedAt) };
  }
  return out;
}

/** Findings the owner chose not to change now or at all, across the given work. */
export async function ownerDecisions(app: App, runIds: string[]) {
  if (!runIds.length) return [];
  const marks = runIds.map(() => "?").join(",");
  return all<Row>(app.db, `select f.*, r.check_name, r.round, r.code_run_id from review_findings f join reviews r on r.id = f.review_id where r.code_run_id in (${marks}) and f.decision in ('later', 'wontfix') order by f.id`, ...runIds);
}

const where = (f: Pick<Row, "file_path" | "line">) => (f.file_path ? `${f.file_path}${f.line ? `:${f.line}` : ""}` : "");

/** For a review's task: what the owner already decided, so the reviewers do not raise it again. */
export async function decisionsBrief(app: App, runIds: string[], excludeIds: number[] = []) {
  const list = (await ownerDecisions(app, runIds)).filter(f => !excludeIds.includes(f.id));
  if (!list.length) return "";
  return [
    "## 本人已经定了的问题",
    "下面这些本人看过评审后决定这次不改（“不改”是业务上的决定，附理由）。不要再把它们作为问题提出；只有改动让它们变得更严重、或理由已经不成立时才指出，并说明为什么。",
    ...list.map((f) => `- [${DECISION_LABEL[f.decision!]}] ${f.title}${where(f) ? `（${where(f)}）` : ""}${f.decision_note ? `：${f.decision_note}` : ""}`),
  ].join("\n");
}

/**
 * Start fixing a review's findings: the chosen ones (marked `fix`) and the owner's own text become
 * the task, with the findings left alone listed so the coder does not touch them. A delegation
 * continues as its next round; a reviewed branch is coded on (`fromBranches`), for the same item.
 */
/**
 * An unapplied delegation that still holds a worktree for one of these repositories and lands on
 * `branch`. New work on that branch continues there instead of opening a second worktree: two
 * delegations changing one branch side by side end with the owner merging them by hand.
 */
export async function openDelegationOn(app: App, repos: string[], branch: string | null | undefined, userId: string): Promise<Run | null> {
  if (!branch) return null;
  const want = branch.replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const roots = await all<{ id: string }>(app.db, "select id from runs where kind = 'code' and json_extract(input, '$.continueFrom') is null and json_extract(input, '$.branches') is null and json_extract(output, '$.appliedAt') is null and json_extract(output, '$.discardedAt') is null and coalesce(user_id, ?) = ? and created_at > ? order by created_at desc limit 50", OWNER, userId, since);
  for (const { id } of roots) {
    // One still queued or preparing has no worktree yet: the branch it asked for counts (two flows'
    // stages delegating on one branch minutes apart would otherwise both start).
    if (!(await worktreesOf(app, id)).some((w) => repos.includes(w.space) && w.targetBranch === want && (w.commits || existsSync(w.path))) && !await askedFor(app, id, repos, want)) continue;
    const rounds = await seqMap(await workRuns(app, id), (x) => getRun(app, x));
    if (rounds.some((x) => x.output.appliedAt || x.output.discardedAt)) continue;
    return rounds.at(-1)!;
  }
  return null;
}

/** A delegation not yet on its worktree (queued, preparing) that asked to work on `branch` in one of `repos`. */
async function askedFor(app: App, id: string, repos: string[], branch: string) {
  const r = await getRun(app, id);
  if (!["queued", "running"].includes(r.status) || (r.output.worktrees as unknown[] | undefined)?.length) return false;
  const asked = { ...(r.input.fromBranches ?? {}), ...(r.input.branchNames ?? {}) } as Record<string, string>;
  return Object.entries(asked).some(([space, b]) => repos.includes(space) && b.replace(/^refs\/heads\//, "").replace(/^origin\//, "") === branch);
}

/** Task-driven delegations on a branch that were confirmed (pushed), newest first: a new one on it carries on what they left. */
export async function confirmedWorkOn(app: App, repos: string[], branch: string | null | undefined, userId: string, except: string): Promise<string[]> {
  if (!branch) return [];
  const want = branch.replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  const since = new Date(Date.now() - 60 * 86400_000).toISOString();
  const roots = await all<{ id: string }>(app.db, "select id from runs where kind = 'code' and id != ? and json_extract(input, '$.continueFrom') is null and json_extract(input, '$.taskMode') = 1 and json_extract(output, '$.appliedAt') is not null and json_extract(output, '$.discardedAt') is null and coalesce(user_id, ?) = ? and created_at > ? order by created_at desc limit 20", except, OWNER, userId, since);
  return (await seqFilter(roots, async ({ id }) => (await worktreesOf(app, id)).some((w) => repos.includes(w.space) && w.targetBranch === want))).map((r) => r.id);
}

/** The item of the latest delegation on a branch (applied or not): new work on the branch belongs to it too. */
export async function itemOnBranch(app: App, repos: string[], branch: string | null | undefined, userId: string): Promise<string | null> {
  if (!branch) return null;
  const want = branch.replace(/^refs\/heads\//, "").replace(/^origin\//, "");
  const since = new Date(Date.now() - 60 * 86400_000).toISOString();
  const roots = await all<{ id: string; item: string }>(app.db, "select id, json_extract(input, '$.itemId') item from runs where kind = 'code' and json_extract(input, '$.continueFrom') is null and json_extract(input, '$.itemId') is not null and coalesce(user_id, ?) = ? and created_at > ? order by created_at desc limit 50", OWNER, userId, since);
  return (await seqFind(roots, async ({ id }) => (await worktreesOf(app, id)).some((w) => repos.includes(w.space) && w.targetBranch === want)))?.item ?? null;
}

export const OTHERS_BRANCH = "这是别人的分支，这次评审只出结论，问题交给作者改，不会在这条分支上动代码。要自己接手改，在评审页上选好问题再点“开始修改”。";

// `withSameBranch`: the owner looked at the other reviews of the same branch too (sameBranchWork); their findings may be chosen, and what is left there waits as well.
export async function startFix(app: App, runId: string, req: { findingIds: number[]; text?: string; review?: RoundReview; execution?: Execution; reviewExecution?: Execution; applyFirst?: boolean; withSameBranch?: boolean; actor?: "agent" | "user"; ownHand?: boolean }, userId: string): Promise<Run> {
  const runs = await workRuns(app, runId);
  // Someone else's branch: the review gives its conclusion and the author fixes. Coding on that branch
  // starts only from the owner's own hand on the review's page (`ownHand`), never from a card or an agent.
  if (!req.ownHand && await othersReviewOf(app, await getRun(app, runs[0])))
    throw new HttpError(409, OTHERS_BRANCH);
  const initiator = await workOwner(app, runs[0], userId);
  const last = await getRun(app, runs.at(-1)!);
  if (!req.findingIds.length && !req.text?.trim()) throw new HttpError(400, "选几个要改的问题，或者写下要改什么");
  const others = req.withSameBranch ? await sameBranchWork(app, runId, initiator) : [];
  const pool = [...runs, ...await seqFlatMap(others, (o) => workRuns(app, o.rootId))];
  const chosen = await seqMap(req.findingIds, async (id) => await findingOf(app, pool, id) ?? (() => { throw new HttpError(404, `问题 #${id} 不属于这次交办或评审，也不属于同一分支的其他评审`); })());
  const accepted = async (next: Run) => {
    // Failed requests must leave the review's actions available for retry. The other reviews of the
    // branch taken up here are answered too: what was not picked from them waits (“暂不改”).
    for (const id of [...runs, ...await seqFlatMap(others, (o) => workRuns(app, o.rootId))]) await cancelHostAsks(app, id, ROUND_ASKS);
    // Each chosen finding remembers the round that takes it on, so its review (when that is another
    // one of the branch, or an older one opened later) shows it as being fixed rather than open.
    await withinTx(app.db, async () => {
      const owners = new Map<string, { id: string; userId: string; spaceId: string | null }>();
      const publish = async (id: string, f: Pick<FindingRow, "id" | "file_path" | "line">, decision: Decision) => {
        let owner = owners.get(id);
        if (!owner) {
          owner = { id, userId, spaceId: (await getRun(app, id)).spaceId };
          owners.set(id, owner);
        }
        await findingEvent(app, "finding.decision", owner, f, decision, "", req.actor ?? "user");
      };
      for (const f of chosen) {
        await run(app.db, "update review_findings set decision = 'fix', decision_note = '', fixed_by = ? where id = ?", next.id, f.id);
        if (f.decision !== "fix" || f.decision_note) await publish(f.code_run_id, f, "fix");
      }
      for (const latest of [last.id, ...others.map(o => o.latestId)]) {
        const deferred = await all<Pick<FindingRow, "id" | "file_path" | "line">>(app.db, `update review_findings set decision = 'later'
          where decision is null and severity != 'nit' and state in ('open','accepted') and review_id in (select id from reviews where code_run_id=?)
          returning id,file_path,line`, latest);
        for (const f of deferred) await publish(latest, f, "later");
      }
    });
    return next;
  };
  const task = [
    `# 按评审修改：${last.title}`,
    chosen.length ? `本人从评审（运行 ${runs[0]}${others.length ? `，以及同一分支的 ${others.map((o) => o.rootId).join("、")}` : ""}）里选定要改的问题：\n\n${(await seqMap(chosen, async (f, i) => [
      `${i + 1}. [${SEVERITY_LABEL[f.severity]}] ${f.title}${where(f) ? ` — ${where(f)}` : ""}`,
      f.detail && `   问题：${await citeFinding(app, f.id, truncate(f.detail, 1500))}`,
      f.owner_suggestion?.trim() ? `   建议（本人改写，以此为准）：${truncate(f.owner_suggestion.trim(), 2000)}` : f.suggestion && `   建议：${truncate(f.suggestion, 1000)}`,
      f.triage_note && `   评审负责人：${f.triage_note}`,
    ].filter(Boolean).join("\n"))).join("\n")}` : "",
    req.text?.trim() ? `## 本人补充的要求\n\n${req.text.trim()}` : "",
    (await decisionsBrief(app, pool, req.findingIds)).replace("## 本人已经定了的问题", "## 这次不改的问题").replace(/下面这些[^\n]*/, "下面这些本人决定这次不改，不要动它们："),
  ].filter(Boolean).join("\n\n");

  const root = await getRun(app, runs[0]);
  const input = root.input as { repos?: string[]; branches?: Record<string, { branch: string }>; readSpaces?: string[]; itemId?: string; contextItemId?: string };
  const branchReview = isBranchReview(root);
  const repos = input.repos ?? (await worktreesOf(app, root.id)).map((w) => w.space);
  // A delegation already confirmed onto its work branch: what is asked now is new work on that branch,
  // the next round of a delegation still open there, else a new delegation on the branch's latest.
  const applied = !branchReview && !!(last.output.appliedAt || root.output.appliedAt) && !last.output.discardedAt && isBranchWork(await worktreesOf(app, root.id));
  const confirmedOn: Record<string, string> = applied ? Object.fromEntries((await worktreesOf(app, root.id)).filter((w) => w.commits && w.targetBranch).map((w) => [w.space, w.targetBranch!])) : {};
  // A reviewed branch that a delegation is already changing: the fix is that delegation's next round.
  const into = branchReview || applied ? await openDelegationOn(app, repos, Object.values(input.branches ?? {})[0]?.branch ?? Object.values(confirmedOn)[0], initiator) : last;
  if (into && (branchReview || applied) && ["queued", "running"].includes(into.status))
    throw new HttpError(409, `交办 ${into.id}（${into.title}）正在改同一个分支，等这一轮结束再改；要马上加要求，补充给正在编码的 Agent（运行页“补充”或 continue_code_run 带 when=now）`);
  if (req.applyFirst && (!into || into !== last)) throw new HttpError(400, "分支评审没有可应用的改动；先应用要在交办编码上做");
  if (into) {
    // Applied as a patch: the change sits in the target folder, maybe uncommitted, where a new delegation would not see it.
    if (into.output.appliedAt || into.output.discardedAt) throw new HttpError(409, into.output.discardedAt ? "这次交办已经丢弃，改动不在了；请重新交办" : "这次交办的改动已经应用到目标目录；提交以后另开交办接着改");
    // A task-driven delegation: the chosen findings are tasks (taken up again if they were settled),
    // the owner's words one more, and the loop goes on with a fresh budget (code-loop.ts).
    const tasks = await import("../tasks/code-tasks.ts");
    // One started before the task loop goes on driven by tasks from the owner's next request on
    // (agents.autoAdvance.taskLoop): what its rounds did is one checkpoint, and the first stage review
    // after it looks at the whole change.
    const kept = await worktreesOf(app, await tasks.workRootOf(app, into.id));
    // (`into` is that delegation also when the fix starts from a review of its branch.)
    if (!await tasks.isTaskWork(app, into.id) && !isBranchReview(into) && app.config.agents.autoAdvance.taskLoop && kept.length && kept.every((w) => existsSync(w.path))) {
      const rootId = await tasks.workRootOf(app, into.id);
      await run(app.db, "update runs set input = json_set(input, '$.taskMode', json('true')) where id = ?", rootId);
      if (!(await tasks.listCheckpoints(app, rootId)).length) await tasks.recordCheckpoint(app, rootId, await worktreesOf(app, rootId), "host", [], "改成按修改项推进之前的各轮");
    }
    if (await tasks.isTaskWork(app, into.id)) {
      const rootId = await tasks.workRootOf(app, into.id);
      // The checks the owner picked hold for the stage reviews from here (code-loop.ts planStage).
      if (req.review) await (await import("../code-steer.ts")).setRoundReview(app, into.id, req.review);
      for (const f of chosen) {
        const t = await tasks.taskForFinding(app, rootId, f, userId);
        if (["done", "wontdo", "reverted"].includes(t.state)) await tasks.updateTask(app, rootId, t.seq, { state: "todo", attempts: 0 }, { by: userId, kind: "owner", text: "本人要求再改" });
      }
      if (req.text?.trim()) await tasks.addTask(app, rootId, { title: truncate(req.text.trim().split("\n")[0], 120), doneWhen: req.text.trim(), kind: "owner", origin: { note: req.text.trim() } }, userId);
      const loop = await import("../code-loop.ts");
      // Another AI named with the fix holds for the rounds from this one on, as on continue_code_run's own path.
      await loop.setWorkAI(app, rootId, { execution: req.execution, reviewExecution: req.reviewExecution });
      const next = await loop.advanceWork(app, rootId, { owner: true });
      return accepted(next ?? await tasks.lastRound(app, rootId));
    }
    // “先应用到原分支，再接着改”: the owner gets what is done now; the next round goes on in the same worktree.
    if (req.applyFirst) await (await import("../code.ts")).applyCodeRun(app, into.id, { keepWorking: true });
    const { codeChainFor, queueNextCodeRound } = await import("../tasks/code-chain.ts");
    const chain = await codeChainFor(app, into) ?? (into.output as { codeChain?: import("../tasks/code-chain.ts").CodeChain }).codeChain ?? null;
    // Work on the branch that landed after this delegation started (another delegation applied):
    // bring it in before coding, so the fix is made on the latest code.
    const landed = !branchReview && (await branchWork(app, into.id, initiator)).some((w) => !!w.appliedAt && w.appliedAt > root.createdAt);
    // The owner starts this round here: this machine's coding and review Agents do it, also when an
    // outside Agent coded or reviewed the rounds before (their peerCoder / peerReviewer stay behind).
    const extraInput = { ...(branchReview ? { fromReview: root.id } : {}), ...(req.reviewExecution ? { reviewExecution: req.reviewExecution } : {}), ...(req.execution ? { execution: req.execution } : {}), ...(landed ? { sync: { pull: true } } : {}), peerCoder: undefined, peerReviewer: undefined };
    const intoRuns = await workRuns(app, into.id);
    // Fixing chosen findings: the next round re-reviews only the checks that raised them, and every
    // check every `rereviewAllEvery` rounds (as when review-lead names them). The owner's own words,
    // or the checks the owner picked for the next rounds, leave the plan as it is.
    const every = app.config.review.rereviewAllEvery;
    const reviewOnly = chosen.length && !req.text?.trim() && !req.review?.checks?.length && (intoRuns.length + 1) % every !== 0 ? [...new Set(chosen.map((f) => f.check_name))] : undefined;
    if (!chain) return accepted(await queueStandaloneFix(app, intoRuns[0], into.id, task, userId, { ...extraInput, ...(req.review ? { roundReview: req.review } : {}), reviewOnly }));
    const sessionId = (await seqMap(intoRuns, async (id) => ((await getRun(app, id)).output as { coderSessionId?: string }).coderSessionId)).filter(Boolean).at(-1);
    // Another coder AI cannot resume the old one's session.
    const next = await queueNextCodeRound(app, chain, task, { resumeSessionId: req.execution ? undefined : sessionId, manual: true, roundReview: req.review, execution: req.execution, reviewExecution: req.reviewExecution, reviewOnly, extraInput });
    if (!next) throw new HttpError(409, "原交办记录不完整，无法继续");
    return accepted(next.run);
  }
  const r = await createCodeRound(app, {
    kind: "code",
    spaceId: root.spaceId,
    title: truncate(`${applied ? "接着改" : "按评审修改"}：${root.title}`, 80),
    input: {
      task,
      repos,
      fromBranches: { ...Object.fromEntries(Object.entries(input.branches ?? {}).map(([space, b]) => [space, b.branch])), ...confirmedOn },
      readSpaces: input.readSpaces,
      itemId: input.itemId,
      contextItemId: input.contextItemId,
      roundReview: req.review,
      execution: req.execution,
      reviewExecution: req.reviewExecution,
      reviewExecutions: (input as { reviewExecutions?: Record<string, Execution> }).reviewExecutions,
      fromReview: root.id,
      // Others may have pushed to the branch since it was confirmed: start from origin's latest.
      ...(applied ? { sync: { pull: true } } : {}),
      ...(app.config.agents.autoAdvance.taskLoop ? { taskMode: true } : {}),
    },
    // Under the conversation that asked for the review, so progress and results go back there.
    parentId: root.parentId,
    userId: initiator,
  });
  // Task-driven: each chosen finding is a task its check verifies, the owner's words one more.
  if (r.input.taskMode) {
    const tasks = await import("../tasks/code-tasks.ts");
    for (const f of chosen) await tasks.taskForFinding(app, r.id, f, userId);
    if (req.text?.trim()) await tasks.addTask(app, r.id, { title: truncate(req.text.trim().split("\n")[0], 120), doneWhen: req.text.trim(), kind: "owner", origin: { note: req.text.trim() } }, userId);
    // What the confirmed delegation left (unfinished, set aside) carries on here.
    if (applied) await tasks.carryTasks(app, r.id, [root.id]);
  }
  const { codeChainFor } = await import("../tasks/code-chain.ts");
  await codeChainFor(app, r);
  if (input.itemId && await one(app.db, "select 1 from items where id = ?", input.itemId)) {
    const { linkRunToItem } = await import("../../../context/items/work/materials.ts");
    await linkRunToItem(app, r, input.itemId, userId);
  }
  return accepted(r);
}

/**
 * Cards about rounds the work has moved past, left open by versions that only closed the result card
 * of the review a fix started from: a later round of the same work, an apply or a discard, or findings
 * other work on the branch took up. Run at start; returns how many were closed.
 */
export async function sweepRoundAsks(app: App): Promise<number> {
  const open = await all<{ id: string; run_id: string | null }>(app.db, `select id, run_id from asks where status = 'pending' and json_extract(context, '$.handler') in (${ROUND_ASKS.map(() => "?").join(",")})`, ...ROUND_ASKS);
  const stale = new Set<string>();
  for (const a of open) {
    if (!a.run_id || !await one(app.db, "select 1 from runs where id = ? and kind = 'code'", a.run_id)) continue;
    const rounds = await seqMap(await workRuns(app, a.run_id), (id) => getRun(app, id));
    const taken = await one(app.db, "select 1 from review_findings f join reviews v on v.id = f.review_id where v.code_run_id = ? and f.fixed_by is not null", a.run_id);
    if (rounds.at(-1)!.id !== a.run_id || rounds.some((r) => r.output.appliedAt || r.output.discardedAt) || taken) stale.add(a.run_id);
  }
  for (const id of stale) await cancelHostAsks(app, id, ROUND_ASKS);
  return stale.size;
}

/**
 * A round left waiting for an outside Agent to code (peer-code.ts) that the owner wants done here:
 * the same task as the next round, coded and reviewed by this machine's Agents. Findings handed to
 * the waiting round move to the new one.
 */
export async function codeHere(app: App, runId: string, userId: string): Promise<Run> {
  const r = await getRun(app, runId);
  if (r.kind !== "code" || r.output.verdict !== "awaiting-peer-code") throw new HttpError(409, "这一轮不是在等外部 Agent 编码");
  const rootId = String(r.input.continueFrom ?? r.id);
  const next = await queueStandaloneFix(app, rootId, r.id, String(r.input.task ?? ""), userId, { reviewOnly: r.input.reviewOnly, peerCoder: undefined, peerReviewer: undefined });
  await run(app.db, "update review_findings set fixed_by = ? where fixed_by = ?", next.id, r.id);
  return next;
}

/** Web/CLI work has no conversation to report to, but still owns reusable worktrees. `extraInput`: a round of Git work (code-sync.ts). */
// `allowRunning`: the round that queues its own successor (a task-driven delegation, code-loop.ts) is still running.
export async function queueStandaloneFix(app: App, rootId: string, expectedLastId: string, task: string, userId: string, extraInput: Record<string, unknown> = {}, opts: { allowRunning?: string } = {}): Promise<Run> {
  const { next, rounds } = await tx(app.db, async () => {
    const rounds = await seqMap(await workRuns(app, rootId), id => getRun(app, id));
    const last = rounds.at(-1)!;
    if (last.id !== expectedLastId || rounds.some(r => r.id !== opts.allowRunning && ["queued", "running"].includes(r.status)))
      throw new HttpError(409, `已有修改轮次 ${last.id}，请等待完成后继续`);
    if (rounds.some(r => r.output.appliedAt || r.output.discardedAt))
      throw new HttpError(409, "原交办已应用或丢弃，工作区已释放，不能续轮");
    const worktrees = await worktreesOf(app, rootId);
    const missing = worktrees.filter(w => !existsSync(w.path));
    if (!worktrees.length || (missing.length && (rounds.some(r => r.output.supersededBy) || await seqSome(missing, async w => !await canReborrowWorkspace(app, w)))))
      throw new HttpError(409, "原工作区缺失，不能续轮；请重新交办");
    const sessionId = rounds.map(r => r.output.coderSessionId).filter(Boolean).at(-1);
    const notes = await pendingNotes(app, last.id);
    const roundNotes = notes.length ? notesText(notes, app.config.timezone) : undefined;
    const next = await createCodeRound(app, {
      kind: "code", spaceId: last.spaceId, userId: await workOwner(app, rootId, userId),
      title: truncate(`交办第 ${rounds.length + 1} 轮：${task.split("\n")[0]}`, 80),
      input: {
        ...last.input,
        // The caller supplies this round's Git operations, review filters and peer handoff.
        sync: undefined, syncOnly: undefined, syncResume: undefined, syncResumeFrom: undefined,
        moveToTarget: undefined, moveToTargetMode: undefined,
        reviewOnly: undefined, peerFinished: undefined, lessonBases: undefined,
        roundNotes,
        ...extraInput,
        // A new round starts with its own recovery and login state.
        retryOf: undefined, restarted: undefined, aiLoginWait: undefined,
        task: roundNotes && !last.input.taskMode ? `${task}\n\n${roundNotes}` : task,
        continueFrom: rootId,
        resumeSessionId: sessionId,
        round: rounds.length + 1,
      },
      parentId: last.parentId,
    });
    if (notes.length) await markNotesDelivered(app, last.id, notes);
    return { next, rounds };
  });
  // The work moved on: what the earlier rounds asked the owner (plan, result, a stop) is answered.
  for (const r of rounds) await cancelHostAsks(app, r.id, ROUND_ASKS);
  return next;
}
