import { seqFilter, seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { getRun, runUser, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { runReadScope } from "../../../kernel/identity/run-subjects.ts";
import { relatedIds } from "../../../core/spaces.ts";
import { finish, offer, record, RETRY_AFTER } from "../../shared/batch-results.ts";
import { releaseLines } from "../intake/chat-copies.ts";
import { INGEST_RESULTS, keptSources, linesOf, openedSources, parseLines } from "../intake/ingest-result.ts";
import { recordReading } from "../intake/reading.ts";
import { getSource, markIngestedTo, noteIngestRead, sourceLineCount, type Source } from "../store.ts";
import { prepareIngestFollow, type Reading } from "./ingest-follow.ts";
import { narrowRun, partOf, putBack } from "./ingest-queue.ts";
import { batchDeadline, readAt, type IngestInput } from "./ingest-schedule.ts";

/**
 * 新材料精读逐份记结果，Agent 不用另外交：运行正常结束后，宿主看这一份有没有打开过、写下的东西有没有引用它，
 * 得出“记下了 / 没什么可记 / 没轮到”。没读到的行退回已读位置，下一批先读。运行失败、取消、额度用完都不算没轮到，照原来的重试走。
 */

const appended = async (app: App, id: string) => typeof (await getSource(app, id)).meta.appendedFrom === "number";
/** 同一行开始的聊天、同一版的文档，没轮到的次数接着算。 */
const sameStart = (old: string, version: string) => {
  const a = parseLines(old), b = parseLines(version)!;
  return !!a && a.from === b.from && a.version === b.version;
};

const versionOf = async (app: App, r: Reading) => linesOf(r, await appended(app, r.sourceId) ? "" : r.version);

/** 这几份交给 Agent 读了。 */
export async function offerReading(app: App, runId: string, spaceId: string, reading: Reading[]) {
  await offer(app, { kind: INGEST_RESULTS, spaceId, runId },
    await seqMap(reading, async r => ({ id: r.sourceId, version: await versionOf(app, r) })), sameStart);
}

/** 连着两批没轮到的，单独少量再试。 */
export const stuckSources = (app: App, ids: string[]) =>
  seqFilter(ids, id => one(app.db, "select 1 from batch_results where task=? and target=? and misses>=?", INGEST_RESULTS, id, RETRY_AFTER));

/** 读过的一份：记结果和读到的行，节奏按它自己有没有留下东西算。返回要跟着改排期的材料。 */
async function closeReading(app: App, runId: string, userId: string, { readingTiers }: IngestInput, r: Reading, kept: boolean): Promise<Source[]> {
  await record(app, runId, r.sourceId, kept ? "wrote" : "nothing", await versionOf(app, r));
  await noteIngestRead(app, userId, [r]);
  const choice = readingTiers?.[r.sourceId];
  if (!choice || choice.mode === "fixed") return [];
  const source = await getSource(app, r.sourceId);
  return source.kind === "chat" && await recordReading(app, source, userId, r.from, choice, kept) ? [source] : [];
}

/** 没读到的几份从给定的行接着读：已读位置退回去，放回这个人在这个空间等着的那一批，排在前面。聊天按刚来的新消息重新等安静，好和别的一起读。 */
async function handBack(app: App, job: { id: string; spaceId: string; userId: string }, batch: IngestInput, left: Map<string, number>) {
  if (!left.size) return;
  for (const [id, from] of left) {
    if (await appended(app, id)) await markIngestedTo(app, id, from - 1);
    await releaseLines(app, id, job.id, from - 1);
    await run(app.db, "update source_reads set run_id = null where source_id = ? and run_id = ?", id, job.id);
  }
  const starts = Object.fromEntries(left);
  const rest = partOf({ ...batch, sourceStarts: starts }, Object.keys(starts));
  delete rest.copySkips;
  delete rest.groupUsers;
  const at = Date.now(), window = rest.appendWindow, chats = Object.keys(window?.ends ?? {});
  if (window && chats.length) {
    delete window.merged;
    for (const id of chats) window.deadlines[id] = await readAt(app, window, id, starts[id], { since: at, last: at, end: window.ends[id] }, rest.readingTiers?.[id]);
  } else delete rest.appendWindow;
  await putBack(app, job, rest, new Date(rest.appendWindow ? await batchDeadline(app, rest, job.userId, at) : at).toISOString());
}

/** 没读到的几份从哪一行接着读：没打开的从头，聊天只读到一半的从没读到的那行。文档打开过就算读过。 */
export async function unreadFrom(app: App, runId: string, reading: Reading[], copyLines?: Record<string, number[]>): Promise<Map<string, number>> {
  const opened = await openedSources(app, runId, reading), left = new Map<string, number>();
  for (const { sourceId, from, to } of reading) {
    const last = opened.get(sourceId);
    if (last === undefined) left.set(sourceId, from);
    else if (await appended(app, sourceId) && (copyLines?.[sourceId]?.at(-1) ?? to) > last) left.set(sourceId, last + 1);
  }
  return left;
}

/** 运行正常结束：读过的各记各的结果，没读到的放回队列，连着三批都没打开的先放下。`left` 是 unreadFrom 算的。 */
export async function settleReading(ctx: RunContext, userId: string, batch: IngestInput, reading: Reading[], left: Map<string, number>): Promise<Source[]> {
  const { app, run: job } = ctx, runId = job.id, spaceId = job.spaceId!;
  const read = reading.flatMap(r => {
    const next = left.get(r.sourceId);
    return next === r.from ? [] : [next === undefined ? r : { ...r, to: next - 1 }];
  });
  const kept = await keptSources(app, runId, read.map(r => r.sourceId));
  const { retime, dropped } = await tx(app.db, async () => {
    const retime = await seqFlatMap(read, r => closeReading(app, runId, userId, batch, r, kept.has(r.sourceId)));
    const dropped = await finish(app, runId);
    for (const id of dropped) left.delete(id);
    await handBack(app, { id: runId, spaceId, userId }, batch, left);
    return { retime, dropped };
  });
  if (left.size) ctx.event("status", { text: `${left.size} 份这次没读到，下一批先读：${[...left].map(([id, from]) => `${id} 从第 ${from} 行`).join("、")}` });
  if (dropped.length) ctx.event("status", { text: `${dropped.length} 份连着三批没打开，先放下，有新内容再读：${dropped.join("、")}` });
  return retime;
}

/**
 * 同一次运行被服务重启打断后重新开始：已经写下东西的几份算读完，不再读第二遍，聊天里没读到的行和停机时新来的行另排一批。
 * 打开了、还没写下什么的说不准读完没有，照常再读。`all` 是整批都算读完了。
 */
export async function settleInterrupted(ctx: RunContext): Promise<{ retime: Source[]; all: boolean }> {
  const { app, run: job } = ctx, input = (await getRun(app, job.id)).input as IngestInput;
  const before = await seqFlatMap(await all<{ target: string; version: string }>(app.db,
    `select b.target, b.version from batch_results b join sources s on s.id=b.target
     where b.task=? and b.run_id=? and b.result='reading' and s.deleted_at is null order by b.target`, INGEST_RESULTS, job.id), async ({ target, version }): Promise<Reading[]> => {
    const s = await getSource(app, target), lines = parseLines(version)!;
    // 文档改过了、要从更早的行重读的，照常读。
    return !input.sourceIds.includes(target) || (lines.version && lines.version !== s.updatedAt) || (input.sourceStarts?.[target] ?? lines.from) < lines.from ? []
      : [{ sourceId: target, from: lines.from, to: lines.to, version: s.updatedAt }];
  });
  const opened = await openedSources(app, job.id, before), kept = await keptSources(app, job.id, [...opened.keys()], false);
  const done = await seqMap(before.filter(r => kept.has(r.sourceId)), async r => await appended(app, r.sourceId) ? { ...r, to: Math.min(r.to, opened.get(r.sourceId)!) } : r);
  if (!done.length) return { retime: [], all: false };
  const spaceId = job.spaceId!, userId = await runUser(app, job.id);
  // 它们关系到的事项也在这里收尾，和轻判跳过的批次走同一条路。
  await prepareIngestFollow(ctx, userId, await runReadScope(app, job.id, [spaceId, ...await relatedIds(app, spaceId)]), done, input.copyLines, true);
  const left = input.sourceIds.filter(id => !kept.has(id));
  const retime = await tx(app.db, async () => {
    const retime = await seqFlatMap(done, r => closeReading(app, job.id, userId, input, r, true));
    const later = await seqFilter(done, async r => await appended(app, r.sourceId) && await sourceLineCount(app, r.sourceId) > r.to);
    await narrowRun(app, job.id, partOf(input, left));
    await handBack(app, { id: job.id, spaceId, userId }, input, new Map(later.map(r => [r.sourceId, r.to + 1])));
    return retime;
  });
  ctx.event("status", { text: `${done.length} 份在重启前已经写下东西，不再读第二遍：${done.map(r => r.sourceId).join("、")}` });
  return { retime, all: !left.length };
}
