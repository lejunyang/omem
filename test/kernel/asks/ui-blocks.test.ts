import { describe, expect, it } from "vitest";
import { answerAsk, describeAnswer, getAsk, listAsks, showSuggestions } from "../../../src/kernel/asks/asks.ts";
import { changeText, checkView, metricTone, metricTrend, normalizeAnswers, viewSchema, viewText, type UiField, type ViewComponent } from "../../../src/kernel/asks/ui-blocks.ts";
import { chartSpec } from "../../../src/adapters/channels/lark/cards/card-charts.ts";
import { cardImages } from "../../../src/adapters/channels/lark/cards/lark-ui.ts";
import { chartTheme } from "../../../src/kernel/charts/theme.ts";
import { buildCard } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { stageCardUi } from "../../../src/loops/flows/stages/card.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { run } from "../../../src/core/db.ts";
import { askCard, handleAskAction, viewCard } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { larkChannelInstance } from "../../../src/adapters/channels/lark/channel/instance.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

/** A conversation on `channel` with an agent run working in it. */
async function working(channel = "web") {
  const app = await testApp();
  const t = await createThread(app, { spaceId: "personal", channel, userId: "owner" });
  const runId = `r_${Math.random().toString(36).slice(2, 10)}`;
  await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values(?,?,?,?,?,?,?)", runId, "agent", "personal", "running", "t", JSON.stringify({ conversationId: t.id }), new Date().toISOString());
  const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
  return { app, thread: t, runId, ctx };
}

const plan: UiField[] = [
  { id: "plan", label: "选哪个方案", type: "pick", required: true, items: [{ id: "a", title: "方案 A：先灰度", pros: ["风险小"], cons: [] }, { id: "b", title: "方案 B：一次上线", pros: [], cons: ["回滚难"] }] },
  { id: "when", label: "哪天开始", type: "date", required: true, show_if: { field: "plan", equals: "a" } },
  { id: "notify", label: "要不要通知客服", type: "toggle", required: false },
  { id: "rules", label: "逐条确认退款规则", type: "checklist", required: true, items: [{ id: "r1", title: "7 天无理由" }, { id: "r2", title: "运费原路退回" }], choices: ["通过", "不通过"], note: true },
];

async function withWebApp(app: Awaited<ReturnType<typeof testApp>>, draw: () => Record<string, unknown> | Promise<Record<string, unknown>>) {
  Object.assign(testLarkConfig(app), { appId: "cli_test", webApp: true });
  const unregister = registerChannel(app, larkChannelInstance(app, "main"));
  try { return JSON.stringify(await draw()); } finally { unregister(); }
}

