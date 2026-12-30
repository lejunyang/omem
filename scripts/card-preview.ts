/**
 * Look at omem's Feishu cards without Feishu (docs/v2/adapters/lark-cards.md, “怎么看卡片画出来的样子”):
 *   node scripts/card-preview.ts [outDir] [--only=name,name] [--json=card.json ...]
 *   node scripts/card-preview.ts --site [--only=name]   (redraws site/public/screens/lark-card-*.png)
 *
 * Builds sample cards with the real card code (src/adapters/channels/lark/cards/lark-asks.ts, the flow stage and design
 * layouts) in a throwaway data directory, draws each with open-feishu-card (a dev dependency: a copy of
 * Feishu's web card renderer) at the widths of a PC chat and a phone, and screenshots them into outDir
 * (default `card-preview`): `<name>-pc.png`, `<name>-mobile.png`, the card JSON, and `index.html` with all
 * of them. `--json` draws card JSON files instead (a card copied from a run, say). The sample content is
 * fictional. CHROMIUM=path picks the browser, SCHEME=dark the dark theme.
 *
 * Where it differs from the Feishu client (checked 2026-11-27 against the card builder): an icon on a
 * Markdown element is not drawn; a column set's grey background is left out; dropdowns are empty boxes;
 * images show only as placeholders (no img_key lookup); folds, forms and buttons are drawn but do
 * nothing. Two things are put right before drawing, as the client shows them: HTML entities in Markdown
 * (omem writes `:` as `&#58;`) are decoded, and a Markdown table, which this renderer leaves as raw `|`
 * text, is drawn as a table component five rows a page, its columns as wide as the client's (on a
 * phone the table scrolls sideways there; here the columns past the edge are cut off).
 * Charts are drawn by VChart 1.12.3, the version the client ships (7.27 and later), fetched from unpkg; without a
 * network they stay blank (VCHART_JS=path reads a local copy).
 * The card builder (open.larkoffice.com/cardkit, “导入卡片”) is the closer check when someone is signed in.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { chromium } from "playwright";
import { App } from "../src/core/app.ts";
import { createUser } from "../src/core/users.ts";
import { createThread } from "../src/kernel/agent/session/threads.ts";
import { createSpace, ensurePersonalSpace } from "../src/core/spaces.ts";
import { answerAsk, createAsk, getAsk, listAsks } from "../src/kernel/asks/asks.ts";
import { askCard, viewCard } from "../src/adapters/channels/lark/cards/lark-asks.ts";
import { rewriteButtons } from "../src/adapters/channels/lark/cards/pair-rewrite.ts";
import { cardFor } from "../src/adapters/channels/lark/messages/answer.ts";
import { designConfirmation } from "../src/loops/designs/work.ts";
import { recordReview, type LeadResult } from "../src/loops/coding/review/review.ts";
import { askConfirm, askDone, reviewDigest } from "../src/loops/coding/review/review-chain.ts";
import { createRun, getRun, setRunOutput } from "../src/kernel/agent/run/runs.ts";
import { changeLongTask, getLongTask, startLongTask } from "../src/loops/supervise/long-tasks.ts";
import { patchSupervisorState, wakeSupervisor } from "../src/loops/supervise/supervisor.ts";
import { ownerNotice, submitSupervisorReport } from "../src/loops/supervise/supervisor-report.ts";
import { reportSchema } from "../src/loops/supervise/supervisor-schema.ts";
import { longTaskCard } from "../src/loops/supervise/long-task-card.ts";
import { run } from "../src/core/db.ts";
import { seedFlowDecision } from "./doc-screens-flow.ts";
import { upsertItem } from "../src/context/items/store.ts";
import type { Design } from "../src/loops/designs/store.ts";

type Card = Record<string, unknown>;

const args = process.argv.slice(2);
const out = resolve(args.find((a) => !a.startsWith("--")) ?? "card-preview");
const only = args.find((a) => a.startsWith("--only="))?.slice(7).split(",").filter(Boolean);
const files = args.filter((a) => a.startsWith("--json=")).map((a) => a.slice(7));
/** `--site`: redraw the docs site's card pictures (site/features/lark-bot.md) instead. */
const site = args.includes("--site");
const SCREENS = resolve("site/public/screens");
const SITE: Record<string, string> = { "guest-access": "lark-card-guest-access", "stage-blocked": "lark-card-stage", "stage-install": "lark-card-stage-install", "design-ready": "lark-card-design", view: "lark-card-view", "mention-decide": "lark-card-mention", "item-decide": "lark-card-item", "item-send": "lark-card-item-send", "item-action": "lark-card-item-action", "chart-marks": "lark-card-charts" };

let render: (dsl: Card) => string;
let css: string;
let hydrate: () => string;
try {
  const ofc = await import("open-feishu-card");
  render = (dsl) => ofc.renderDslToString(dsl);
  css = ofc.ALL_CSS;
  hydrate = () => ofc.feishuChartHydrateJs();
} catch {
  console.error("没有 open-feishu-card：先 pnpm install（它是开发依赖）");
  process.exit(1);
}

