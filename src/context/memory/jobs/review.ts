import { seqEvery, seqFilter, seqFlatMap, seqMap } from "../../../core/seq.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { firedBySchedule } from "../../../kernel/runs/run-trigger.ts";
import { noteReviewCandidates, notesAwaitingReview, notesSettledUnseen, NOTE_LABELS } from "../../sources/intake/attention.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { relatedIds } from "../../../core/spaces.ts";
import { HttpError, json, now, sha256, truncate } from "../../../core/util.ts";
import { can, requirePerm } from "../../../kernel/identity/permissions.ts";
import { runReadScope } from "../../../kernel/identity/run-subjects.ts";
import { spaceJobUser } from "../../../kernel/identity/space-jobs.ts";
import { seesPrivateIn } from "../../../kernel/identity/visibility/private.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { citeChanges, citeChangesText, citedForReview, type CiteChange } from "../../sources/links/cite-anchors.ts";
import { runRole } from "../../../kernel/agent/run/runner.ts";
import { createRun, listRuns, runUser, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { awaitingReview, forNextBatch, markReviewed, proposalsAwaitingReview, similarMemories, unreviewedMemories } from "../quality.ts";
import { finish, offer, RETRY_AFTER, RETRY_BATCH, seenBefore, skip, unanswered, type Batch, type SkipReason } from "../../shared/batch-results.ts";
import { getMemory } from "../store.ts";
import { agent, quietOf } from "../../../kernel/agent/jobs/role.ts";

const access = {
  "note-review": ["sources.view", "sources.edit"],
  "memory-review": ["memories.view", "memory.write"],
  "memory-organize": ["memories.view", "memory.write"],
} as const;

async function scheduledUser(app: App, kind: keyof typeof access, spaceId: string) {
  const userId = await spaceJobUser(app, spaceId);
  return userId && await seqEvery(access[kind], p => can(app, userId, p, spaceId)) ? userId : null;
}

/** Review is always automatic. Folder upkeep can also be requested by an editor. Older automatic
 * runs have neither a marker nor an explicit user, so they must still match the space's owner. */
async function maintenance(ctx: RunContext, kind: keyof typeof access) {
  const { app, run } = ctx;
  const spaceId = run.spaceId;
  if (!spaceId) throw new HttpError(403, "缺少要维护的空间");
  const userId = await runUser(app, run.id);
  const auto = kind !== "memory-organize" || !!run.input.auto ||
    !await one(app.db, "select 1 from runs where id=? and user_id is not null", run.id);
  if (auto && userId !== await spaceJobUser(app, spaceId)) throw new HttpError(403, "这次自动维护不属于当前空间的主人");
  for (const p of access[kind]) await requirePerm(app, userId, p, spaceId);
  if (!(await runReadScope(app, run.id, [spaceId])).length) throw new HttpError(403, "要维护的空间不在这次运行的范围内");
  return { userId, spaceId, auto };
}

// ------------------------------------------------------------- source note review

/**
 * Whether a space's hourly review is due: `minBatch` waiting, or some waiting and `maxWaitHours` since
 * its last finished review (never reviewed: since the oldest waiting one). A review a few records at a
 * time starts the reviewer each hour for little. “Run now” on the settings page does not wait.
 */
async function reviewDue(app: App, kind: string, spaceId: string, n: number, oldest: string | null, cfg: { minBatch: number; maxWaitHours: number }) {
  if (n <= 0) return false;
  if (n >= cfg.minBatch || !firedBySchedule()) return true;
  const last = (await one<{ at: string | null }>(app.db, "select max(coalesce(finished_at, created_at)) at from runs where kind = ? and space_id = ? and status = 'done'", kind, spaceId))?.at ?? oldest;
  return !last || Date.now() - Date.parse(last) >= cfg.maxWaitHours * 3600_000;
}

/** 连着两批没轮到的，每个空间单独几条再看一次，不等凑够一批。 */
async function retries(app: App, kind: "note-review" | "memory-review", title: string, stuck: { space_id: string; id: string }[]) {
  const by = new Map<string, string[]>();
  for (const s of stuck) by.set(s.space_id, [...(by.get(s.space_id) ?? []), s.id]);
  return seqFlatMap([...by], async ([spaceId, ids]) => {
    const userId = await scheduledUser(app, kind, spaceId), retry = ids.slice(0, RETRY_BATCH);
    return userId ? [await createRun(app, { kind, spaceId, userId, title: `${title}（${retry.length}）`, input: { retry } })] : [];
  });
}

export async function scheduleNoteReview(app: App) {
  const cfg = app.config.notes.review;
  if (!cfg.enabled) return [];
  if (await one(app.db, "select 1 from runs where kind = 'note-review' and status in ('queued','running') limit 1")) return [];
  const waiting = await notesAwaitingReview(app), spaces = new Map<string, typeof waiting>();
  for (const n of waiting) if (n.misses < RETRY_AFTER) (spaces.get(n.space_id) ?? spaces.set(n.space_id, []).get(n.space_id)!).push(n);
  const due = await seqFlatMap(await seqFilter([...spaces], ([spaceId, ns]) => reviewDue(app, "note-review", spaceId, ns.length, ns[0].created_at, cfg)), async ([spaceId, ns]) => {
      const userId = await scheduledUser(app, "note-review", spaceId);
      return userId ? [await createRun(app, { kind: "note-review", spaceId, userId, title: `复核材料标注（${ns.length}）` })] : [];
    });
  const stuck = await seqFilter(waiting, async (n) => n.misses >= RETRY_AFTER && await sourceVisible(app, await scheduledUser(app, "note-review", n.space_id) ?? "", n.source_id) === true);
  return [...due, ...await retries(app, "note-review", "单独再看没轮到的标注", stuck)];
}

/** 交出去过、还没结果的标注里，等的时候已经被取代、删掉或由人定了的，和从没交出去就这样了的，记下原因。 */
async function settleNotes(app: App, b: Batch) {
  const before = await seqFlatMap(await unanswered(app, b), async (l) => {
    const n = await one<{ status: string; gone: number }>(app.db, `select n.status, case when n.stale_at is not null or s.deleted_at is not null then 1 else 0 end gone
      from source_notes n join sources s on s.id = n.source_id where n.id = ?`, Number(l.target));
    return n && n.status === "pending" && !n.gone ? [] : [{ id: l.target, version: l.version, why: n && n.status !== "pending" ? "owner" as const : "gone" as const }];
  });
  const settled = [...before, ...(await notesSettledUnseen(app, b.spaceId)).map((n) => ({ ...n, version: "" }))];
  for (const s of settled) await skip(app, b, s, s.why);
  return settled.length;
}

export async function reviewNotes(ctx: RunContext) {
  const app = ctx.app;
  const { userId, spaceId } = await maintenance(ctx, "note-review");
  const { retry } = ctx.run.input as { retry?: string[] };
  const batch = { kind: "note-review", spaceId, runId: ctx.run.id };
  const found = await noteReviewCandidates(app, spaceId, retry ? RETRY_BATCH : app.config.notes.review.batch, async id => await sourceVisible(app, userId, id) === true, retry);
  // The same words about the same text were judged before (the note was removed and added again): that verdict stands.
  const same = found.filter((n) => n.last), notes = found.filter((n) => !n.last);
  for (const n of same) {
    await run(app.db, "update source_notes set status = ?, reviewed_at = ?, reviewed_by = 'agent', review_note = '内容和上次复核时一样，沿用上次的结论' where id = ?", n.last === "unsure" ? "pending" : "reviewed", now(), n.id);
    await skip(app, batch, { id: String(n.id), version: n.version }, "same", n.last);
  }
  const skipped = same.length + await settleNotes(app, batch);
  if (!notes.length) return { quiet: true, skipped, summary: "没有待复核的材料标注" };
  await offer(app, batch, notes.map((n) => ({ id: String(n.id), version: n.version })));
  const task = [`空间 ${spaceId} 待复核的 ${notes.length} 条材料标注：`, ...notes.map((n) =>
    `## 标注 ${n.id} · ${NOTE_LABELS[n.kind]}\n材料：${n.title}（${n.sourceId}）\n行号：${n.lineStart === null ? "整份" : `L${n.lineStart}-L${n.lineEnd ?? n.lineStart}`}\n原文：${n.passage}\n标注：${n.note}\nref：${n.ref ?? "（无）"}`)].join("\n\n");
  const r = await runRole(app, { role: "note-reviewer", userId, spaceId, spaces: [spaceId], readScope: [spaceId], ownAI: true, task, runId: ctx.run.id,
    signal: ctx.signal, onEvent: (e) => ctx.event(e.type, e), reuseSession: true });
  await run(app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
  // An omitted verdict stays eligible for a later batch; the third time the note is left to the owner, as one the reviewer was unsure of.
  for (const id of await finish(app, ctx.run.id))
    await run(app.db, "update source_notes set reviewed_at = ?, reviewed_by = 'agent', review_note = '看了三次都没有给出结论，留给本人' where id = ? and reviewed_at is null", now(), Number(id));
  return { reviewed: (await seqFilter(notes, (n) => one(app.db, "select 1 from source_notes where id = ? and reviewed_at is not null", n.id))).length, skipped, summary: r.text.trim() };
}

// ------------------------------------------------------------- memory review

/** Queue review runs for spaces with unreviewed agent memories (or ungraded shadow proposals). */
export async function scheduleMemoryReview(app: App) {
  if (!moduleEnabled("memory")) return [];
  const cfg = app.config.memory.review;
  if (!cfg.enabled) return [];
  if ((await listRuns(app, { kind: "memory-review", status: "queued" })).length || (await listRuns(app, { kind: "memory-review", status: "running" })).length) return [];
  const spaces = new Map<string, { n: number; oldest: string | null }>();
  const add = (space: string, n: number, oldest: string | null) => {
    const had = spaces.get(space);
    spaces.set(space, { n: (had?.n ?? 0) + n, oldest: [had?.oldest, oldest].filter((x): x is string => !!x).sort()[0] ?? null });
  };
  const waiting = [...await awaitingReview(app), ...await proposalsAwaitingReview(app)];
  for (const w of forNextBatch(waiting)) add(w.space_id, 1, w.created_at);
  // Memories whose cited passage changed (docs/v2/context/cite-anchors.md §4), within the day's allowance. Chosen
  // here and named in the run's input, so runs queued together cannot overrun the allowance. One left out of the last
  // batch comes first and was counted already.
  const changed = await seqMap(cfg.citedPerDay ? await citedForReview(app, 500) : [], async (c) => ({ ...c, misses: await missed(app, c.id) }));
  const again = changed.filter((c) => c.misses > 0 && c.misses < RETRY_AFTER);
  const fresh = changed.filter((c) => !c.misses).slice(0, Math.max(0, cfg.citedPerDay - await citedToday(app)));
  const cited = new Map<string, string[]>();
  for (const c of [...again, ...fresh]) {
    cited.set(c.spaceId, [...(cited.get(c.spaceId) ?? []), c.id]);
    // A new one not reviewed yet is counted above already.
    if (!await one(app.db, "select 1 from memories where id = ? and created_by = 'agent' and reviewed_at is null", c.id)) add(c.spaceId, 1, c.at);
  }
  const due = await seqFlatMap(await seqFilter([...spaces].sort((a, b) => b[1].n - a[1].n), ([spaceId, s]) => reviewDue(app, "memory-review", spaceId, s.n, s.oldest, cfg)), async ([spaceId, s]) => {
      const userId = await scheduledUser(app, "memory-review", spaceId);
      if (!userId) return [];
      const ids = cited.get(spaceId)?.slice(0, cfg.batch) ?? [];
      return [await createRun(app, { kind: "memory-review", spaceId, userId, title: ids.length ? `复核记忆（${s.n}，其中 ${ids.length} 条引用的材料变了）` : `复核新记忆（${s.n}）`, input: ids.length ? { cited: ids } : {} })];
    });
  const stuck = [...changed.map((c) => ({ ...c, space_id: c.spaceId })), ...waiting].filter((w) => w.misses >= RETRY_AFTER);
  return [...due, ...await retries(app, "memory-review", "单独再看没轮到的记忆", stuck.filter((s, i) => stuck.findIndex((x) => x.id === s.id) === i))];
}

const missed = async (app: App, id: string) => (await one<{ misses: number }>(app.db, "select misses from batch_results where task = 'memory-review' and target = ?", id))?.misses ?? 0;

/** How many memories were sent back to review in the last 24 hours because what they cite changed. */
async function citedToday(app: App) {
  const since = new Date(Date.now() - 86_400_000).toISOString();
  return new Set((await all<{ input: string }>(app.db, "select input from runs where kind = 'memory-review' and created_at >= ?", since))
    .flatMap((r) => json<{ cited?: string[] }>(r.input, {}).cited ?? [])).size;
}

export async function reviewMemories(ctx: RunContext, helpedCounts: (app: App, ids: string[]) => Map<string, number> | Promise<Map<string, number>>) {
  if (!moduleEnabled("memory")) return { quiet: true, summary: "模块 memory 已关闭" };
  const app = ctx.app;
  const cfg = app.config.memory.review;
  const { userId, spaceId } = await maintenance(ctx, "memory-review");
  // Memories part of whose evidence was deleted, written again from the rest alone (context/erasure/rewrite.ts).
  const { erased } = ctx.run.input as { erased?: string[] };
  if (erased) {
    const task = await (await import("../../erasure/memories.ts")).erasedTask(app, spaceId, erased, ctx.run.id);
    if (!task) return { quiet: true, summary: "没有等着重写的记忆" };
    const r = await runRole(app, { role: "memory-reviewer", userId, readScope: [spaceId], requiredTools: ["review_memories"], spaceId, spaces: [spaceId], task, runId: ctx.run.id,
      signal: ctx.signal, onEvent: (e) => ctx.event(e.type, e), profileId: cfg.profile, model: cfg.model, effort: cfg.effort, reuseSession: true });
    await run(app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
    return { quiet: true, reviewed: erased.length, summary: r.text.trim() };
  }
  const related = await seqFilter(await runReadScope(app, ctx.run.id, await relatedIds(app, spaceId)), id => can(app, userId, "memories.view", id));
  const readScope = [spaceId, ...related];
  const visible = new Map<string, boolean>();
  const canSee = async (id: string) => {
    if (!visible.has(id)) {
      const source = await one<{ space_id: string }>(app.db, "select space_id from sources where id=?", id);
      visible.set(id, !!source && readScope.includes(source.space_id) && await sourceVisible(app, userId, id) === true);
    }
    return visible.get(id)!;
  };
  const refs = (values: string[]) => seqFilter(values, async ref => {
    const id = /^src:([A-Za-z0-9_-]+)/.exec(ref)?.[1];
    return !id || await canSee(id);
  });
  // Memories sent back because a passage they cite changed (scheduleMemoryReview chose them): those still so.
  // `retry`: those two batches in a row left out, a few on their own.
  const { cited: sent = [], retry } = ctx.run.input as { cited?: string[]; retry?: string[] };
  const named = new Set(retry ?? sent);
  const cited = named.size ? await seqMap((await citedForReview(app, 500, spaceId)).filter((c) => named.has(c.id)).slice(0, cfg.batch), (c) => getMemory(app, c.id)) : [];
  const citedIds = new Set(cited.map((m) => m.id));
  const waiting = retry ? await seqMap((await awaitingReview(app)).filter((m) => m.space_id === spaceId && named.has(m.id)), (m) => getMemory(app, m.id)) : await unreviewedMemories(app, spaceId, cfg.batch);
  const found = [...cited, ...waiting.filter((m) => !citedIds.has(m.id)).slice(0, Math.max(0, cfg.batch - cited.length))];
  const undecided = await proposalsAwaitingReview(app);
  const proposals = (retry ? undecided.filter((p) => p.space_id === spaceId && named.has(p.id)) : forNextBatch(undecided, spaceId)).slice(0, Math.max(0, cfg.batch - found.length));
  const batch = { kind: "memory-review", spaceId, runId: ctx.run.id };
  // Blind and mixed: the reviewer must not know which backend/model wrote what.
  // What nightly replay found about them (agents/replay.ts): taken away and the answer got better (sent
  // back for review, review_note says so) or worse (helped). The reviewer sees it before retracting.
  const helped = await helpedCounts(app, found.map((m) => m.id));
  const replayNote = async (id: string) => {
    const note = (await one<{ review_note: string | null }>(app.db, "select review_note from memories where id = ?", id))?.review_note;
    return [note?.startsWith("复盘 ") ? `夜间复盘：${note}` : note?.startsWith("回扫 ") ? note : "", helped.get(id) ? `夜间复盘里帮上过忙 ${helped.get(id)} 次（去掉后答得更差）` : ""].filter(Boolean).join("；");
  };
  const mems = await seqMap(found, async (m) => {
    const e = { id: m.id, kind: m.kind, subject: m.subject, content: m.content, refs: await refs(m.sourceRefs), replaces: m.supersedes, replay: await replayNote(m.id), changes: citedIds.has(m.id) ? await citeChanges(app, `mem:${m.id}`, canSee) : [] };
    const { id: _, ...seen } = e;
    return { ...e, version: sha256(JSON.stringify(seen)) };
  });
  // Judged before with nothing about it changed since: that verdict stands.
  const last = new Map(await seqFlatMap(mems, async (m) => { const r = await seenBefore(app, batch.kind, spaceId, m.version); return r ? [[m.id, r] as const] : []; }));
  for (const m of mems) if (last.has(m.id)) {
    await markReviewed(app, m.id, last.get(m.id) === "unsure" ? "unclear" : "keep", "内容和上次复核时一样，沿用上次的结论", {});
    await skip(app, batch, m, "same", last.get(m.id));
  }
  const skipped = last.size + await settleMemories(app, batch);
  const entries = [
    ...mems.filter((m) => !last.has(m.id)),
    ...await seqMap(proposals, async (p) => {
      const a = json<Record<string, any>>(p.args, {});
      return { id: p.id, kind: a.kind ?? "(更正)", subject: a.subject ?? "", content: String(a.content ?? ""), refs: await refs(Array.isArray(a.source_refs) ? a.source_refs : []), replaces: a.memory_id ?? null, replay: "", changes: [] as CiteChange[], version: p.id };
    }),
  ].sort(() => Math.random() - 0.5);
  if (!entries.length) return { quiet: true, skipped, summary: "没有待复核的记忆" };
  await offer(app, batch, entries);
  // Related spaces: the reviewer may read them and sees what they already hold on the same thing.
  const alikeIn = async (e: { content: string; subject: string }) => {
    const alike = await similarMemories(app, related, e.content, e.subject, 2, userId);
    return alike.length ? `\n  相关空间里相近的：${alike.map((x) => `${x.id}（${x.space_id}）「${truncate(x.content, 80)}」`).join("；")}` : "";
  };
  const task = [
    `空间 ${spaceId} 里待复核的 ${entries.length} 条：`,
    ...await seqMap(entries, async (e) =>
        `- ${e.id} [${e.kind}]${e.subject ? ` ${e.subject}：` : " "}${e.content}\n  来源：${e.refs.join(", ") || "（无）"}${e.replaces ? `；更正自 ${e.replaces}` : ""}${e.content.length > app.config.memory.longChars ? `；${e.content.length} 字，较长：看是否是几条独立结论（split）` : ""}${e.replay ? `\n  ${e.replay}` : ""}${await alikeIn(e)}${e.changes.length ? `\n  复核过，现在送回来是因为引用的材料变了（照现在的材料判断：仍成立 keep，说法要改 rewrite，不再成立 retract）：\n${citeChangesText(e.changes, "  ")}` : ""}`),
    ...(related.length ? [`\n相关空间：${related.join("、")}。可以用 recall / search 查它们，但只能处理本空间的这几条。`] : []),
  ].join("\n");
  const r = await runRole(app, {
    role: "memory-reviewer",
    userId,
    readScope,
    requiredTools: ["review_memories"],
    spaceId,
    spaces: [spaceId],
    task,
    runId: ctx.run.id,
    signal: ctx.signal,
    onEvent: (e) => ctx.event(e.type, e),
    profileId: cfg.profile,
    model: cfg.model,
    effort: cfg.effort,
    reuseSession: true,
  });
  await run(app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
  await maintenance(ctx, "memory-review");
  // Edits made while the reviewer was reading take precedence, even on the last retry.
  const settled = await all<{ id: string; version: string; why: "gone" | "owner" }>(app.db,
    `select b.target id, b.version, case when m.status = 'active' and m.created_by = 'user' then 'owner' else 'gone' end why
      from batch_results b join memories m on m.id = b.target
      where b.run_id = ? and b.task = 'memory-review' and b.result = 'reading'
        and (m.status <> 'active' or m.space_id <> b.space_id or m.created_by = 'user')`, ctx.run.id);
  for (const s of settled) await skip(app, batch, s, s.why);
  // What the reviewer left without a verdict waits for the next batch; the third time it is left as it is.
  for (const id of await finish(app, ctx.run.id)) {
    if (id.startsWith("sw")) await run(app.db, "update shadow_writes set verdict = 'unclear' where id = ? and verdict is null", id);
    else await markReviewed(app, id, "unclear", "看了三次都没有给出结论", { agentProfile: r.profileId });
  }
  // Count both sides from the same run, including results submitted before a restart.
  const totals = (await one<{ n: number; ignored: number; missed: number }>(app.db,
    `select count(*) n, count(case when skipped <> '' then 1 end) ignored,
      count(case when result in ('missed','gave-up') then 1 end) missed from batch_results where run_id = ?`, ctx.run.id))!;
  return { reviewed: totals.n - totals.ignored - totals.missed, missed: totals.missed, skipped: totals.ignored,
    ...(cited.length ? { cited: cited.length } : {}), summary: r.text.trim() };
}

/** 等复核时已经被取代、撤回，或者由本人写过、改过的记忆，记下没交给 Agent 看的原因。 */
async function settleMemories(app: App, b: Batch) {
  const waiting = new Set((await citedForReview(app, 500, b.spaceId)).map((c) => c.id));
  const before = await seqFlatMap((await unanswered(app, b)).filter((l) => !l.target.startsWith("sw")), async (l): Promise<{ id: string; version: string; why: SkipReason }[]> => {
    const m = await one<{ status: string; reviewed_by: string | null; reviewed_at: string | null }>(app.db, "select status, reviewed_by, reviewed_at from memories where id = ?", l.target);
    if (!m || m.status !== "active") return [{ id: l.target, version: l.version, why: "gone" as const }];
    if (m.reviewed_by === "user") return [{ id: l.target, version: l.version, why: "owner" as const }];
    // Sent back for a passage that now reads as it did.
    return m.reviewed_at && !waiting.has(l.target) ? [{ id: l.target, version: l.version, why: "same" as const }] : [];
  });
  const unseen = (await all<{ id: string; why: "gone" | "owner" }>(app.db, `select m.id, case when m.reviewed_by = 'user' then 'owner' else 'gone' end why from memories m
    where m.space_id = ? and m.created_at >= ? and m.run_id is not null and (m.reviewed_by = 'user' or (m.created_by = 'agent' and m.reviewed_at is null and m.status != 'active'))
      and not exists (select 1 from batch_results b where b.task = 'memory-review' and b.target = m.id) order by m.id`,
    b.spaceId, new Date(Date.now() - 7 * 86_400_000).toISOString())).map((m) => ({ ...m, version: "" }));
  // What a person wrote stays as written when a passage it cites changes: counted once per change.
  const own = (await seqFilter(await citedForReview(app, 500, b.spaceId, "user"), async (c) => !await one(app.db, "select 1 from batch_results where task = ? and target = ? and version = ?", b.kind, c.id, c.at)))
    .map((c) => ({ id: c.id, version: c.at, why: "owner" as const }));
  const settled = [...before, ...unseen.filter((m) => !own.some((o) => o.id === m.id)), ...own];
  for (const s of settled) await skip(app, b, s, s.why);
  return settled.length;
}

// ------------------------------------------------------------ memory folders

const ORGANIZE_BATCH = 60;
const CROWDED_FOLDER = 30;
const RESHAPE_DAYS = 7;

async function lastOrganized(app: App, spaceId: string) {
  return (await one<{ at: string }>(app.db, "select max(coalesce(started_at, created_at)) at from runs where kind = 'memory-organize' and space_id = ? and status = 'done'", spaceId))?.at ?? null;
}

/**
 * Queue folder upkeep for spaces that have memories filed nowhere since the last pass, or whose
 * folders have not been looked over for a week (then the organizer may split, merge or rename).
 */
export async function scheduleMemoryOrganize(app: App) {
  if (!moduleEnabled("memory")) return [];
  if ((await listRuns(app, { kind: "memory-organize", status: "queued" })).length || (await listRuns(app, { kind: "memory-organize", status: "running" })).length) return [];
  const weekAgo = new Date(Date.now() - RESHAPE_DAYS * 86_400_000).toISOString();
  const out = [];
  for (const s of await all<{ space_id: string; n: number }>(app.db, "select space_id, count(*) n from memories where status = 'active' group by space_id")) {
    const userId = await scheduledUser(app, "memory-organize", s.space_id);
    if (!userId) continue;
    const last = await lastOrganized(app, s.space_id);
    const fresh = (await one<{ n: number }>(app.db, "select count(*) n from memories where status = 'active' and folder = '' and space_id = ? and created_at > ?", s.space_id, last ?? ""))!.n;
    const reshape = s.n >= 10 && (!last || last < weekAgo);
    if (fresh || reshape) out.push(await createRun(app, { kind: "memory-organize", spaceId: s.space_id, userId, input: { auto: true }, title: fresh ? `整理记忆目录（${fresh} 条未归档）` : "调整记忆目录" }));
  }
  return out;
}

export async function organizeMemories(ctx: RunContext) {
  if (!moduleEnabled("memory")) return { quiet: true, summary: "模块 memory 已关闭" };
  const app = ctx.app;
  const { userId, spaceId, auto } = await maintenance(ctx, "memory-organize");
  const input = ctx.run.input as { after?: string; afterId?: string; round?: number };
  const includePrivate = await seesPrivateIn(app, userId, spaceId);
  const unfiled = await all<{ id: string; kind: string; subject: string; content: string; tags: string; agent: string | null; created_at: string }>(
    app.db,
    `select id, kind, subject, content, tags, agent, created_at from memories
      where status = 'active' and folder = '' and space_id = ? and (visibility <> 'private' or ? = 1)
        and (created_at > ? or (created_at = ? and id > ?)) order by created_at, id limit ?`,
    spaceId, Number(includePrivate),
    input.after ?? "", input.after ?? "", input.afterId ?? null, ORGANIZE_BATCH,
  );
  const { folderOverview, formatFolderTree } = await import("../folders.ts");
  const tree = await folderOverview(app, spaceId, userId);
  const crowded = tree.folders.filter((f) => f.count > CROWDED_FOLDER);
  const last = await lastOrganized(app, spaceId);
  const reshape = !last || last < new Date(Date.now() - RESHAPE_DAYS * 86_400_000).toISOString();
  if (!unfiled.length && !reshape) return { quiet: true, summary: "没有未归档的记忆" };
  const task = [
    formatFolderTree(spaceId, tree),
    unfiled.length
      ? `这一批未归档的记忆（${unfiled.length} 条）：\n${unfiled.map((m) => `- ${m.id} [${m.kind}${m.agent ? `，${m.agent} 专用` : ""}${json<string[]>(m.tags, []).length ? `，#${json<string[]>(m.tags, []).join(" #")}` : ""}] ${m.subject ? m.subject + "：" : ""}${truncate(m.content, 160)}`).join("\n")}`
      : "",
    crowded.length ? `直接放了很多条的目录（看是否该拆）：${crowded.map((f) => `${f.path}（${f.count}）`).join("、")}。用 recall(folder=…) 读其中的记忆。` : "",
    reshape ? "这次也看一遍整体结构：只有一两条且长期不会再增加的目录并到上一层或相近目录；名字含糊、彼此重叠的改名或合并；缺说明的补上。" : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const r = await agent(ctx, "memory-organizer", spaceId, task, [spaceId], [spaceId]);
  // A long backlog (the first pass over old memories) continues in the next run.
  const more = unfiled.length === ORGANIZE_BATCH && (input.round ?? 1) < 20;
  if (more) {
    await maintenance(ctx, "memory-organize");
    const last = unfiled[unfiled.length - 1];
    await createRun(app, { kind: "memory-organize", spaceId, userId, title: "整理记忆目录（续）", input: { auto, after: last.created_at, afterId: last.id, round: (input.round ?? 1) + 1 } });
  }
  const left = (await seqFilter(unfiled, (m) => one(app.db, "select 1 from memories where id = ? and folder = ''", m.id))).length;
  return { ...await quietOf(ctx, r.text), filed: unfiled.length - left, left };
}
