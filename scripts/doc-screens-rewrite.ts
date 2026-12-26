/**
 * Demo data for Pair 改稿 (docs/v2/loops/pairing.md), made up: one answer whose opening was too long and full of code
 * names, the version written after it, and three weeks of answers looked over for the data page. scripts/doc-screens.ts
 * calls it before its shots.
 */
import type { App } from "../src/core/app.ts";
import { run } from "../src/core/db.ts";
import { addCheck, noteRevised, PAIR_REWRITE, preferCheck, settleCheck } from "../src/kernel/agent/answer/check/store.ts";
import { createRun } from "../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../src/kernel/agent/session/threads.ts";
import { pairingLine } from "../src/loops/chat/pair/pair-labels.ts";
import { keepVersion, type RewriteShown } from "../src/loops/chat/pair/pair-rewrite.ts";

/** The conversation's id. */
export async function seedPairRewrite(app: App) {
  const now = Date.now(), at = (ms: number) => new Date(ms).toISOString();
  const looked = async (when: string, runId: string, problems: Parameters<typeof addCheck>[1]["problems"], text = "演示") =>
    ({ id: await addCheck(app, { run_id: runId, at: when, output: "answer", target: PAIR_REWRITE, template: "answer", audience: undefined, mode: "revise", text, problems, answers: [], outcome: problems.length ? "original" : "passed" }), at: when });
  const took = (id: string, ms: number) => run(app.db, "update output_checks set ms = ? where id = ?", ms, id);
  for (let i = 0; i < 64; i++) {
    const failed = i % 3 === 0, c = await looked(at(now - (i + 1) * 7.5 * 3600_000), `r_demo_rewrite_${i}`, failed ? [{ rule: "question", text: "演示" }] : []);
    if (failed && i % 12) {
      await settleCheck(app, c, "revised");
      if (i % 5) await preferCheck(app, c.id, i % 4 ? "revised" : "original");
    }
    await took(c.id, failed ? 16_000 + (i * 1_700) % 21_000 : 900 + (i * 370) % 2_600);
  }

  const th = await createThread(app, { channel: "web", spaceId: "shop", title: "退款单一直停在处理中", userId: "owner" });
  const turn = await createRun(app, { userId: "owner", kind: "ask", lane: th.id, spaceId: "shop", title: "退款单一直停在处理中", input: { conversationId: th.id } });
  const again = await createRun(app, { userId: "owner", kind: "pair-followup", lane: th.id, spaceId: "shop", parentId: turn.id, title: "改稿", input: { conversationId: th.id } });
  for (const [id, from, to] of [[turn.id, 300, 262], [again.id, 261, 240]] as const)
    await run(app.db, "update runs set status = 'done', created_at = ?, started_at = ?, finished_at = ? where id = ?", at(now - from * 1000), at(now - from * 1000), at(now - to * 1000), id);
  const q = await addMessage(app, th.id, "user", "有几笔退款单一直停在“处理中”，客户在催，是哪里的问题？", turn.id);
  const before = [
    "`RefundCallbackConsumer` 在处理 `refund_channel_result` 时，由于 `idempotentKey` 命中了上一次失败留下的记录，`handleResult()` 直接返回，`refund_order.status` 因此没有从 `PROCESSING` 往后走。",
    "", "- 今天有 6 笔，都是昨晚渠道超时以后重试成功的。", "- 钱已经退到客户账上，只是单子的状态没有更新。", "- 要先手工改这 6 笔的状态，再让失败的记录可以重试。",
  ].join("\n");
  const after = [
    "**钱都退到客户账上了，只是单子的状态没更新，可以先这样回客户。**",
    "", "- 今天有 6 笔，都是昨晚渠道超时以后重试成功的。", "- 渠道第一次失败留下了一条记录，重试成功的通知被当成重复的跳过了，单子就停在“处理中”。", "- 要先手工改这 6 笔的状态，再让失败的记录可以重试。",
  ].join("\n");
  const c = await looked(new Date().toISOString(), turn.id, [{ rule: "question", text: "不读代码的人读得懂全文吗：没做到" }], before);
  const rewrite: RewriteShown = { checkId: c.id, show: "both", result: "revised", why: "“不读代码的人读得懂全文吗”没做到" };
  const of = await addMessage(app, th.id, "assistant", before, turn.id, { replyTo: [q], pairing: { rewrite, line: pairingLine({ rewrite }, true) } });
  await addMessage(app, th.id, "assistant", after, again.id, { replyTo: [q], pairFollowup: true, pairRewrite: { checkId: c.id, of }, runId: again.id });
  await noteRevised(app, c.id, after, []);
  await settleCheck(app, c, "revised");
  await keepVersion(app, th.id, { checkId: c.id, at: c.at }, "revised");
  await took(c.id, 21_000);
  return th.id;
}