/** Sample cards from the real card code, in a data directory thrown away afterwards. */
async function samples(): Promise<Record<string, Card>> {
  const home = mkdtempSync(join(tmpdir(), "omem-cards-"));
  const app = await App.open(home);
  await ensurePersonalSpace(app);
  app.config.webUrl = "https://omem.example.test";
  try {
    const cards: Record<string, Card> = {};
    if (!only || only.some(name => ["acceptance-assign", "acceptance-review"].includes(name))) {
      const { seedAcceptance } = await import("./doc-screens-flow.ts");
      const { answerAsk } = await import("../src/kernel/asks/asks.ts");
      const spaceId = "sample-acceptance";
      await createSpace(app, { id: spaceId, name: "结算小组", kind: "project" });
      const demo = await seedAcceptance(app, spaceId);
      const assignment = await demo.ask();
      cards["acceptance-assign"] = await askCard(app, assignment);
      await answerAsk(app, assignment.id, { by: "owner", value: { reviewer: demo.reviewer, version: "第 3 版，对照退款清单核对三笔拆单。" } });
      cards["acceptance-review"] = await askCard(app, await demo.ask());
    }
    if (!only || only.includes("request-accept")) {
      const { saveTracking } = await import("../src/context/items/tracking/settings.ts");
      const { previewRequest, offerPreview } = await import("../src/loops/flows/requests/preview.ts");
      const { saveFlow } = await import("../src/loops/flows/definitions.ts");
      await saveFlow(app, readFileSync(new URL("../flows/library/delivery.yaml", import.meta.url), "utf8"), "owner");
      const spaceId = "demo-team";
      await createSpace(app, { id: spaceId, kind: "project", name: "项目 A" });
      const { createThread, addMessage } = await import("../src/kernel/agent/session/threads.ts");
      const thread = await createThread(app, { id: "demo-request", channel: "web", userId: "owner", spaceId });
      await saveTracking(app, spaceId, "owner", { pmo: { mode: "assist" } });
      const title = "订单列表加导出按钮";
      const msg = await addMessage(app, thread.id, "user", title + "，导出当前筛选结果，按小改动走交付流程");
      const turn = await createRun(app, { kind: "ask", title, spaceId, userId: "owner", input: { conversationId: thread.id, messageIds: [msg], userId: "owner" } });
      const ctx = { app, userId: "owner", spaceId, actor: "agent" as const, runId: turn.id, spaces: [spaceId], tools: null };
      const seen = await previewRequest(ctx, { purpose: "delivery", quote: title, title, detail: "导出当前筛选结果", done: "下载的表格与页面显示的列一致", tier: "tweak" });
      await offerPreview(ctx, /preview 填 (\w+)/.exec(seen)![1]);
      const pending = (await listAsks(app, { status: "pending" })).find(a => a.handler === "request-accept")!;
      cards["request-accept"] = await askCard(app, pending);
    }
    const stage = await createAsk(app, {
      userId: "owner",
      runId: null,
      question: "**「实现与自测」卡住了**\n\n事项：退款改造：部分退款支持按商品行退",
      options: [{ label: "先验证模拟数据" }, { label: "重新核对权限" }, { label: "先不处理" }],
      allowText: true,
      // No handler: there is no item behind the sample, and answering it must not drive a flow.
      context: {
        stageCard: {
          title: "「实现与自测」卡住了",
          itemTitle: "退款改造：部分退款支持按商品行退",
          flowUrl: "https://omem.example.test/#/items/demo/flow",
          discussUrl: "https://omem.example.test/#/ask",
          textAction: "按这句话处理",
          sections: [
            { label: "现在", text: "编码第 2 轮已完成，本地 23 条回归通过；预发环境的退款接口返回 403。" },
            { label: "卡点", text: "预发的退款服务要求调用方在白名单里，现在的测试账号不在。需要有人把 `refund-bff` 加进白名单，或换一个有权限的测试账号。" },
            { label: "建议的做法", text: "找小王按《预发环境接入说明》申请白名单（一般半天）；在这之前先用 Mock 跑通前端联调。" },
            { label: "依据", text: Array.from({ length: 12 }, (_, i) => `- 第 ${i + 1} 次调用：\`403 caller not in allowlist\``).join("\n") },
          ],
        },
      },
    });
    cards["stage-blocked"] = await askCard(app, stage);
    if (!only || only.includes("stage-install")) cards["stage-install"] = await askCard(app, (await seedFlowDecision(app, "personal")).ask);
    // Pair 改稿: the second version of an answer, before and after a choice.
    const revised = "**钱都退到客户账上了，只是单子的状态没更新，可以先这样回客户。**\n\n- 今天有 6 笔，都是昨晚渠道超时以后重试成功的。\n- 要先手工改这 6 笔的状态，再让失败的记录可以重试。";
    cards["pair-rewrite"] = cardFor(revised, "id r_demo · Codex · gpt · 默认强度", rewriteButtons());
    cards["pair-rewrite-chosen"] = cardFor(revised, "id r_demo · Codex · gpt · 默认强度", rewriteButtons("revised"));
    // A block whose carrier offered options: they are the buttons, its note keeps its own headings.
    const picked = await createAsk(app, {
      userId: "owner",
      runId: null,
      question: "**「建报警」卡住了**\n\n事项：退款改造：退款失败报警",
      options: [{ label: "按推荐改并写表（推荐）" }, { label: "只改阈值" }, { label: "先不改" }, { label: "我已处理，继续" }, { label: "先不处理" }],
      allowText: true,
      context: {
        stageCard: {
          title: "「建报警」卡住了",
          itemTitle: "退款改造：退款失败报警",
          flowUrl: "https://omem.example.test/#/items/demo/flow",
          discussUrl: "https://omem.example.test/#/ask",
          textAction: "按这句话处理",
          sections: [
            { label: "", text: "三条报警已经建好，阈值和值班表对不上，要你定按哪个改。\n\n**现在**\n报警已建，阈值按旧文档填的 10 分钟。\n\n**问题**\n值班表写的是 5 分钟，两边不一致。\n\n**依据**\n[报警核对表](https://tenant.larkoffice.com/sheets/example)" },
            { label: "卡点", text: "选一个做法：\n- **按推荐改并写表（推荐）**：改成 5 分钟，同时把核对结果写进表格\n- **只改阈值**：改成 5 分钟，不动表格\n- **先不改**：保持 10 分钟，等值班同学确认" },
            { label: "原文与运行", text: "[看运行](https://omem.example.test/#/runs/demo)" },
          ],
        },
      },
    });
    cards["stage-choices"] = await askCard(app, picked);
    await answerAsk(app, stage.id, { by: "owner", choice: 0 });
    cards["stage-answered"] = await askCard(app, await getAsk(app, stage.id));

    const design = { id: "dsg_demo", revision: 2, body: { decisions: [
      { id: "D1", kind: "add", title: "退款单增加商品行明细表，金额按行汇总" },
      { id: "D2", kind: "change", title: "退款金额校验改为按行校验，整单校验保留为兜底" },
      { id: "D3", kind: "refactor", title: "旧的整单退款入口改走新接口", question: { text: "旧入口是直接下线，还是灰度两周后下线？", options: ["直接下线", "灰度两周"], recommended: 1 } },
      { id: "D4", kind: "add", title: "回归按三种退款组合钉死" },
    ], concerns: [] } } as unknown as Pick<Design, "id" | "revision" | "body">;
    cards["design-confirm"] = await askCard(app, await createAsk(app, { userId: "owner", runId: null, ...designConfirmation(app, design, "部分退款支持按商品行退", "") }));
    // Nothing left to decide: answered with the buttons (this renderer leaves a form's dropdowns empty).
    const settled = { ...design, body: { ...design.body, decisions: design.body.decisions.map(({ question: _, ...d }) => d) } } as typeof design;
    cards["design-ready"] = await askCard(app, await createAsk(app, { userId: "owner", runId: null, ...designConfirmation(app, settled, "部分退款支持按商品行退", "") }));

    if (!only || only.includes("guest-access")) {
      const { guestAccessForm } = await import("../src/adapters/channels/lark/bot/guest-access.ts");
      const { mentionInCard } = await import("../src/adapters/channels/lark/messages/lark-send.ts");
      cards["guest-access"] = mentionInCard(await askCard(app, await createAsk(app, {
        userId: "owner", runId: null, context: { noCard: true },
        ...guestAccessForm({ approvalMinutes: 30, approvalUses: 5 }, "小王", "群「项目 A」", "答疑助手", "报销单在哪？"),
      })), ["ou_member"]);
    }
    cards["approval"] = await askCard(app, await createAsk(app, { userId: "owner", runId: null, kind: "approval", question: "要在预发执行 `refund-bff` 的回滚脚本，把今天 14:20 的部署退回上一版。", tool: "run_command", args: {}, allowText: true }));
    cards["question"] = await askCard(app, await createAsk(app, { userId: "owner", runId: null, question: "今天的退款对账要不要先按旧口径出？\n\n新口径按商品行算，对账脚本还没改完；旧口径会把部分退款记成金额不一致，需要人工核对约 30 单。", options: [{ label: "先按旧口径出" }, { label: "等新口径" }], allowText: true }));
    const sender = await createUser(app, { id: "wang", name: "小王" });
    const group = await createThread(app, { spaceId: "personal", userId: sender.id, channel: "lark", key: "oc_project", settings: { group: true } });
    await run(app.db, "insert into lark_cursors(chat_id, name) values(?, ?)", "oc_project", "项目 A 退款改造");
    const forwarded = await createAsk(app, {
      userId: "owner", runId: null, conversationId: group.id, context: { askedBy: sender.id },
      question: "今天的对账单要按商品行重算吗？\n\n**现在** 群里反馈有 30 笔部分退款金额对不上。小王查了脚本，发现它还在按整单汇总。\n\n**问题** 重算会推迟一小时出单。财务在等这份表，需要你确认能否晚一小时交付。",
      options: [{ label: "按商品行重算" }, { label: "先出原表" }],
    });
    cards["ask-join"] = await askCard(app, forwarded, { groupAccess: "outside" });
    cards["ask-open"] = await askCard(app, forwarded, { groupAccess: "member" });
    cards["ask-answered"] = await askCard(app, { ...forwarded, status: "answered", answer: "按商品行重算" });

    // The end of a review (review-chain.ts): the ruling in a sentence and a few points, the most serious problems a line each.
    const reviewed = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "评审：部分退款支持按商品行退", input: { task: "评审退款分支", repos: ["personal"], branches: { personal: { branch: "feat/line-refund" } }, othersWork: false } });
    await recordReview(app, { codeRunId: reviewed.id, round: 1, check: "reviewer", verdict: "changes_requested", summary: "", findings: [
      { severity: "blocker", title: "整单退款走新接口后，已发货的商品行也被算进退款金额", file: "src/services/refund/line-refund-calculator.ts", line: 88, detail: "", suggestion: "", evidence: [], confidence: "high" },
      { severity: "major", title: "部分退款没有写操作日志，客服查不到是谁退的", file: "src/services/refund/audit.ts", line: 31, detail: "", suggestion: "", evidence: [], confidence: "high" },
      { severity: "major", title: "运费按比例退时四舍五入两次，多退一分钱", file: "src/services/refund/shipping.ts", line: 54, detail: "", suggestion: "", evidence: [], confidence: "medium" },
      { severity: "major", title: "退款单号重复提交时返回 500，应当返回上一次的结果", file: "src/api/refund-controller.ts", line: 120, detail: "", suggestion: "", evidence: [], confidence: "medium" },
      { severity: "major", title: "对账任务没有覆盖按行退款，当天会报金额不一致", file: "src/jobs/reconcile.ts", line: 12, detail: "", suggestion: "", evidence: [], confidence: "medium" },
      { severity: "major", title: "灰度开关关闭时仍然会建商品行明细表的记录", file: "src/services/refund/line-store.ts", line: 40, detail: "", suggestion: "", evidence: [], confidence: "medium" },
      { severity: "minor", title: "退款原因的枚举和客服后台的不一致", file: "src/types/refund.ts", line: 9, detail: "", suggestion: "", evidence: [], confidence: "low" },
    ] });
    const lead = { verdict: "revise", summary: "还不能合，要再改一轮：有 1 个阻塞问题和 5 个严重问题。\n- 已发货的商品行被算进了退款金额，金额会多退\n- 部分退款没有操作日志，客服查不到是谁退的\n- 对账任务没覆盖按行退款，上线当天会报不一致\n详见[退款改造的合并请求](https://code.example.test/shop/api/merge_requests/253)。", changeRequest: "", rerun: [] } as unknown as LeadResult;
    const ruled = await getRun(app, reviewed.id);
    cards["review-done"] = await askCard(app, (await askDone(app, ruled, null, { title: "分支评审要求修改：评审：部分退款支持按商品行退", digest: await reviewDigest(app, ruled, 1, lead), approved: false, branchReview: true }))!);
    // A confirm that went through: what came of the click is written on the card that was clicked.
    const worked = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "部分退款支持按商品行退", input: { task: "部分退款", repos: ["personal"], taskMode: true } });
    await setRunOutput(app, worked.id, { worktrees: [{ space: "personal", path: "", branch: "feat/line-refund", base: "", commits: true }] });
    const confirm = await askConfirm(app, await getRun(app, worked.id), null, "交办完成：部分退款支持按商品行退", "**修改项**：完成 4 项（其中评审问题 1 个）\n- T1 退款单增加商品行明细\n- T2 退款金额按行校验\n- T3 旧入口改走新接口\n- T4 补三种退款组合的回归");
    app.db.prepare("update asks set status = 'answered', choice = 0, answer = ?, answered_by = 'owner', answered_at = ?, result = ? where id = ?").run(confirm.options[0].label, new Date().toISOString(), "已推送到 feat/line-refund，工作区已归还。", confirm.id);
    cards["confirm-pushed"] = await askCard(app, await getAsk(app, confirm.id));

    cards["view"] = await viewCard(app, { id: "uv_demo", title: "上线前检查", components: [
      { type: "callout", tone: "warning", title: "可以发，但对账要先处理", text: "按行退款上线后，当天的对账会把部分退款记成金额不一致。" },
      { type: "fields", items: [{ label: "分支", value: "feat/line-refund" }, { label: "轮次", value: "第 3 轮" }, { label: "评审", value: "通过（2 个小问题）" }, { label: "预发", value: "已部署 14:20" }] },
      { type: "list", title: "检查结果", items: [
        { title: "接口兼容：老客户端仍走整单退款", tag: "通过", tone: "success" },
        { title: "灰度开关默认关闭", tag: "通过", tone: "success" },
        { title: "退款对账任务没覆盖按行退款", tag: "要注意", tone: "warning", text: "先改对账脚本，或当天人工核对。" },
        { title: "预发验收录屏", tag: "产物", tone: "info", url: "https://example.com/demo.mp4" },
      ] },
      { type: "metric", items: [{ label: "退款率", value: "4.8", unit: "%", change: "+0.6pct", good: "down", note: "较上周" }, { label: "退款单", value: 482 }, { label: "平均时长", value: "2.1", unit: "天", change: "-0.4", good: "down" }] },
      { type: "fold", title: "完整检查记录", text: "1. 接口兼容：通过\n2. 开关：通过\n3. 对账：未覆盖\n4. 监控：已加按行退款的告警" },
    ] });

    // Charts in the three themes (docs/v2/kernel/report-charts.md). `charts` is what a report's summary looks like in a card.
    {
      const { sample } = await import("./chart-samples.ts");
      const { viewSchema } = await import("../src/kernel/asks/ui-blocks.ts");
      type Trend = { labels: string[]; series: { name: string; values: (number | null)[] }[] };
      const trend = sample("trend").charts[0] as unknown as Trend, weekly = sample("weekly").charts[0] as unknown as Trend, last = (n: number) => ({ labels: trend.labels.slice(-n), series: trend.series.map((s) => ({ ...s, values: s.values.slice(-n) })) });
      const tickets = weekly.labels.map((_, i) => weekly.series.reduce((a, s) => a + (s.values[i] ?? 0), 0)).slice(-10);
      for (const [name, theme] of Object.entries({ charts: {}, "charts-press": { style: "press" }, "charts-soft": { style: "soft", color: "青" } })) cards[name] = await viewCard(app, { id: "uv_charts", title: "项目 A 周报摘要", components: viewSchema.parse([
        { type: "chart", title: "新后台在全量后第五天反超", kind: "line", unit: "人", ...last(24), partial: "截至 12:00", marks: [{ at: "2026-12-09", text: "全量" }, { at: "2026-12-14", series: "新后台", text: "首次反超" }], ...theme },
        { type: "chart", title: "本周工单低于近 16 周均值", kind: "bar", unit: "单", labels: weekly.labels.slice(-10), series: [{ name: "工单", values: tickets }], highlight: "2026-12-25", goal: 16.8, marks: [{ at: "2026-11-27", text: "放假" }], ...theme },
        { type: "chart", title: "旧后台访问在灰度期降了一成", kind: "line", unit: "人", labels: trend.labels.slice(-24, -1), series: [{ name: "旧后台", values: trend.series[0].values.slice(-24, -1) }], phases: [{ from: "2026-12-02", to: "2026-12-08", text: "灰度" }, { from: "2026-12-09", to: "2026-12-24", text: "全量" }], ...theme },
        { type: "chart", title: "一半人停在“确认主体”这一步", kind: "funnel", labels: ["看到弹窗", "点击前往", "确认主体", "迁移完成"], series: [{ name: "账号", values: [2480, 2083, 1042, 938] }], ...theme },
        { type: "chart", title: "工单按原因分", kind: "hbar", unit: "单", labels: ["账号与权限", "页面打不开", "数据对不上", "迁移咨询"], series: [{ name: "工单", values: [41, 27, 22, 19] }], highlight: "账号与权限", ...theme },
        { type: "chart", title: "每周工单的构成", kind: "bar", stack: true, unit: "单", labels: weekly.labels.slice(-6), series: weekly.series.map((s) => ({ ...s, values: s.values.slice(-6) })), ...theme },
      ]) });
      cards["chart-marks"] = { ...cards.charts, body: { ...(cards.charts.body as object), elements: (cards.charts.body as { elements: Card[] }).elements.slice(0, 5) } };
    }

    // 有人找你 (docs/v2/loops/mentions.md “提醒的样子”): the reminder, the one with a reply to send, the one with something to decide.
    {
      const { persistChatMessages } = await import("../src/adapters/channels/lark/messages/lark-messages.ts");
      const { createRun } = await import("../src/kernel/agent/run/runs.ts");
      const { notify } = await import("../src/kernel/asks/notify.ts");
      const { notificationCard } = await import("../src/adapters/channels/lark/cards/notification-cards.ts");
      const browser = await notify(app, { userId: "owner", title: "允许远程浏览器使用商城登录？",
        body: "助手要打开 shop.example.com。同意后，助手今后可用你的身份操作接入 login.example.com 的网站。专用资料只供你和你的助手使用。退出或重新登录后失效，也可随时在账号页关闭。",
        browserLogin: { kind: "sample:sso", origin: "https://login.example.com", requestId: "sample" } }, { push: false });
      const until = Date.now() + 300_000;
      cards["browser-login"] = await notificationCard(app, browser, [], { until, url: "https://login.example.com/authorize" });
      cards["browser-allow"] = await notificationCard(app, browser, [], { until });
      const { decideMentionReply } = await import("../src/loops/mentions/mention-reply.ts");
      const { answeredSpec, draftCard } = await import("../src/adapters/channels/lark/messages/mention-reply.ts");
      const { askDecision } = await import("../src/loops/mentions/decide.ts");
      const { cardLinks } = await import("../src/loops/mentions/mentions.ts");
      const { mentionTitle } = await import("../src/loops/mentions/wording.ts");
      const { resolveCitationsSync } = await import("../src/kernel/channels/common.ts");
      const { one, run } = await import("../src/core/db.ts");
      const earlier = { message_id: "om_demo1", chat_id: "oc_demo", msg_type: "text", content: "修复上线前先把这批测试账号退出白名单，免得漏消息。", create_time: String(Date.now() - 6 * 86400_000), sender: { id: "ou_wang", name: "小王", sender_type: "user" } };
      const asked = { message_id: "om_demo2", chat_id: "oc_demo", msg_type: "text", content: "@本人 修复周一上线了，两端都复测过，辛苦把这批账号加回白名单", create_time: String(Date.now() - 600_000), sender: { id: "ou_wang", name: "小王", sender_type: "user" }, mentions: [{ id: "ou_owner" }] };
      await persistChatMessages(app, { chatId: "oc_demo", spaceId: "personal", name: "项目 A 讨论群", messages: [earlier, asked] as never, owner: "ou_owner" });
      await run(app.db, "update lark_messages set position = 41 where message_id = 'om_demo1'");
      await run(app.db, "update lark_messages set position = 57 where message_id = 'om_demo2'");
      const ref = async (id: string) => { const l = (await one<{ source_id: string; line: number }>(app.db, "select source_id, line from lark_message_lines where message_id = ?", id))!; return `src:${l.source_id}#L${l.line}`; };
      const mention = { from: "r_demo", channel: "lark", chatId: "oc_demo", chatName: "项目 A 讨论群", chatKind: "group" as const, topicId: null, messageIds: ["om_demo2"], lastMessageId: "om_demo2", senderId: "ou_wang", senderName: "小王", refs: [await ref("om_demo2")], reply: "draft" as const, urgency: "normal" as const, what: "请你把测试账号加回白名单" };
      const handling = async () => (await createRun(app, { userId: "owner", kind: "agent", title: "有人找你：小王", notBefore: new Date(Date.now() + 10 * 86400_000).toISOString(), input: { spec: "assistant", task: "", mention } })).id;
      const story = `上周小王发现修复前会漏消息，先把这批账号退出了白名单（[当时的决定](${await ref("om_demo1")})）。修复周一已经上线，他说两端都复测过，所以来请你加回去。名单和上次一样。`;

      const told = await handling();
      const title = mentionTitle(mention, "修复已上线，测试账号可以加回白名单");
      cards["mention"] = await notificationCard(app, await notify(app, { userId: "owner", title, body: `小王请你把上周退掉的那批测试账号加回白名单。\n\n${story}\n\n加回去要你在管理后台操作，我这边做不了。`, runId: told, link: `#/runs/${told}` }, { push: false }));

      const drafted = await handling();
      const draftHead = { title: mentionTitle(mention, "请你把测试账号加回白名单，回复拟好了"), markdown: await resolveCitationsSync(app, `${story}\n\n加回去要你在管理后台操作；先替你回一句，发不发你定。`) };
      cards["mention-draft"] = await draftCard(app, mention, { runId: drafted, text: "好的，今天下午加回去，加完在群里说一声。", head: draftHead });
      // The same card once decided: 不发 with 结论不对 and a sentence; or settled because the owner answered there first.
      const draftPayload = { runId: drafted, text: "好的，今天下午加回去，加完在群里说一声。", head: draftHead };
      cards["mention-dropped"] = await decideMentionReply(app, draftPayload, false, null, "小林", "wrong", undefined, "名单上周改过，先核对最新的");
      cards["mention-answered"] = (await import("../src/adapters/channels/lark/messages/lark-send.ts")).buildCard(await answeredSpec(app, mention, draftPayload, { text: "好，下午加回去" }, { line: "给群里找你的消息拟的回复这次没用上，再有 4 次就先停 7 天不拟，只提醒你" }));

      const decide = await handling();
      const decideTitle = mentionTitle(mention, "测试账号要不要现在加回白名单", true);
      cards["mention-decide"] = await askCard(app, await askDecision(app, decide, mention, {
        title: decideTitle,
        body: `小王请你把上周退掉的那批测试账号加回白名单，现在加吗？\n\n${story}`,
        question: "现在加回白名单吗？",
        options: [{ label: "现在加", then: "按上次的名单提交加白申请，提交后在群里回小王一句" }, { label: "等复测报告再加", then: "回小王：等复测报告出来再加，请他发一下报告" }, { label: "先不加" }],
        links: await cardLinks(app, decide),
      }), { title: decideTitle });

      // 事项通知 (docs/v2/context/item-maintenance.md “事项通知”): one of each need, and a notice from before (numbered citation, 原话：).
      const { itemNotificationCard } = await import("../src/adapters/channels/lark/cards/notification-cards.ts");
      const item = await upsertItem(app, undefined, { title: "退款改造：测试账号加回白名单", sourceRefs: [await ref("om_demo1"), await ref("om_demo2")] });
      const looked = (await createRun(app, { userId: "owner", kind: "heartbeat", title: "巡检", notBefore: new Date(Date.now() + 10 * 86400_000).toISOString() })).id;
      const said = `小王说修复周一已经上线、两端都复测过，请你把测试账号加回白名单 [小王在项目 A 讨论群说的](${await ref("om_demo2")})。`;
      const did = `核对了上周退出白名单的那批账号 [当时的决定](${await ref("om_demo1")})，名单没变；查了上线记录，修复周一已全量。`;
      // Drawn from the notification as stored, not sent (the samples cite the same messages, which a real notify would refuse as a repeat).
      const item0 = async (over: Record<string, unknown>) => itemNotificationCard(app, { id: `n_${Object.keys(cards).length}`, at: new Date().toISOString(), readAt: null, userId: "owner", entity: "item", entityId: item.id, sourceRefs: [await ref("om_demo1"), await ref("om_demo2")], runId: looked, link: `#/runs/${looked}`, ...over } as never);
      cards["item-decide"] = await item0({ need: "decide", title: "测试账号要不要现在加回白名单", body: said, ask: "现在把这批测试账号加回白名单吗？", did,
        options: [{ label: "现在加", then: "按上次的名单提交加白申请，提交后在群里回小王一句" }, { label: "等复测报告再加", then: "回小王：等复测报告出来再加" }, { label: "先不加" }] });
      cards["item-action"] = await item0({ need: "decide", title: "项目 A 的评审已通过", body: "小王确认可以合入。", ask: "把结论写进进展记录吗？",
        options: [{ label: "记录结论", plan: { scope: { spaceId: "project-a" }, calls: [
          { effect: "写工作文件", identity: "你的账号", tool: "write_file", args: { path: "项目 A/进展", content: "评审通过，可以合入。", mode: "append", space: "project-a" } },
        ] } }, { label: "先不记" }] });
      cards["item-send"] = await item0({ need: "decide", title: "合入前还差一位评审", body: "今天 17 点截止，自动检查已通过。", ask: "现在提醒评审人吗？",
        options: [{ label: "提醒评审人", send: { chat: "oc_demo", name: "项目 A 评审群", text: "辛苦看一下退款改造的改动，今天 17 点前要合入，谢谢！", mentions: [{ name: "小王" }], invite: { name: "你", mode: "self" } } }, { label: "先不发" }] });
      cards["item-act"] = await item0({ need: "act", title: "加白名单要你在管理后台点一下", body: `${said}\n\n加白要管理员在后台操作，助手没有这个权限。`, ask: "在管理后台把这批账号加回白名单", did,
        options: [{ label: "我加好了，告诉小王", then: "在群里回小王：已经加回白名单" }] });
      cards["item-result"] = await item0({ need: "result", title: "测试账号已加回白名单", body: `已按上次的名单提交加白，管理员 10 分钟前通过了 [小王在项目 A 讨论群说的](${await ref("om_demo2")})。`, did: "提交了加白申请，在群里回了小王一句。" });
      cards["item-fyi"] = await item0({ need: "fyi", title: "小王说下周还要再退一批账号", body: `下周压测前还要再退一批，到时候他会先说 [小王在项目 A 讨论群说的](${await ref("om_demo2")})。` });
      cards["item-legacy"] = await item0({ title: "「退款改造」截止时间变了", body: `小王说改到周五\n截止时间：2026-12-03 → 2026-12-05\n原话：[1](${await ref("om_demo2")}) 「修复周一上线了，两端都复测过，辛苦把这批账号加回白名单」`, plain: true, runId: undefined, link: `#/items/${item.id}` });
    }

    // 帮你回复 (src/kernel/agent/first-look/first-look.ts): still looking, with the box to say which way; and answered.
    {
      const { firstLookCardSpec } = await import("../src/kernel/agent/first-look/first-look.ts");
      const { buildCard } = await import("../src/adapters/channels/lark/messages/lark-send.ts");
      const quote = { markdown: "**小王**：退款单 R2026120301 一直显示处理中，用户说钱没到，辛苦看下是卡在哪" };
      cards["first-look-escalate"] = buildCard(firstLookCardSpec({ title: "帮你回复：还在查", subtitle: "群「项目 A 讨论群」 · 关注「退款值班」", color: "blue", blocks: [quote, { fold: { title: "背景和依据", markdown: "- 预查：退款单已提交到支付通道，状态 PROCESSING。\n- 还没看通道回调日志。" } }, { hr: true }, { markdown: "退款已经提交给支付通道，还没收到回调，我继续核。" }, { markdown: "**还在查**：查支付通道回调日志，看是没回调还是回调失败" }] }, { stop: true, dismiss: true, continueDeep: true }) as never);
      cards["first-look-answered"] = buildCard(firstLookCardSpec({ title: "帮你回复", subtitle: "群「项目 A 讨论群」 · 关注「退款值班」", color: "green", blocks: [quote, { hr: true }, { markdown: "通道 12:05 回调失败（银行卡已注销），退款退回了余额，让用户在钱包里查。" }] }, { share: true, dismiss: true, continueDeep: true }, "小林 14:20 让接着查：再确认余额到账时间") as never);
    }

    cards["form"] = await askCard(app, await createAsk(app, { userId: "owner", runId: null, question: "上线安排还差几件事要你定。", allowText: true, ui: { fields: [
      { id: "when", type: "date", label: "哪天上线", required: true },
      { id: "scope", type: "choice", label: "先放多少流量", options: ["5%", "20%", "全量"], default: "5%", required: true },
      { id: "notify", type: "toggle", label: "要不要提前通知客服", required: false },
    ] } }));

    // 今天 (src/context/items/today.ts): the morning card as the real code puts it together from a few lines and items.
    {
      const { upsertItem } = await import("../src/context/items/store.ts");
      const { createRun } = await import("../src/kernel/agent/run/runs.ts");
      const { submitLineState } = await import("../src/context/items/work/lines.ts");
      const { offerStep } = await import("../src/context/items/work/auto.ts");
      const { attachBrief, sendToday } = await import("../src/context/items/today.ts");
      const { teachQuestion } = await import("../src/loops/situations/teaching.ts");
      const { setParent } = await import("../src/context/items/parent.ts");
      const look = async (lineState: string) => { const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "看线", input: { lineState } }); app.db.prepare("update runs set status = 'running' where id = ?").run(r.id); return r.id; };
      const a = await upsertItem(app, undefined, { kind: "line", title: "示例商城 · 退款改造" }, "user");
      const b = await upsertItem(app, undefined, { kind: "line", title: "项目 A 上线" }, "user");
      const due = await upsertItem(app, undefined, { title: "和财务对导出字段", dueAt: new Date(Date.now() + 2 * 86400_000).toISOString() }, "user");
      await setParent(app, due.id, a.id);
      await submitLineState(app, await look(a.id), { now: "截至今天，按行退款已在预发验收通过，对账脚本还差部分退款一种情况", next: [
        { text: "读对账脚本，列出部分退款没覆盖的分支", why: "预发验收只差这一项", refs: [], kind: "read" },
        { text: "给回放任务追加预算再跑一遍 10 月的数据", why: "上一轮预算用完了", refs: [], kind: "test", ask: "回放 10 月的数据还差一半，要再加 50 元预算跑完吗？" },
      ] });
      await submitLineState(app, await look(b.id), { now: "截至今天，接口联调完成，等小王给测试账号", next: [] });
      const bug = await upsertItem(app, undefined, { title: "勾选查看地址后取消按钮不生效" }, "agent");
      app.db.prepare("update items set status = 'candidate' where id = ?").run(bug.id);
      await offerStep(app, bug.id, { text: "按复现步骤定位取消按钮的处理并改掉", kind: "code", ask: "QA 提的“取消按钮不生效”，我来定位并改，改完给你看再提交，行吗？" }, null);
      await createAsk(app, { userId: "owner", runId: null, conversationId: null, context: { handler: "situation-teach" }, options: [{ label: "可以" }, { label: "改一改" }, { label: "不用" }],
        question: teachQuestion("对账差异排查", { note: "对账有差异时先查清再找本人", recognize: "财务说对账对不上", steps: ["导出两边的流水", "按订单号对齐", "列出只在一边的"], until: "列出差异清单", gist: "把两边流水对齐找出差异" }) });
      await attachBrief(app, "今天先定回放要不要加预算：财务周四要看 10 月的对账结果。小王问的测试账号我查到上周已经开好，回复草稿放在项目 A 的线上了。");
      const today = await sendToday(app, undefined, "owner");
      if (today) cards["today"] = await askCard(app, today);
    }
    // A long task's own card to the owner (long-task-card.ts): where it stands, what waits on them, and pause / end.
    app.config.notify.quietStart = app.config.notify.quietEnd = 0;
    app.config.agents.profiles.push({ id: "codex", model: "gpt-demo", effort: "high", transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 60000 });
    const study = await upsertItem(app, undefined, { kind: "watch", title: "研究：退款回调改造（异步化、幂等、回归测试和上线前的对账核对）", spaceId: "personal", userId: "owner" }, "user");
    const task = await startLongTask(app, { spaceId: "personal", userId: "owner", goal: "把退款回调改成异步，重复回调不能重复入账。", ai: { profile: "codex" } }, { kind: "study", id: study.id });
    const round = async (report: Record<string, unknown>) => {
      const id = (await wakeSupervisor(app, task.id, "新进展", { immediate: true }))!;
      await run(app.db, "update runs set status='running' where id=?", id);
      await submitSupervisorReport(app, id, reportSchema.parse({ goalCheck: ["回调改成异步"], decisions: [], actions: [], askOwner: [], ...report }));
      await run(app.db, "update runs set status='done' where id=?", id);
    };
    const card = async () => {
      const now = await getLongTask(app, task.id), n = await ownerNotice(app, now);
      return longTaskCard(app, { title: n.title, body: n.body, link: `#/items/${now.itemId}`, entityId: now.itemId, tone: n.tone });
    };
    await round({ stage: "改回调", status: "on-track", brief: { doneWhen: ["回调异步化并有回归测试"], outOfScope: ["发布"], scope: ["refund"] },
      progress: { done: ["读完了现有回调的三个入口，同步等下游的只有入账这一处。"], doing: ["在改入账的幂等键：按退款单号加回调序号。"], next: ["补回归测试"] } });
    cards["long-task"] = await card();
    await round({ stage: "补测试", status: "needs-owner",
      progress: { done: ["入账的幂等键改完，重复回调 200 次只入账一次。", "回归补了 6 条，覆盖超时重试和乱序回调。"], doing: ["等你定失败后的重试策略，其余测试接着补。"], next: ["按你的选择补重试"] },
      askOwner: [{ question: "回调失败后要不要自动重试三次？\n\n**现在** 失败只记日志，靠下游补发。", options: ["重试三次", "不重试"], prefer: "重试三次", why: "下游偶发超时，补发要等十分钟" }] });
    cards["long-task-waiting"] = await card();
    // The question's own card: its choices in the form, and beside it the button that pauses the task.
    cards["long-task-question"] = await askCard(app, (await listAsks(app, { conversationId: task.threadId, status: "pending" }))[0]);
    // Its AI cannot run: why, what happens next, and the buttons that start it again.
    await patchSupervisorState(app, task.id, { stalled: { why: "额度用完，12-02 08:00 恢复", watch: true } });
    cards["long-task-stalled"] = await card();
    await patchSupervisorState(app, task.id, { stalled: null });
    await changeLongTask(app, task.id, { action: "pause" });
    cards["long-task-paused"] = await card();
    return cards;
  } finally {
    // A new question notifies in the background; let that finish before the database goes away.
    await new Promise((r) => setTimeout(r, 1000));
    app.db.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * A Markdown element's pipe tables as table components: the client draws a table in card Markdown
 * (JSON 2.0: a grey header row, five data rows a page, at most four tables in one element) but the
 * renderer here shows the raw `|` text. Null when the element has none.
 */
function withTables(el: Card): Card[] | null {
  const lines = String(el.content).split("\n");
  const cells = (l: string) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  const rule = (l?: string) => !!l && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(l);
  const { content: _, ...rest } = el;
  const parts: Card[] = [];
  let text: string[] = [];
  const flush = () => {
    if (text.join("").trim()) parts.push({ ...rest, content: text.join("\n").replace(/^\n+|\n+$/g, "") });
    text = [];
  };
  for (let i = 0; i < lines.length; i++) {
    if (!(lines[i].trim().startsWith("|") && rule(lines[i + 1]))) {
      text.push(lines[i]);
      continue;
    }
    const head = cells(lines[i]);
    const rows: string[][] = [];
    for (i += 2; i < lines.length && lines[i].trim().startsWith("|"); i++) rows.push(cells(lines[i]));
    i--;
    flush();
    parts.push({
      tag: "table",
      page_size: 5,
      row_height: "auto",
      header_style: { text_align: "left", background_style: "grey", bold: true },
      // The client gives a Markdown table's column about 125px and scrolls the table sideways on a phone.
      columns: head.map((h, n) => ({ name: `c${n}`, display_name: h, data_type: "lark_md", width: "125px" })),
      rows: rows.map((r) => Object.fromEntries(head.map((_, n) => [`c${n}`, r[n] ?? ""]))),
    });
  }
  if (!parts.some((p) => p.tag === "table")) return null;
  flush();
  return parts;
}

/**
 * The card as the client shows it, where the renderer here differs: HTML entities in Markdown are
 * their characters (cardText writes `:` as `&#58;`), and Markdown tables are tables (`withTables`).
 */
function decoded(card: unknown): unknown {
  if (Array.isArray(card))
    return card.flatMap((x) => {
      const d = decoded(x) as Card;
      return d && typeof d === "object" && d.tag === "markdown" ? (withTables(d) ?? [d]) : [d];
    });
  if (!card || typeof card !== "object") return card;
  const o = Object.fromEntries(Object.entries(card).map(([k, v]) => [k, decoded(v)]));
  // The static renderer only draws an input's placeholder. Show what Feishu pre-fills.
  if (o.tag === "input" && typeof o.default_value === "string" && o.default_value) o.placeholder = { tag: "plain_text", content: o.default_value };
  if (o.tag === "markdown" && typeof o.content === "string") o.content = o.content.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
  return o;
}

const cards: Record<string, Card> = files.length
  ? Object.fromEntries(files.map((f) => [basename(f).replace(/\.json$/, ""), JSON.parse(readFileSync(f, "utf8")) as Card]))
  : await samples();
const names = Object.keys(cards).filter((n) => !only || only.includes(n));
mkdirSync(out, { recursive: true });

/** Feishu's PC chat shows a card up to about 600px wide; on a phone it is the screen less the margins. */
const WIDTHS = { pc: 520, mobile: 340 } as const;
const page = (name: string, width: number) => `<!doctype html><meta charset="utf-8"><style>${css}
body { margin: 0; padding: 16px; background: ${process.env.SCHEME === "dark" ? "#1b1b1f" : "#f2f3f5"}; font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
.frame { width: ${width}px; }</style><div class="frame" id="${name}">${render(decoded(cards[name]) as Card)}</div>`;

/** The cards' charts, drawn where the renderer left room for them. */
async function drawCharts(name: string) {
  if (!JSON.stringify(cards[name]).includes('"tag":"chart"')) return;
  try {
    await tab.addScriptTag(process.env.VCHART_JS ? { path: process.env.VCHART_JS } : { url: "https://unpkg.com/@visactor/vchart@1.12.3/build/index.min.js" });
    await tab.addScriptTag({ content: hydrate() });
    await tab.waitForTimeout(1500);
  } catch (e) { console.warn(`${name}：没有取到 VChart，图表是空的（${(e as Error).message.split("\n")[0]}）`); }
}

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
const tab = await browser.newPage({ viewport: { width: 640, height: 900 }, deviceScaleFactor: 2, colorScheme: (process.env.SCHEME as "light" | "dark") ?? "light" });
if (site) {
  // The docs site's pictures: a card on the chat's grey, at the PC width (site/public/screens, <Shot src=…>).
  // With --only, just those (a card that changed; the others' pictures stay as they are).
  for (const [name, file] of Object.entries(SITE).filter(([n]) => !only || only.includes(n))) {
    await tab.setContent(page(name, WIDTHS.pc).replace("padding: 16px", "padding: 24px"));
    await drawCharts(name);
    const box = (await tab.locator(".frame").boundingBox())!;
    await tab.screenshot({ path: join(SCREENS, `${file}.png`), clip: { x: box.x - 20, y: box.y - 20, width: box.width + 40, height: box.height + 40 } });
    console.log(`${name}：${join(SCREENS, `${file}.png`)}`);
  }
  await browser.close();
  process.exit(0);
}
for (const name of names) {
  writeFileSync(join(out, `${name}.json`), JSON.stringify(cards[name], null, 2));
  for (const [kind, width] of Object.entries(WIDTHS)) {
    await tab.setContent(page(name, width));
    await drawCharts(name);
    await tab.locator(".frame").screenshot({ path: join(out, `${name}-${kind}.png`) });
  }
  console.log(`${name}：${join(out, `${name}-pc.png`)}`);
}
await browser.close();
writeFileSync(join(out, "index.html"), `<!doctype html><meta charset="utf-8"><title>omem 卡片预览</title><style>${css}
body { margin: 0; padding: 24px; background: #f2f3f5; font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
section { display: flex; gap: 24px; align-items: flex-start; margin-bottom: 32px; } h2 { font-size: 14px; color: #646a73; }</style>
${names.map((n) => `<h2>${n}</h2><section>${Object.values(WIDTHS).map((w) => `<div style="width:${w}px">${render(decoded(cards[n]) as Card)}</div>`).join("")}</section>`).join("\n")}`);
console.log(`全部：${join(out, "index.html")}`);
