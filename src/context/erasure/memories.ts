import { seqFilter, seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { truncate } from "../../core/util.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { spaceJobUser } from "../../kernel/identity/space-jobs.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { createRun, type RunContext } from "../../kernel/agent/run/runs.ts";
import { ERASED } from "../../kernel/base/message-origins.ts";
import { getMemory, reindexMemory } from "../memory/store.ts";
import { CARRIERS } from "./cited.ts";
import { passageAt, repeats } from "./evidence.ts";
import { note, printsFor, TRIES, waitingFor, type Waiting } from "./rewrite.ts";

/** Memories in one review. */
const BATCH = 20;
const LONG = 1200;

/** One review for each space, told only what is left to stand on (memory/jobs/review.ts `erased`). */
export async function queueMemories(app: App, waiting: Waiting[]) {
  if (!moduleEnabled("memory")) return;
  for (const spaceId of new Set(waiting.map((w) => w.spaceId))) {
    const list = waiting.filter((w) => w.spaceId === spaceId);
    const userId = await spaceJobUser(app, spaceId);
    if (!userId || !await can(app, userId, "memories.view", spaceId) || !await can(app, userId, "memory.write", spaceId)) continue;
    for (let i = 0; i < list.length; i += BATCH) {
      const part = list.slice(i, i + BATCH);
      const r = await createRun(app, { kind: "memory-review", spaceId, userId, title: `去掉删除的依据后重写记忆（${part.length}）`, input: { erased: part.map((w) => w.ref) } });
      for (const w of part) await note(app, w, { run: r.id, tries: (w.detail.tries ?? 0) + 1 });
    }
  }
}

/** Compare with the deletion, not the run start. The person may have edited it while the run was queued. */
async function editedSinceDeletion(app: App, id: string) {
  return !!await one(app.db,
    "select 1 from memories where id = ? and reviewed_by = 'user' and reviewed_at > (select min(updated_at) from erasure_items where kind = 'memory' and ref = ? and state = 'rewrite')", id, id);
}

async function pendingRewrite(app: App, id: string, runId: string) {
  const [w] = await waitingFor(app, "memory", id);
  return w?.detail.run === runId && !w.detail.stuck && !await editedSinceDeletion(app, id) ? w : null;
}

/** What the reviewer is told of them: never what they said, which partly came from the deleted text. */
export async function erasedTask(app: App, spaceId: string, ids: string[], runId: string): Promise<string | null> {
  const pending = await seqFilter(ids, id => pendingRewrite(app, id, runId));
  const waiting = (await seqMap(pending, id => getMemory(app, id))).filter(m => m.spaceId === spaceId && m.status === "active");
  if (!waiting.length) return null;
  return [
    `空间 ${spaceId} 里有 ${waiting.length} 条记忆的一部分依据被本人删掉了。原来的说法不再给出，不要猜，也不要去找；只按每条剩下的依据，重写成一句站得住的话。`,
    "这次只用两种结论：剩下的依据写得出这个主题的一条记忆就 rewrite（content 只写这些依据说了的内容）；写不出就 retract，理由写“剩下的依据不够”。不用 keep 和 split。",
    ...await seqMap(waiting, async (m) => [
      `- ${m.id} [${m.kind}]${m.subject ? ` 主题：${m.subject}` : ""}${m.asks?.length ? `；要能回答：${m.asks.join("；")}` : ""}`,
      ...await seqMap(m.sourceRefs, async (r) => `  剩下的依据 ${r}：\n${truncate(await passageAt(app, m.spaceId, r) ?? "", LONG).split("\n").map((l) => `    ${l}`).join("\n")}`),
    ].join("\n")),
  ].join("\n");
}

/** An ordinary review may predate the deletion. Only the assigned rewrite may touch a waiting memory. */
export async function erasedVerdict(app: App, id: string, v: { verdict: string; content?: string }, rewriteRun: string | null): Promise<string | null> {
  if (!rewriteRun) {
    const pending = await one(app.db, "select 1 from erasure_items where kind = 'memory' and ref = ? and state = 'rewrite'", id);
    return pending ? `${id} 的一部分依据已删除，留给重写任务处理` : null;
  }
  const w = await pendingRewrite(app, id, rewriteRun);
  if (!w) return `${id} 已不需要本次重写，跳过`;
  if (v.verdict === "retract") return null;
  if (v.verdict !== "rewrite" || !v.content?.trim()) return `${id} 的一部分依据已删除：只能 rewrite（按剩下的依据写）或 retract`;
  const m = await getMemory(app, id);
  if (!await repeats(app, await printsFor(app, w.erasures), m.spaceId, v.content, m.sourceRefs)) return null;
  const refused = (w.detail.refused ?? 0) + 1;
  await note(app, w, { refused, ...(refused >= TRIES ? { stuck: [1] } : {}) });
  return refused < TRIES ? `${id} 的改写里有整段已经删掉的原文：只按剩下的依据重新写，写不出就 retract` : `${id} 两次改写都带着已经删掉的原文：先不改，交给本人看，不用再提交`;
}

/** Done once it is no longer in force, or the person wrote it anew: what it said then goes, with its place in the chain kept. */
export async function memoryStands(app: App, w: Waiting): Promise<"done" | number[] | null> {
  const m = await one<{ status: string; content: string }>(app.db, "select status, content from memories where id = ?", w.ref);
  if (!m) return "done";
  if (m.status !== "active") {
    if (m.content !== ERASED) await forgetText(app, w.ref);
    return "done";
  }
  if (await editedSinceDeletion(app, w.ref)) return await repeats(app, await printsFor(app, w.erasures), w.spaceId, m.content, (await getMemory(app, w.ref)).sourceRefs) ? [1] : "done";
  return (w.detail.tries ?? 0) >= TRIES ? [1] : null;
}

async function forgetText(app: App, id: string) {
  const blank = CARRIERS.memory.blank((await one(app.db, "select * from memories where id = ?", id))!);
  await run(app.db, `update memories set ${Object.keys(blank).map((c) => `${c} = ?`).join(", ")}, embedding = null where id = ?`, ...Object.values(blank), id);
  await reindexMemory(app, id);
}
