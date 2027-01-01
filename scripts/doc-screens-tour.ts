/**
 * Demo data for 代码导读 (docs/v2/loops/coding/code-tour.md): the finished tour of the refund delegation,
 * made up but checked against its real patch like a generated one, and what
 * the owner asked and noted while reading it. scripts/doc-screens.ts calls it.
 */
import type { App } from "../src/core/app.ts";
import { addMessage, createThread } from "../src/kernel/agent/session/threads.ts";
import { coverage, fileChanges, hostSkim, movedCode } from "../src/loops/coding/tour/changes.ts";
import { applyChange, changeNotes, piecesOf } from "../src/loops/coding/tour/notes.ts";
import type { Skim, Step } from "../src/loops/coding/tour/format.ts";
import { draftRanges, savedTour, saveTour } from "../src/loops/coding/tour/store.ts";
import { WORKTREE } from "../src/loops/coding/tasks/code-tasks.ts";

export async function seedTour(app: App, work: { runId: string; base: string; patch: string; prd: string }) {
  const at = (file: string, start: number, end: number) => ({ space: "shop", file, start, end });
  const rule = (line: number, quote: string, text: string) => ({ source: "record" as const, text, quote, label: "退款改造需求（PRD）", ref: `src:${work.prd}#L${line}-L${line}` });
  const steps: Step[] = [
    { id: "cents", title: "金额先换成整数的分", about: "后面的分摊都在整数上做，先看金额怎么换算、什么样的输入会被拒绝。", tags: ["金额精度两位小数"], segments: [
      { ...at("refund.js", 1, 7), what: "把元换成分。不是非负有限数字的金额直接报错。", why: [
        { source: "record", text: "避免浮点误差。", quote: "金额统一换算成分（整数）计算，避免浮点误差。", label: "退款改造技术方案" },
        { source: "none", text: "需求要求超过两位小数就报错，这里却四舍五入了。这是有意的吗？" },
      ], shape: { verdict: "ask", text: "12.345 会变成 1235 分，不会报错。" }, ask: ["为什么不直接拒绝三位小数？"] },
    ] },
    { id: "share", title: "优惠按已发货的行分摊", about: "这次改动的核心：先挑出能退的行，再把订单优惠分给它们。", tags: ["只退已发货的行", "优惠按实付比例分摊", "尾差归最后一行"], segments: [
      { ...at("refund.js", 9, 11), what: "只留已发货的行，一行都没有时返回空。", why: [rule(7, "退款只计算已发货的行；未发货的行走取消流程，不在这里退。", "没发货的行走取消流程。")], shape: { verdict: "needed", text: "没有已发货的行时，后面会除以零。" } },
      { ...at("refund.js", 12, 20), what: "按实付比例算每行分到的优惠，向下取整，剩下的几分钱都给最后一行。", why: [
        rule(9, "分摊的尾差（分）归最后一行，保证各行之和等于优惠总额。", "各行之和要正好等于优惠总额。"),
        { source: "self", text: "用“剩余额”记还没分出去的优惠，不在循环外再算一遍总和。", quote: "用 remaining 记剩下的优惠，最后一行直接取它。", label: "编码记录 · 第 1 轮" },
        { source: "guess", text: "可能没考虑优惠大于实付的情况，那时最后一行会是负数。" },
      ], shape: { verdict: "needed", text: "先向下取整再补尾差，是保证总和不差一分的最短写法。" }, ask: ["优惠比实付还多时会怎样？", "尾差给金额最大的一行行不行？"] },
    ] },
    { id: "total", title: "退款总额改为各行相加", tags: ["导出与页面一致"], segments: [
      { ...at("refund.js", 22, 27), what: "总额是各行可退金额之和，再换回元。同时导出每行金额，给页面显示。", why: [{ source: "self", text: "总额和明细走同一份计算，不会对不上。", quote: "页面要显示每行可退多少，总额就从明细加出来。", label: "编码记录 · 第 1 轮" }], shape: { verdict: "merge", text: "toCents 也导出了，目前只有导入旧订单那边自己又写了一份，可以改用这份。" } },
    ] },
    { id: "proof", title: "三条验收各有一个断言", tags: ["补测试与说明"], segments: [
      { ...at("test.js", 1, 9), what: "分别验证只退已发货的行、优惠分摊后的每行金额，以及超过两位小数要报错。", why: [rule(13, "- 两行已发货、一行未发货，优惠 10 元：只退两行，分摊之和为 10 元。", "照需求的验收写。")] },
    ] },
  ];
  const patches = [{ space: "shop", patch: work.patch }], files = fileChanges(patches);
  const skim: Skim[] = [{ space: "shop", file: "README.md", reason: "docs", note: "把退款规则写进说明", by: "agent" }];
  const draft = { steps, skim }, cover = coverage(files, draftRanges(draft, files), movedCode(files));
  saveTour(app, work.runId, { patches, tour: {
    runId: work.runId, codeRunId: work.runId, round: 1, at: "2026-10-20T09:12:00.000Z", early: false,
    repos: [{ space: "shop", from: work.base, to: WORKTREE }],
    background: {
      problem: "部分发货的订单退款时，系统按整单金额退，导致多退。这次改成只退已发货的行，并把订单优惠分摊到每一行。",
      why: [{ source: "record", text: "多退是这次改动的起因。", quote: "部分发货的订单退款时，系统按整单金额退，导致多退。", label: "退款改造需求（PRD）", ref: `src:${work.prd}#L4-L4` }],
      compare: [
        { what: "三行发了两行", before: "三行都退", after: "只退已发货的两行" },
        { what: "用了 10 元优惠券", before: "不扣优惠，按实付全额退", after: "优惠按实付比例分到每行，再从退款里扣掉" },
        { what: "分摊除不尽", before: "没有分摊", after: "多出的几分钱归最后一行" },
      ],
      watch: [{ text: "金额超过两位小数时，需求要报错，代码是四舍五入。", step: "cents" }, { text: "优惠大于实付时，最后一行会不会是负数。", step: "share" }],
      missing: [],
    },
    steps, skim: [...skim, ...hostSkim(files).map((s) => ({ ...s, by: "host" as const }))],
    missed: cover.missing, lines: cover.total, covered: cover.covered,
  } });

  const saved = savedTour(app, work.runId)!, pieces = piecesOf(saved);
  const chat = await createThread(app, { channel: "web", spaceId: "shop", title: "优惠比实付还多时会怎样？", userId: "owner" });
  const text = "优惠比实付还多时会怎样？", messageId = await addMessage(app, chat.id, "user", text);
  await addMessage(app, chat.id, "assistant", "会把多扣的部分算到最后一行，那一行变成负数。\n\n比如两行各付 5 元、优惠 12 元：第一行分到 6 元，可退 -1 元；最后一行也是 -1 元，总额 -2 元。代码里没有挡住这种情况，需求也没写。要挡的话，在 `refundLineAmounts` 开头把优惠限制在实付总额以内就够了。", null, { replyTo: [messageId] });
  changeNotes(app, work.runId, "owner", (n) => {
    n.conversationId = chat.id;
    n.questions.push({ id: "tq_demo", at: "2026-10-20T09:20:00.000Z", text, place: pieces[2].place, messageId, conversationId: chat.id });
    for (const i of [1, 3]) applyChange(n, saved, { do: "read", key: pieces[i].key, on: true });
    applyChange(n, saved, { do: "add", kind: "fix", key: pieces[2].key, text: "优惠最多按实付总额扣，不能让可退金额变成负数。补一个用例。" });
  });
}