describe("component blocks", () => {
  it("answers are checked against the fields: conditions, ranges, every checklist item", () => {
    expect(() => normalizeAnswers(plan, { plan: "c" })).toThrow(/没有这个方案/);
    // The date shows only for plan a, so it is required only then.
    expect(() => normalizeAnswers(plan, { plan: "a", rules: { r1: { choice: "通过" }, r2: { choice: "通过" } } })).toThrow(/还没填：哪天开始/);
    expect(() => normalizeAnswers(plan, { plan: "b", rules: { r1: { choice: "通过" } } })).toThrow(/还没填：逐条确认退款规则/);
    expect(() => normalizeAnswers(plan, { plan: "b", rules: { r1: { choice: "也许" } } })).toThrow(/不在选项里/);
    const v = normalizeAnswers(plan, { plan: "b", when: "2026-12-01", notify: "true", rules: { r1: { choice: "通过", note: "  " }, r2: { choice: "不通过", note: "运费不退" } } });
    expect(v).toEqual({ plan: "b", notify: true, rules: { r1: { choice: "通过" }, r2: { choice: "不通过", note: "运费不退" } } });
    expect(() => normalizeAnswers([{ id: "d", label: "日期", type: "date", required: false }], { d: "12/01" })).toThrow(/日期格式/);
  });

  it("ask_user with fields: the web sends values, the agent reads them as lines and as JSON", async () => {
    const { app, thread, ctx } = await working();
    expect((await callTool(ctx, "ask_user", { question: "怎么上线？", options: ["A"], fields: plan, wait_seconds: 0 })).isError).toBe(true);
    expect((await callTool(ctx, "ask_user", { question: "怎么上线？", fields: [...plan, { id: "x", label: "x", type: "text", show_if: { field: "nope" } }], wait_seconds: 0 })).text).toMatch(/不存在的字段 nope/);
    const r = await callTool(ctx, "ask_user", { question: "怎么上线？", fields: plan, view: [{ type: "table", columns: ["规则", "现在"], rows: [["7 天无理由", "是"]] }], wait_seconds: 0 });
    expect(r.text).toMatch(/还没回答/);
    const ask = (await listAsks(app, { conversationId: thread.id }))[0];
    expect(ask.ui?.fields).toHaveLength(4);
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const bad = await server.inject({ method: "POST", url: `/api/asks/${ask.id}/answer`, payload: { value: { plan: "a" } } });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error ?? bad.body).toMatch(/还没填/);
      expect((await getAsk(app, ask.id)).status).toBe("pending");
      const page = (await server.inject({ url: `/api/ui/${ask.id}` })).json();
      expect(page).toMatchObject({ type: "ask", ask: { id: ask.id, ui: { view: [{ type: "table" }] } } });
      const ok = await server.inject({ method: "POST", url: `/api/asks/${ask.id}/answer`, payload: { value: { plan: "a", when: "2026-12-01", rules: { r1: { choice: "通过" }, r2: { choice: "不通过", note: "运费不退" } } }, text: "周一先灰度 10%" } });
      expect(ok.statusCode).toBe(200);
    } finally {
      await server.close();
    }
    const done = await getAsk(app, ask.id);
    expect(done.value).toEqual({ plan: "a", when: "2026-12-01", rules: { r1: { choice: "通过" }, r2: { choice: "不通过", note: "运费不退" } } });
    const said = describeAnswer(done);
    expect(said).toContain("- 选哪个方案：方案 A：先灰度（a）");
    expect(said).toContain("  - 运费原路退回：不通过（运费不退）");
    expect(said).toContain("补充：周一先灰度 10%");
    expect(said).toContain('结构化的值：{"plan":"a"');
    // A form already answered takes no second answer, and a plain question takes no values.
    await expect(answerAsk(app, ask.id, { value: {}, by: "owner" })).rejects.toThrow(/已经回答过/);
    // Asking for a form again in the same run replaces the one not filled in yet.
    await callTool(ctx, "ask_user", { question: "怎么上线？（第一版）", fields: plan, wait_seconds: 0 });
    await callTool(ctx, "ask_user", { question: "怎么上线？（第二版）", fields: plan, wait_seconds: 0 });
    expect((await listAsks(app, { conversationId: thread.id, status: "pending" })).map((a) => a.question)).toEqual(["怎么上线？（第二版）"]);
    await answerAsk(app, (await listAsks(app, { conversationId: thread.id, status: "pending" }))[0].id, { text: "先放着", by: "owner" });
    await callTool(ctx, "ask_user", { question: "还有别的吗？", wait_seconds: 0 });
    const plain = (await listAsks(app, { conversationId: thread.id, status: "pending" }))[0];
    await expect(answerAsk(app, plain.id, { value: { a: 1 }, by: "owner" })).rejects.toThrow(/没有要填的字段/);
  });

  it("a reply in the chat still answers a form, as text", async () => {
    const { app, thread, ctx } = await working();
    await callTool(ctx, "ask_user", { question: "怎么上线？", fields: plan, wait_seconds: 0 });
    const ask = (await listAsks(app, { conversationId: thread.id }))[0];
    const { answerFromMessage } = await import("../../../src/kernel/asks/asks.ts");
    await run(app.db, "update asks set shown_at = ? where id = ?", new Date().toISOString(), ask.id);
    await answerFromMessage(app, thread.id, "先别上线，下周再说", "owner");
    expect(await getAsk(app, ask.id)).toMatchObject({ status: "answered", answer: "先别上线，下周再说", value: null });
  });

  it("a Feishu card holds the form when it fits: fields map to card inputs, a submit is checked and answers", async () => {
    const { app, thread, ctx } = await working("lark");
    app.config.webUrl = "https://omem.example.test/";
    await callTool(ctx, "ask_user", { question: "怎么上线？", fields: plan, view: [{ type: "metric", items: [{ label: "待退款", value: 12, unit: " 单" }] }], wait_seconds: 0 });
    const ask = (await listAsks(app, { conversationId: thread.id }))[0];
    const card = JSON.stringify(await askCard(app, ask));
    expect(card).toContain("<font color='grey'>待退款</font>");
    expect(card).toContain("**12** <font color='grey'>单</font>");
    expect(card).toContain('"tag":"form"');
    for (const tag of ["select_static", "date_picker", "checker"]) expect(card).toContain(`"tag":"${tag}"`);
    expect(card).toContain('"name":"c_rules__r2"');
    expect(card).toContain("哪天开始（选哪个方案是 a 时填）");
    expect(card).toContain(`https://omem.example.test/#/ui/${ask.id}`);
    const linked = (await withWebApp(app, () => askCard(app, ask))).replaceAll(ask.id, "ask1");
    expect(linked).toContain("在网页上填写");
    expect(linked.match(/https:\/\/applink[^"]+/)?.[0]).toMatchInlineSnapshot(`"https://applink.feishu.cn/client/web_app/open?appId=cli_test&mode=sidebar&lk_target_url=https%3A%2F%2Fomem.example.test%2Flark%2F%23%2Fui%2Fask1"`);
    // A mistake keeps the card open with the reason; a good submit answers with the values.
    expect(await handleAskAction(app, "ci_none", ask.id, { name: "submit", formValue: { f_plan: "a", c_rules__r1: "通过" } }, "owner")).toEqual({ toast: "还没填：哪天开始、逐条确认退款规则" });
    expect((await getAsk(app, ask.id)).status).toBe("pending");
    const r = await handleAskAction(app, "ci_none", ask.id, { name: "submit", formValue: { f_plan: "a", f_when: "2026-12-01 +0800", f_notify: true, c_rules__r1: "通过", c_rules__r2: "不通过", n_rules__r2: "运费不退", text: "周一灰度" } }, "owner");
    expect(r.toast).toBe("已回答");
    expect(await getAsk(app, ask.id)).toMatchObject({ status: "answered", value: { plan: "a", when: "2026-12-01", notify: true, rules: { r1: { choice: "通过" }, r2: { choice: "不通过", note: "运费不退" } } } });
  });

  it("a form too big for a card is only a link to its page", async () => {
    const { app, thread, ctx } = await working("lark");
    app.config.webUrl = "https://omem.example.test/";
    const items = Array.from({ length: 20 }, (_, i) => ({ id: `r${i}`, title: `规则 ${i}` }));
    await callTool(ctx, "ask_user", { question: "逐条确认", fields: [{ id: "rules", label: "逐条确认退款规则", type: "checklist", required: true, items }], wait_seconds: 0 });
    const ask = (await listAsks(app, { conversationId: thread.id }))[0];
    const card = JSON.stringify(await askCard(app, ask));
    expect(card).not.toContain('"tag":"form"');
    expect(card).not.toContain("逐条确认退款规则（必填）");
    expect(card).toContain(`https://omem.example.test/#/ui/${ask.id}`);
    const linked = (await withWebApp(app, () => askCard(app, ask))).replaceAll(ask.id, "ask1");
    expect(linked).toContain("打开填写");
    expect(linked.match(/https:\/\/applink[^"]+/)?.[0]).toMatchInlineSnapshot(`"https://applink.feishu.cn/client/web_app/open?appId=cli_test&mode=sidebar&lk_target_url=https%3A%2F%2Fomem.example.test%2Flark%2F%23%2Fui%2Fask1"`);
  });

  it("links a view that needs the web app from its Feishu card", async () => {
    const app = await testApp();
    app.config.webUrl = "https://omem.example.test";
    try {
      const linked = await withWebApp(app, () => viewCard(app, { id: "view1", title: "展示", components: [{ type: "page", id: "pg1", title: "方案对比" }] }));
      expect(linked).toContain("打开交互页");
      expect(linked.match(/https:\/\/applink[^"]+/)?.[0]).toMatchInlineSnapshot(`"https://applink.feishu.cn/client/web_app/open?appId=cli_test&mode=sidebar&lk_target_url=https%3A%2F%2Fomem.example.test%2Flark%2F%23%2Fui%2Fview1"`);
    } finally { app.db.close(); }
  });

  it("show puts components under the reply: the web lists them, Feishu gets text and a link once the reply is out", async () => {
    const web = await working();
    expect((await callTool(web.ctx, "show", { components: [{ type: "chart", title: "退款", kind: "line", labels: ["周一", "周二"], series: [{ name: "单数", values: [1] }] }] })).text).toMatch(/要一样多/);
    expect((await callTool(web.ctx, "show", { title: "本周退款", components: [{ type: "chart", title: "退款", labels: ["周一", "周二"], series: [{ name: "单数", values: [3, 5] }] }] })).text).toMatch(/已放在这一轮回答的下面/);
    const server = await startServer(web.app, { port: 0, quiet: true });
    try {
      const listed = (await server.inject({ url: `/api/ui/views?conversation=${web.thread.id}` })).json();
      expect(listed).toMatchObject([{ runId: web.runId, title: "本周退款", components: [{ type: "chart", kind: "bar" }] }]);
      expect((await server.inject({ url: `/api/ui/${listed[0].id}` })).json()).toMatchObject({ type: "view", view: { title: "本周退款" } });
      // A view drawn for a member opens for them and for the owner, not for another member.
      await createUser(web.app, { id: "m1", name: "小王" });
      await createUser(web.app, { id: "m2", name: "小李" });
      await run(web.app.db, "insert into ui_views(id, run_id, conversation_id, user_id, title, components, created_at) values ('uv-m1', null, null, 'm1', '小王的表', '[]', '2026-11-19T00:00:00Z')");
      const as = async (u: string) => ({ authorization: `Bearer ${await createApiToken(web.app, u, "test")}` });
      expect((await server.inject({ url: "/api/ui/uv-m1", headers: await as("m1") })).statusCode).toBe(200);
      expect((await server.inject({ url: "/api/ui/uv-m1" })).json()).toMatchObject({ type: "view", view: { title: "小王的表" } });
      const denied = await server.inject({ url: "/api/ui/uv-m1", headers: await as("m2") });
      expect(denied.statusCode).toBe(404);
      expect(denied.json().error ?? denied.body).toMatch(/没有查看那次对话的权限/);
    } finally {
      await server.close();
    }
    await showSuggestions(web.app, web.runId);
    expect(await threadMessages(web.app, web.thread.id)).toHaveLength(0);

    const lark = await working("lark");
    lark.app.config.webUrl = "https://omem.example.test";
    Object.assign(testLarkConfig(lark.app), { appId: "cli_test", webApp: true });
    await callTool(lark.ctx, "show", { title: "对比", components: [{ type: "table", columns: ["方案", "风险"], rows: [["A", "低"], ["B", "高|中"]] }] });
    await showSuggestions(lark.app, lark.runId);
    await showSuggestions(lark.app, lark.runId);
    const sent = await threadMessages(lark.app, lark.thread.id);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("| B | 高\\|中 |");
    expect(sent[0].text).toMatch(/\[在网页上查看\]\(https:\/\/omem\.example\.test\/#\/ui\/uv/);
  });

  it("a Feishu card draws tables and charts with its own elements", async () => {
    const app = await testApp();
    app.config.webUrl = "https://omem.example.test";
    const card = await viewCard(app, { id: "uv1", title: "退款", components: [
      { type: "table", title: "两种方式", columns: ["方式", "影响订单"], rows: [["灰度", 48], ["一次上线", "482"]] },
      { type: "chart", title: "每天", kind: "bar", labels: ["周一", "周二"], series: [{ name: "上周", values: [3, 4] }, { name: "本周", values: [5, 6] }] },
      { type: "chart", title: "原因", kind: "pie", labels: ["质量", "其他"], series: [{ name: "单", values: [7, 3] }] },
      { type: "metric", items: [{ label: "退款单", value: 482 }] },
    ] });
    const els = (card.body as { elements: Record<string, any>[] }).elements;
    const tableEl = els.find((e) => e.tag === "table")!;
    expect(tableEl.columns).toEqual([{ name: "c0", display_name: "方式", data_type: "text" }, { name: "c1", display_name: "影响订单", data_type: "number", horizontal_align: "right", format: { precision: 0, separator: true } }]);
    expect(tableEl.rows).toEqual([{ c0: "灰度", c1: 48 }, { c0: "一次上线", c1: 482 }]);
    expect(tableEl.header_style).toMatchObject({ bold: true, background_style: "grey" });
    const [bar, pie] = els.filter((e) => e.tag === "chart");
    expect(bar.chart_spec).toMatchObject({ type: "bar", xField: ["x", "s"], yField: "v", seriesField: "s", color: chartTheme("lark").series.slice(0, 2) });
    expect(bar.chart_spec.data.values).toContainEqual({ x: "周二", s: "本周", v: 6 });
    expect(pie.chart_spec).toMatchObject({ type: "pie", valueField: "value", categoryField: "type", data: { values: [{ type: "质量 70%", value: 7 }, { type: "其他 30%", value: 3 }] } });
    // A metric is a tile: its label and figure as their own lines on a grey surface.
    const tile = els.find((e) => e.tag === "column_set")!.columns[0];
    expect(tile.background_style).toBe("grey-50");
    expect(tile.elements.map((e: { content: string }) => e.content)).toEqual(["<font color='grey'>退款单</font>", "**482**"]);
    expect(card.config).toMatchObject({ summary: { content: "退款：退款单 482" } });
    // Everything is drawn on the card: no link to a web page that shows nothing more.
    expect(JSON.stringify(els)).not.toContain("https://omem.example.test/#/ui/uv1");
  });

  it("a card's chart follows the theme set for messages, or the one the chart asks for", async () => {
    const app = await testApp(), theme = chartTheme("lark");
    const chart = async (more: object) => ((await viewCard(app, { id: "uv9", title: "退款", components: viewSchema.parse([{ type: "chart", title: "退款排行", kind: "hbar", labels: ["尺码", "质量"], series: [{ name: "单", values: [120, 80] }], goal: 100, ...more }]) })).body as { elements: Record<string, any>[] }).elements;
    const spec = (await chart({})).find((e) => e.tag === "chart")!.chart_spec;
    expect(spec).toMatchObject({ type: "bar", direction: "horizontal", barMaxWidth: 12, color: [theme.series[0]], bar: { style: { cornerRadius: [0, 3, 3, 0] } } });
    expect(spec.markLine[0]).toMatchObject({ x: 100, line: { style: { lineDash: [6, 4] } } });
    // The dashed line is explained beside the title, not over the bars.
    expect(JSON.stringify(await chart({}))).toContain("虚线是目标 100");
    expect((await chart({ style: "press", color: "绿" })).find((e) => e.tag === "chart")!.chart_spec).toMatchObject({ color: [chartTheme("press", "green").series[0]], bar: { style: { cornerRadius: 0 } } });
    app.config.answers.charts = { document: "press", message: "soft", color: "teal" };
    expect((await chart({})).find((e) => e.tag === "chart")!.chart_spec.color).toEqual([chartTheme("soft", "teal").series[0]]);
    // A label without a figure is sent as null, which VChart leaves open; it is not a 0.
    const gap = viewSchema.parse([{ type: "chart", title: "每天的退款单", kind: "line", labels: ["周一", "周二"], series: [{ name: "退款", values: [30, null] }] }]);
    expect((chartSpec(gap[0] as never) as Record<string, any>).data.values).toEqual([{ x: "周一", s: "退款", v: 30 }, { x: "周二", s: "退款", v: null }]);
    const pie = chartSpec({ type: "chart", title: "原因", kind: "pie", labels: ["质量", "其他"], series: [{ name: "单", values: [7, 3] }] }) as Record<string, any>;
    expect(pie.color.slice(0, 6)).toEqual(theme.series);
  });

  it("a chart may point out events, points and phases; ones that are not on it are refused", () => {
    const chart = (more: object) => viewSchema.parse([{ type: "chart", title: "日访问", kind: "line", labels: ["2026-03-01", "2026-03-02", "2026-03-03"], series: [{ name: "旧页面", values: [30, 41, 12] }], ...more }]);
    const marked = chart({ marks: [{ at: "2026-03-02", text: "全量上线" }, { at: "2026-03-02", series: "旧页面", text: "最高" }], phases: [{ from: "2026-03-01", to: "2026-03-02", text: "灰度" }], partial: "截至 12:00" });
    expect(() => checkView(marked)).not.toThrow();
    expect(viewText(marked)).toContain("- 标注：2026-03-02 全量上线；2026-03-02 旧页面最高。2026-03-01–2026-03-02 灰度。2026-03-03 截至 12:00");
    expect(() => checkView(chart({ marks: [{ at: "2026-03-09", text: "公告" }] }))).toThrow(/labels 里没有这一项/);
    expect(() => checkView(chart({ marks: [{ at: "2026-03-02", series: "新页面", text: "反超" }] }))).toThrow(/没有这一组/);
    expect(() => checkView(chart({ phases: [{ from: "2026-03-03", to: "2026-03-01", text: "灰度" }] }))).toThrow(/起止反了/);
    expect(() => checkView(chart({ kind: "pie", marks: [{ at: "2026-03-02", text: "公告" }] }))).toThrow(/不能带 marks/);
    expect(() => checkView(chart({ color: "彩虹" }))).toThrow(/主题色/);
    expect(() => checkView(chart({ kind: "funnel", series: [{ name: "人", values: [30, null, 12] }] }))).toThrow(/每一步都要有数/);
  });

  it("a chart may emphasise one of its labels; one that is not a label is refused", async () => {
    const chart = (highlight: string): ViewComponent => ({ type: "chart", title: "每天的退款单", kind: "line", labels: ["周一", "周二", "周三"], series: [{ name: "退款", values: [30, 41, 38] }], highlight });
    expect(() => checkView([chart("周二")])).not.toThrow();
    expect(() => checkView([chart("周四")])).toThrow(/不在 labels 里/);
    expect(viewText([chart("周二")])).toContain("- **周二**：41");
    // Views shown before the field existed still pass.
    expect(() => checkView([{ type: "chart", title: "旧图", kind: "bar", labels: ["a"], series: [{ name: "x", values: [1] }] }])).not.toThrow();
  });

  it("a metric's change reads its direction and whether that way is good", () => {
    expect(metricTrend({ change: "+6.2%" })).toBe("up");
    expect(metricTrend({ change: "+0.3pct" })).toBe("up");
    expect(metricTrend({ change: "+0.0%" })).toBe("flat");
    expect(metricTrend({ change: "−12 单" })).toBe("down");
    expect(metricTrend({ change: "比上周少 3" })).toBeNull();
    expect(metricTrend({ change: "比上周少 3", trend: "down" })).toBe("down");
    expect(metricTone({ change: "+5%" })).toBe("good");
    expect(metricTone({ change: "+5%", good: "down" })).toBe("bad");
    expect(metricTone({ change: "-5%", good: "down" })).toBe("good");
    expect(metricTone({ change: "+5%", good: "none" })).toBe("neutral");
    expect(changeText({ change: "+5%" })).toBe("↑ +5%");
    expect(changeText({ change: "↓ 3" })).toBe("↓ 3");
  });

  it("a Feishu card draws tiles, callouts and options with the card's own surfaces", async () => {
    const app = await testApp();
    const view = [
      { type: "callout", tone: "warning", title: "退款率比上周高", text: "主要是尺码问题。" },
      { type: "metric", title: "本周", items: [{ label: "退款率", value: "4.8", unit: "%", change: "+0.6pct", good: "down", note: "较上周" }, { label: "退款单", value: 482 }, { label: "人工介入", value: 31 }, { label: "平均时长", value: "2.1", unit: "天", change: "-0.4", good: "down" }], note: "口径：已支付订单" },
      { type: "compare", items: [{ id: "a", title: "灰度", summary: "先 10%", pros: ["稳"], cons: [] }, { id: "b", title: "全量", pros: [], cons: ["回滚难"] }] },
      { type: "chart", title: "退款排行", kind: "hbar", labels: ["尺码", "质量", "物流"], series: [{ name: "单", values: [120, 80, 30] }], goal: 100 },
      { type: "chart", title: "每天", kind: "area", labels: ["周一", "周二"], series: [{ name: "退款", values: [3, 4] }, { name: "换货", values: [1, 2] }], stack: true },
    ] as ViewComponent[];
    const card = await viewCard(app, { id: "uv2", title: "退款周报", components: view });
    expect(card.header).toMatchObject({ template: "orange" });
    const els = (card.body as { elements: Record<string, any>[] }).elements;
    const box = els.find((e) => e.tag === "interactive_container")!;
    expect(box).toMatchObject({ background_style: "grey-50", behaviors: [] });
    expect(box.elements[0].icon).toMatchObject({ tag: "standard_icon", token: "warning_filled" });
    const rows = els.filter((e) => e.tag === "column_set");
    // Four tiles go two by two; an increase in something that should fall is red, with its arrow.
    expect(rows[0].columns).toHaveLength(2);
    expect(rows[1].columns).toHaveLength(2);
    const rate = JSON.stringify(rows[0].columns[0]);
    expect(rate).toContain("<font color='red'>↑ +0.6pct</font>");
    expect(JSON.stringify(rows[1].columns[1])).toContain("<font color='green'>↓ -0.4</font>");
    expect(JSON.stringify(els)).toContain("口径：已支付订单");
    expect(JSON.stringify(rows[2])).toContain("<font color='red'>－</font> 回滚难");
    const [hbar, area] = els.filter((e) => e.tag === "chart").map((e) => e.chart_spec);
    expect(hbar).toMatchObject({ type: "bar", direction: "horizontal", xField: "v", yField: "x", bar: { style: { cornerRadius: [0, 3, 3, 0] } } });
    expect(hbar.markLine[0]).toMatchObject({ x: 100 });
    expect(area).toMatchObject({ type: "area", stack: true, seriesField: "s" });
  });

  it("lists, fields, folds and images: checked, drawn with the card's own elements and read as text", async () => {
    const app = await testApp();
    const view = viewSchema.parse([
      { type: "fields", items: [{ label: "分支", value: "feat/line-refund" }, { label: "轮次", value: "第 3 轮" }] },
      { type: "list", title: "检查结果", items: [{ title: "灰度开关默认关闭", tag: "通过", tone: "success" }, { title: "对账没覆盖按行退款", tag: "要注意", tone: "warning", text: "先改对账脚本" }, { title: "验收录屏", url: "https://example.com/v.mp4" }] },
      { type: "fold", title: "完整检查记录", text: "1. 接口兼容：通过" },
      { type: "image", url: "https://example.com/shot.png", caption: "预发页面" },
    ]) as ViewComponent[];
    // Only web addresses: an agent's text never becomes another kind of link.
    expect(() => viewSchema.parse([{ type: "image", url: "javascript:alert(1)" }])).toThrow();
    expect(() => viewSchema.parse([{ type: "list", items: [{ title: "x", url: "file:///etc/passwd" }] }])).toThrow();
    const els = ((await viewCard(app, { id: "uv3", title: "上线前检查", components: view })).body as { elements: Record<string, any>[] }).elements;
    const json = JSON.stringify(els);
    expect(els[0]).toMatchObject({ tag: "column_set", background_style: "grey-50" });
    expect(json).toContain("<text_tag color='orange'>要注意</text_tag> **对账没覆盖按行退款**");
    expect(json).toContain("<font color='grey'>先改对账脚本</font>");
    expect(json).toContain("**[验收录屏](https://example.com/v.mp4)**");
    expect(els.find((e) => e.tag === "collapsible_panel")).toMatchObject({ expanded: false });
    // Not uploaded (no img_key): says so, and a web address others can open stays a link; never a broken image.
    expect(json).not.toContain("\"tag\":\"img\"");
    expect(json).toContain("图片没传上来");
    expect(json).toContain("[预发页面](https://example.com/shot.png)");
    const text = viewText(view);
    expect(text).toContain("分支：feat/line-refund");
    expect(text).toContain("- [要注意] 对账没覆盖按行退款：先改对账脚本");
    expect(text).toContain("**完整检查记录**");
  });

  it("a card with a state tag keeps a plain header, the tag carries the colour", () => {
    const card = buildCard({ title: "「验证」", subtitle: "项目 A 缺陷", tag: { text: "卡住了", tone: "danger" }, blocks: [{ markdown: "x" }] });
    expect(card.header).toMatchObject({ template: "default", text_tag_list: [{ tag: "text_tag", text: { content: "卡住了" }, color: "red" }] });
    expect(buildCard({ title: "需要你回答", blocks: [] }).header).toMatchObject({ template: "blue" });
  });

  it("a flow stage's card: the stage as title, its state a tag, what is asked set off, long evidence folded", () => {
    const ui = stageCardUi({ title: "「验证」卡住了", itemTitle: "项目 A 缺陷", flowUrl: "https://omem.example.test/#/items/i1/flow", discussUrl: "https://omem.example.test/#/ask", textAction: "按这句话处理",
      sections: [{ label: "现在", text: "提交接口超时" }, { label: "卡点", text: "需要本人决定范围" }, { label: "依据", text: "记录。".repeat(200) }] });
    expect(ui.head).toEqual({ title: "「验证」", subtitle: "项目 A 缺陷", tag: { text: "卡住了", tone: "danger" } });
    expect(ui.body).toBe("");
    expect(ui.view!.map((c) => c.type)).toEqual(["markdown", "callout", "fold"]);
    expect(ui.links!.map((l) => l.text)).toEqual(["事项流程页", "在对话里讨论"]);
  });

  it("never fetches this machine's own addresses for a card's picture", async () => {
    const fetched: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (u: URL) => { fetched.push(String(u)); return new Response("x", { headers: { "content-type": "text/plain" } }); }) as typeof fetch;
    try {
      const keys = await cardImages([{ type: "image", url: "http://127.0.0.1:4317/api/me" }, { type: "image", url: "http://localhost/x.png" }, { type: "image", url: "http://[::1]/x.png" }, { type: "image", url: "https://example.com/x.png" }]);
      expect([...keys.values()].some((k) => "key" in k)).toBe(false);
      expect(keys.get("http://127.0.0.1:4317/api/me")).toEqual({ error: "地址只有生成它的那台机器能打开" });
      expect(keys.get("https://example.com/x.png")).toEqual({ error: "地址打开的不是图片" });
      expect(fetched).toEqual(["https://example.com/x.png"]);
    } finally {
      globalThis.fetch = real;
    }
  });

  it("views read as text where they cannot be drawn", () => {
    const text = viewText([
      { type: "heading", text: "退款进度" },
      { type: "chart", title: "占比", kind: "pie", labels: ["已退", "未退"], series: [{ name: "单", values: [3, 1] }, { name: "忽略", values: [0, 0] }] },
      { type: "compare", items: [{ id: "a", title: "灰度", summary: "先 10%", pros: ["稳"], cons: [] }, { id: "b", title: "全量", pros: [], cons: ["回滚难"] }] },
      { type: "timeline", items: [{ time: "11-08", title: "上线" }] },
    ]);
    expect(text).toContain("**退款进度**");
    expect(text).toContain("- 已退：3");
    expect(text).not.toContain("忽略");
    expect(text).toContain("  - 代价：回滚难");
    expect(text).toContain("- 11-08 上线");
  });
});
