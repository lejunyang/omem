import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { now } from "../../core/util.ts";

/**
 * 一批条目交给 Agent 看，逐条记账（表 batch_results，一条目一行，只留最近一次）。标注复核、记忆复核、存量整理和新材料精读共用。
 *
 * 交出去时记 reading；Agent 用工具交结果时改成那个结果（新材料精读不用交，运行结束后由宿主算，context/sources/jobs/ingest-results.ts）；
 * 运行正常结束还停在 reading 的记“这次没轮到”，留在队列里、
 * 下一批排在前面。连着两批没轮到的不再进正常批次，由排程单独少量重试；第三次还没有，记“没看成”，不再拿出来。
 * 运行失败不算没轮到：额度用完、后端出错不是这一条的问题，下次照常再看。
 */
export type BatchResult =
  /** 复核：没问题、改了、撤了、拿不准。 */
  | "fine" | "changed" | "withdrawn" | "unsure"
  /** 整理：记下了东西、看过没什么可记。 */
  | "wrote" | "nothing"
  /** 正在看、这次没轮到、连着三次没轮到。 */
  | "reading" | "missed" | "gave-up";
/** 没交给 Agent 看的原因。 */
export type SkipReason =
  /** 复核：内容和上次看过时一样、已经被取代或删掉、本人写的或改过的。 */
  | "same" | "gone" | "owner"
  /** 新材料精读：粗看过没有要留的、另一份副本读、归到别的空间、还在判断归属、并进等着的下一批。 */
  | "judged" | "copy" | "moved" | "judging" | "merged";

/** 连着这么多批没轮到，就不进正常批次了。 */
export const RETRY_AFTER = 2;
/** 单独重试时一次最多几条。 */
export const RETRY_BATCH = 5;

/** 哪一种批次（记在 task 列）、哪个空间、哪次运行。 */
export type Batch = { kind: string; spaceId: string; runId: string };
type Entry = { id: string; version: string };

async function put(app: App, b: Batch, e: Entry, result: BatchResult | "", skipped: SkipReason | "", misses: number) {
  await run(app.db, "delete from batch_results where task = ? and target = ?", b.kind, e.id);
  await run(app.db, "insert into batch_results(task, target, space_id, version, result, skipped, misses, run_id, at) values(?,?,?,?,?,?,?,?,?)", b.kind, e.id, b.spaceId, e.version, result, skipped, misses, b.runId, now());
}

/** 这一批交出去了。内容没变的接着算没轮到的次数，变了从头算；`same` 是怎样算没变。 */
export async function offer(app: App, b: Batch, entries: Entry[], same = (old: string, version: string) => old === version) {
  await withinTx(app.db, async () => {
    for (const e of entries) {
      const old = await one<{ version: string; misses: number }>(app.db, "select version, misses from batch_results where task = ? and target = ?", b.kind, e.id);
      await put(app, b, e, "reading", "", old && same(old.version, e.version) ? old.misses : 0);
    }
  });
}

/** Agent 交了一条的结果。`version`：改过以后的内容，同样的内容再出现时不用再看。不在这次批次里的不记。 */
export async function record(app: App, runId: string | null | undefined, target: string, result: BatchResult, version?: string) {
  await run(app.db, "update batch_results set result = ?, version = coalesce(?, version), misses = 0, at = ? where run_id = ? and target = ? and skipped = ''",
    result, version ?? null, now(), runId ?? null, target);
}

/** 没交给 Agent 看的一条和原因；内容一样的带上次的结论。 */
export const skip = (app: App, b: Batch, e: Entry, why: SkipReason, result: BatchResult | "" = "") => withinTx(app.db, () => put(app, b, e, result, why, 0));

/** 这个空间里同样的内容上次看过的结论；没看过为 undefined。 */
export const seenBefore = async (app: App, kind: string, spaceId: string, version: string) =>
  (await one<{ result: "fine" | "changed" | "unsure" }>(app.db,
    "select result from batch_results where task = ? and version = ? and space_id = ? and result in ('fine','changed','unsure') order by at desc, target limit 1", kind, version, spaceId))?.result;

/** 运行正常结束：没交结果的记没轮到。返回已经三次没轮到、不再拿出来的几条。 */
export async function finish(app: App, runId: string): Promise<string[]> {
  return withinTx(app.db, async () => {
    const left = await all<{ task: string; target: string; misses: number }>(app.db, "select task, target, misses from batch_results where run_id = ? and result = 'reading' order by target", runId);
    for (const l of left) {
      const over = l.misses >= RETRY_AFTER;
      await run(app.db, "update batch_results set result = ?, misses = ?, at = ? where task = ? and target = ?", over ? "gave-up" : "missed", over ? 0 : l.misses + 1, now(), l.task, l.target);
    }
    return left.filter(l => l.misses >= RETRY_AFTER).map(l => l.target);
  });
}

/** 交出去过、还没有结果的几条，不含这次运行的：它们可能已经被取代、删掉或由本人处理了。 */
export const unanswered = (app: App, b: Batch) =>
  all<{ target: string; version: string; misses: number }>(app.db,
    "select target, version, misses from batch_results where task = ? and space_id = ? and result in ('reading','missed') and (run_id is null or run_id != ?) order by at, target", b.kind, b.spaceId, b.runId);
