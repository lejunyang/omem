import { describe, expect, it, vi } from "vitest";
import { answerAsk, createAsk, getAsk, listAsks, registerAskHandler, settleAsks, showSuggestions, isAwaited } from "../../../src/kernel/asks/asks.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { ANSWER_WAIT_MS, handleAskAction, askCard } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { rested, testApp, until } from "../../helpers.ts";
import { addTask, ownerQuestionText } from "../../../src/loops/coding/tasks/code-tasks.ts";

/** A conversation with an agent run working in it (no real agent: the row is enough for asks). */
async function working(status = "running") {
  const app = await testApp();
  const t = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
  const runId = `r_${Math.random().toString(36).slice(2, 10)}`;
  await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values(?,?,?,?,?,?,?)", runId, "agent", "personal", status, "t", JSON.stringify({ conversationId: t.id }), new Date().toISOString());
  const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
  return { app, thread: t, runId, ctx };
}
const turns = async (app: Awaited<ReturnType<typeof testApp>>, conv: string) => (await all<{ input: string }>(app.db, "select input from runs where kind = 'ask'")).filter((r) => JSON.parse(r.input).conversationId === conv);

describe("asking the owner", () => {
  it("shows the coding decision and buttons before folded technical history in Feishu", async () => {
    const { app, thread, runId } = await working("done");
    try {
      const task = await addTask(app, runId, { title: "旧订单的退款口径", kind: "fix", state: "owner", question: "旧订单沿用旧口径，还是也按新口径？", doneWhen: "按选择覆盖旧订单。" }, "review-lead");
      const history = "具体技术调查与多次修复记录。".repeat(900);
      const ask = await createAsk(app, { runId, conversationId: thread.id, userId: "owner", question: await ownerQuestionText(app, task) + "\n" + history, options: [{ label: "旧口径" }, { label: "新口径" }], context: { handler: "code-task", workId: runId, seq: task.seq } });
      const card = await askCard(app, ask);
      const elements = (card.body as { elements: any[] }).elements;
      const visible = elements.filter((e) => e.tag === "markdown").map((e) => e.content).join("\n");
      expect(visible).toContain(task.question);
      expect(visible.length).toBeLessThan(1600);
      expect(visible).not.toContain(history);
      const fold = elements.find((e) => e.tag === "collapsible_panel");
      expect(fold.expanded).toBe(false);
      expect(fold.elements[0].content).toContain(history);
      expect(JSON.stringify(elements.find((e) => e.tag === "form"))).toContain("opt_1");
    } finally { app.db.close(); }
  });
  it("an agent waiting gets a plain reply in the chat as the answer, and that reply starts no turn", async () => {
    const { app, thread, ctx } = await working();
    const call = callTool(ctx, "ask_user", { question: "发布改到周四还是周五？", options: ["周四", "周五"], wait_seconds: 5 });
    const ask = (await until(async () => (await listAsks(app, { conversationId: thread.id }))[0]))!;
    expect(ask).toMatchObject({ kind: "question", status: "pending", options: [{ label: "周四" }, { label: "周五" }] });
    await until(() => isAwaited(ask.id));
    const r = await receive(app, { userId: "owner", conversationId: thread.id, text: "周五吧，周四有评审" });
    expect(r.runId).toBeNull();
    expect((await call).text).toContain("周五吧，周四有评审");
    expect(await getAsk(app, ask.id)).toMatchObject({ status: "answered", consumed: true });
    expect(await turns(app, thread.id)).toHaveLength(0);
    expect((await threadMessages(app, thread.id)).at(-1)).toMatchObject({ role: "user", text: "周五吧，周四有评审" });
  });

  it("a number picks an option; an answer nobody waited for arrives as a message once the run has ended", async () => {
    const { app, thread, ctx, runId } = await working();
    const first = await callTool(ctx, "ask_user", { question: "选哪个方案？", options: ["A", "B"], wait_seconds: 0 });
    expect(first.text).toMatch(/wait_answer/);
    const ask = (await listAsks(app, { conversationId: thread.id }))[0];
    // While the run still works, the answer waits for it (wait_answer would get it).
    await answerAsk(app, ask.id, { choice: 1, by: "owner" });
    expect(await turns(app, thread.id)).toHaveLength(0);
    expect((await callTool(ctx, "wait_answer", { ask_id: ask.id, wait_seconds: 1 })).text).toContain("B");
    // Not consumed this time: settled when the run ends, it comes to the conversation.
    const again = await createAsk(app, { userId: "owner", runId, question: "要通知发布群吗？", options: [{ label: "要" }, { label: "不要" }] });
    await run(app.db, "update runs set status = 'done' where id = ?", runId);
    expect((await receive(app, { userId: "owner", conversationId: thread.id, text: "2" })).runId).toBeNull();
    expect(await getAsk(app, again.id)).toMatchObject({ status: "answered", answer: "不要" });
    expect((await turns(app, thread.id)).map((r) => JSON.parse(r.input).messageIds?.length ?? 1)).toHaveLength(1);
    expect((await threadMessages(app, thread.id)).some((m) => m.text.startsWith("[回答]") && m.text.includes("不要"))).toBe(true);
    await settleAsks(app, runId);
  });

  it("回答送到一半运行也在收尾，普通提问只续一轮对话", async () => {
    const { app, thread, runId } = await working("done");
    try {
      const ask = await createAsk(app, { userId: "owner", runId, conversationId: thread.id, question: "哪个方案？" });
      app.events.once("outlet-close", () => settleAsks(app, runId));
      await answerAsk(app, ask.id, { text: "方案 A", by: "owner" });
      expect(await threadMessages(app, thread.id)).toHaveLength(1);
      expect(await turns(app, thread.id)).toHaveLength(1);
    } finally { app.db.close(); }
  });

  it("卡片回答已保存，宿主稍后处理时，运行收尾不会把回答再发进对话", async () => {
    const { app, thread, runId } = await working("done");
    const handled: string[] = [];
    registerAskHandler("test-deferred", async (_app, a) => void handled.push(a.id));
    const ask = await createAsk(app, { userId: "owner", runId, conversationId: thread.id, question: "要继续吗？", options: [{ label: "继续" }], context: { handler: "test-deferred" } });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await answerAsk(app, ask.id, { choice: 0, by: "owner", deferEffects: true });
      await settleAsks(app, runId);
      await vi.advanceTimersByTimeAsync(50);
      await rested();
      expect(handled).toEqual([ask.id]);
      expect(await turns(app, thread.id)).toEqual([]);
      expect(await threadMessages(app, thread.id)).toEqual([]);
    } finally {
      vi.useRealTimers();
      app.db.close();
    }
  });

  it("a question the host acts on is not answered by whatever the owner says next in the chat", async () => {
    const { app, thread, runId } = await working("done");
    const { registerAskHandler } = await import("../../../src/kernel/asks/asks.ts");
    const handled: string[] = [];
    registerAskHandler("test-hosted", async (_app, a) => void handled.push(a.answer ?? ""));
    const ask = await createAsk(app, { userId: "owner", runId, conversationId: thread.id, question: "评审结束，怎么办？", options: [{ label: "按评审修改" }, { label: "先不改" }], context: { handler: "test-hosted" } });
    // Meant for the assistant: a turn of its own, the card stays open.
    expect((await receive(app, { userId: "owner", conversationId: thread.id, text: "现在有权限了吗，刚刚绑定了机器人" })).runId).toBeTruthy();
    expect((await getAsk(app, ask.id)).status).toBe("pending");
    expect(handled).toEqual([]);
    // Starting with an option (and what to add) is the answer.
    expect((await receive(app, { userId: "owner", conversationId: thread.id, text: "按评审修改，另外把空态也改了" })).runId).toBeNull();
    expect(await getAsk(app, ask.id)).toMatchObject({ status: "answered", choice: 0 });
    expect(handled).toEqual(["按评审修改：另外把空态也改了"]);
  });

  it("suggested next steps show under the reply; a click says its message, a new message lets them lapse", async () => {
    const { app, thread, ctx, runId } = await working();
    const r = await callTool(ctx, "suggest_next", { options: [{ label: "按 A 改", message: "按方案 A 改，改完跑测试" }, "先不改"] });
    expect(r.isError).toBeFalsy();
    const [s] = await listAsks(app, { conversationId: thread.id });
    expect(s).toMatchObject({ kind: "suggestion", shownAt: null, allowText: false });
    await run(app.db, "update runs set status = 'done' where id = ?", runId);
    await showSuggestions(app, runId);
    expect((await getAsk(app, s.id)).shownAt).not.toBeNull();
    await answerAsk(app, s.id, { choice: 0, by: "owner" });
    expect((await threadMessages(app, thread.id)).at(-1)).toMatchObject({ role: "user", text: "按方案 A 改，改完跑测试" });
    expect(await turns(app, thread.id)).toHaveLength(1);
    // Newer suggestions replace older ones; typing something else lets them lapse.
    const next = await createAsk(app, { userId: "owner", runId, kind: "suggestion", question: "", options: [{ label: "继续" }] });
    await showSuggestions(app, runId);
    await receive(app, { userId: "owner", conversationId: thread.id, text: "换个话题：周报写了吗" });
    expect((await getAsk(app, next.id)).status).toBe("cancelled");
  });

  it("a suggestion card takes the owner's own words: alone, or after a picked step", async () => {
    const { app, thread, runId } = await working("done");
    const a = await createAsk(app, { userId: "owner", runId, conversationId: thread.id, kind: "suggestion", question: "", options: [{ label: "核对上线准备", message: "帮我核对上线准备" }] });
    const card = JSON.stringify(await askCard(app, a));
    expect(card).toContain("按我写的做");
    expect(card).toContain("\"tag\":\"input\"");
    await handleAskAction(app, "ci", a.id, { name: "opt_0", formValue: { text: "重点看 M2 合并" } }, "owner");
    expect((await threadMessages(app, thread.id)).at(-1)).toMatchObject({ role: "user", text: "帮我核对上线准备\n重点看 M2 合并" });
    const b = await createAsk(app, { userId: "owner", runId, conversationId: thread.id, kind: "suggestion", question: "", options: [{ label: "核对上线准备" }] });
    expect((await handleAskAction(app, "ci", b.id, { name: "answer", formValue: { text: "先把会议纪要发到项目群" } }, "owner")).toast).toBe("收到，接着做");
    expect((await threadMessages(app, thread.id)).at(-1)).toMatchObject({ role: "user", text: "先把会议纪要发到项目群" });
  });

  it("holds a listed tool for approval; approved it runs in the original context, refused the reason goes back", async () => {
    const { app, ctx } = await working();
    app.config.approvals = { tools: ["upsert_item"], waitSeconds: 0 };
    const held = await callTool(ctx, "upsert_item", { title: "交报销单", kind: "todo" });
    expect(held.text).toMatch(/需要本人批准/);
    expect((await one<{ n: number }>(app.db, "select count(*) n from items"))?.n).toBe(0);
    const ask = (await listAsks(app, { status: "pending" }))[0];
    expect(ask).toMatchObject({ kind: "approval", tool: "upsert_item" });
    const done = await answerAsk(app, ask.id, { approved: true, text: "可以", by: "owner" });
    expect(done.result).toMatch(/交报销单|已/);
    expect((await one<{ n: number }>(app.db, "select count(*) n from items"))?.n).toBe(1);
    await callTool(ctx, "upsert_item", { title: "删掉旧事项", kind: "todo" });
    const second = (await listAsks(app, { status: "pending" }))[0];
    await answerAsk(app, second.id, { approved: false, text: "先别动，等我看过", by: "owner" });
    expect((await callTool(ctx, "wait_answer", { ask_id: second.id, wait_seconds: 1 })).text).toMatch(/拒绝.*先别动，等我看过/);
    // The owner's own calls are never held.
    const owner = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "user" })))!;
    expect((await callTool(owner, "upsert_item", { title: "本人自己建的", kind: "todo" })).text).not.toMatch(/批准/);
  });

  it("report runs without an ask and reports once; shadow and approved calls do not report", async () => {
    const { app, ctx } = await working();
    try {
      app.config.approvals.report = ["upsert_item"];
      // A background run: it says why the owner would want the item (items/auto.ts).
      const result = await callTool(ctx, "upsert_item", { title: "核对退款金额", kind: "todo", why: "本人近况里的退款改造", follow: "金额核对完、差异有结论算完" });
      expect(result.isError).toBe(false);
      expect(await listAsks(app)).toHaveLength(0);
      const notices = await all<{ title: string; body: string; context: string }>(app.db, "select title,body,context from notifications");
      expect(notices).toHaveLength(1);
      expect(notices[0].title).toContain("upsert_item"); expect(notices[0].body).toContain("结果：");
      expect(JSON.parse(notices[0].context)).toMatchObject({ urgency: "later", held: 1 });
      await callTool({ ...ctx, shadow: { parentRunId: null } }, "upsert_item", { title: "对比", kind: "todo" });
      await callTool({ ...ctx, approved: true }, "upsert_item", { title: "已经批准", kind: "todo" });
      expect(await all(app.db, "select id from notifications")).toHaveLength(1);
    } finally { app.db.close(); }
  });

  it("consecutive answerAsk approvals offer promotion once; the first choice moves it to report", async () => {
    const { app, ctx } = await working();
    try {
      app.config.approvals = { tools: ["upsert_item"], report: [], promoteAfter: 2, waitSeconds: 0 };
      for (let i = 0; i < 3; i++) {
        const held = await callTool(ctx, "upsert_item", { title: `核对 ${i}`, kind: "todo" });
        expect(held.text).toContain("需要本人批准");
        const ask = (await listAsks(app, { status: "pending" })).find((a) => a.kind === "approval")!;
        await answerAsk(app, ask.id, { approved: true, by: "owner" });
        // Promotion is scheduled by the approval executor's dynamic import.
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const promotions = (await listAsks(app)).filter((a) => a.question.includes("直接做、做完告诉你"));
      expect(promotions).toHaveLength(1);
      expect(promotions[0].options[0].label).toBe("直接做，做完告诉我");
      await answerAsk(app, promotions[0].id, { choice: 0, by: "owner" });
      expect(app.config.approvals.tools).toEqual([]); expect(app.config.approvals.report).toEqual(["upsert_item"]);
    } finally { app.db.close(); }
  });

  it("notify accepts later through the tool and holds its result", async () => {
    const { app, ctx } = await working();
    try {
      expect((await callTool(ctx, "notify", { title: "查询已完成", body: "已查清退款口径", urgency: "later" })).isError).toBe(false);
      expect(JSON.parse((await one<{ context: string }>(app.db, "select context from notifications"))!.context)).toMatchObject({ urgency: "later", held: 1 });
    } finally { app.db.close(); }
  });

  it("notify names the items, rules and runs an agent wrote by id, and leaves ids of nothing alone", async () => {
    const { app, ctx } = await working();
    try {
      const earlier = "r0abcdefgh0123456789";
      await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values(?,?,?,?,?,?,?)", earlier, "agent", "personal", "done", "小王问退款口径那次", "{}", new Date().toISOString());
      const { upsertItem } = await import("../../../src/context/items/store.ts");
      const { saveRule } = await import("../../../src/loops/rules/store.ts");
      const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "退款改造验收" }, "user");
      const rule = await saveRule(app, { name: "合同到期提醒", description: "合同到期提醒", enabled: true, trigger: { event: "message" }, conditions: null, judge: "ai", actions: [{ type: "notify" }] });
      const ghost = "i0abcdefgh0123456789";
      const body = `建议把「合同到期提醒」（${rule.id}）加一个分支，再给事项 ${item.id} 开一个关注。依据是 ${earlier} 和 ${ghost}。[原话](msg:msg0abcdefgh0123456789) [规则页](#/rules?id=${rule.id})`;
      expect((await callTool(ctx, "notify", { title: `关于 ${item.id}`, body })).isError).toBe(false);
      const n = (await one<{ title: string; body: string }>(app.db, "select title, body from notifications"))!;
      expect(n.title).toBe("关于 退款改造验收");
      expect(n.body).toBe(`建议把[合同到期提醒](#/rules?id=${rule.id})加一个分支，再给事项 [退款改造验收](#/items/${item.id}) 开一个关注。依据是 [小王问退款口径那次](#/runs/${earlier}) 和 ${ghost}。[原话](msg:msg0abcdefgh0123456789) [规则页](#/rules?id=${rule.id})`);
    } finally { app.db.close(); }
  });

  it("holds what the nightly tidy-up tells the owner for the next set time, whatever urgency it chose", async () => {
    const app = await testApp();
    try {
      const runId = "r_dream_1";
      await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values(?,?,?,?,?,?,?)", runId, "dream", "personal", "running", "整理记忆与页面", "{}", new Date().toISOString());
      const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
      expect((await callTool(ctx, "notify", { title: "夜间整理的建议", body: "建议把问本人的改成替本人拟草稿。", urgency: "normal" })).isError).toBe(false);
      expect(JSON.parse((await one<{ context: string }>(app.db, "select context from notifications"))!.context)).toMatchObject({ urgency: "later", held: 1 });
    } finally { app.db.close(); }
  });

  it("answers from a Feishu card: option buttons, a typed answer, approve or refuse with a reason", async () => {
    const { app, runId } = await working();
    const q = await createAsk(app, { userId: "owner", runId, question: "哪天发布？", options: [{ label: "周四" }, { label: "周五" }] });
    const card = JSON.stringify(await askCard(app, q));
    expect(card).toContain("opt_0");
    expect(card).toContain("用文字回答");
    expect((await handleAskAction(app, "ci", q.id, { name: "opt_1", formValue: { text: "下午" } }, "owner")).toast).toBe("已回答");
    expect((await getAsk(app, q.id)).answer).toBe("周五：下午");
    expect((await handleAskAction(app, "ci", q.id, { name: "opt_0" }, "owner")).toast).toBe("已经处理过了");
    const a = await createAsk(app, { userId: "owner", runId, kind: "approval", question: "要执行 forget", tool: "forget", args: {} });
    expect((await handleAskAction(app, "ci", a.id, { name: "submit" }, "owner")).toast).toBe("请点批准或拒绝");
    await handleAskAction(app, "ci", a.id, { name: "reject", formValue: { text: "这条还有用" } }, "owner");
    expect(await getAsk(app, a.id)).toMatchObject({ approved: false, answer: "这条还有用" });
    expect(JSON.stringify(await askCard(app, await getAsk(app, a.id)))).toContain("已拒绝");
  });

  it("an answered approval card says who decided and when, and folds the tool's output under one line", async () => {
    const { app, runId } = await working("done");
    try {
      app.config.timezone = "Asia/Shanghai";
      const a = await createAsk(app, { userId: "owner", runId, kind: "approval", question: "以你的身份修改：\n- 别人的表格《项目 A 排期》", tool: "lark_write", args: {} });
      const output = `已执行（sheets +cells-set，别人的表格《项目 A 排期》）：\n${JSON.stringify({ revision: 14, updated_cells_count: 500 }, null, 2)}\n写后用 lark_read 读一次核对。`;
      await run(app.db, "update asks set status = 'answered', approved = 1, answered_by = 'owner', answered_at = '2026-11-10T02:49:46.768Z', result = ? where id = ?", output, a.id);
      const card = await askCard(app, await getAsk(app, a.id)) as any;
      expect(card.header).toMatchObject({ title: { content: "已批准并执行" }, template: "green" });
      const els = card.body.elements;
      expect(els.map((e: any) => e.tag)).toEqual(["markdown", "markdown", "markdown", "collapsible_panel"]);
      expect(els[1]).toMatchObject({ text_size: "notation", content: "<font color='grey'>主人 · 11-10 10&#58;49　批准</font>" });
      expect(els[2].content).toBe("<font color='green'>完成</font>　已执行（sheets +cells-set，别人的表格《项目 A 排期》）");
      // The output for the agent stays out of sight: folded, closed, in a code block.
      expect(els[3]).toMatchObject({ expanded: false, header: { title: { content: "完整输出" } } });
      expect(els[3].elements[0].content).toMatch(/^```\n\{\n {2}"revision": 14,[\s\S]*读一次核对。\n```$/);
      expect(JSON.stringify(card)).not.toContain("\"button\"");
      expect(els.slice(0, 3).map((e: any) => e.content).join("\n")).not.toContain("revision");

      const failed = await createAsk(app, { userId: "owner", runId, kind: "approval", question: "改文档", tool: "lark_doc_update", args: {} });
      await run(app.db, "update asks set status = 'answered', approved = 1, answered_by = 'owner', answered_at = '2026-11-10T02:49:46.768Z', result = '失败：飞书 CLI 调用失败，请检查登录和网络' where id = ?", failed.id);
      const f = await askCard(app, await getAsk(app, failed.id)) as any;
      expect(f.header).toMatchObject({ title: { content: "已批准，执行失败" }, template: "red" });
      expect(f.body.elements.at(-1).content).toBe("<font color='red'>失败</font>　飞书 CLI 调用失败，请检查登录和网络");

      const refused = await createAsk(app, { userId: "owner", runId, kind: "approval", question: "删掉旧事项", tool: "forget", args: {} });
      await run(app.db, "update asks set status = 'answered', approved = 0, answer = '先别动', answered_by = 'owner', answered_at = '2026-11-10T02:49:46.768Z' where id = ?", refused.id);
      const r = await askCard(app, await getAsk(app, refused.id)) as any;
      expect(r.header).toMatchObject({ title: { content: "已拒绝" }, template: "grey" });
      expect(r.body.elements.at(-1).content).toBe("<font color='grey'>主人 · 11-10 10&#58;49　拒绝：先别动</font>");
    } finally { app.db.close(); }
  });

  it("gives every long option its own wrapping row and keeps text submission after the input", async () => {
    const { app, runId } = await working();
    const options = Array.from({ length: 6 }, (_, i) => ({ label: `方案${i + 1}：先核对旧订单退款口径，再分批处理历史数据并补充验收记录` }));
    try {
      for (const allowText of [true, false]) {
        const ask = await createAsk(app, { userId: "owner", runId, question: "这次按哪个方案处理？", options, allowText });
        const elements = ((await askCard(app, ask)).body as { elements: any[] }).elements;
        const body = allowText ? elements.find((e) => e.tag === "form").elements : elements;
        const rows = body.filter((e: any) => e.tag === "column_set" && e.columns[0].width === "weighted");
        expect(rows).toHaveLength(6);
        rows.forEach((row: any, i: number) => {
          expect(row.columns).toHaveLength(2);
          expect(row.columns[0].elements[0]).toEqual({ tag: "markdown", content: `**${i + 1}.** ${options[i].label}` });
          expect(row.columns[1].elements[0]).toMatchObject({ name: `opt_${i}`, text: { content: "选择" } });
        });
        if (allowText) {
          expect(body[6]).toMatchObject({ tag: "input", name: "text" });
          expect(body[7].columns).toHaveLength(1);
          expect(body[7].columns[0].elements[0]).toMatchObject({ name: "answer", text: { content: "用文字回答" }, form_action_type: "submit" });
        }
        const action = allowText ? { name: "opt_5", formValue: { text: "先试一小批" } } : { value: { action: "ask:5" } };
        await handleAskAction(app, "ci", ask.id, action, "owner");
        expect(await getAsk(app, ask.id)).toMatchObject({ choice: 5, answer: options[5].label + (allowText ? "：先试一小批" : "") });
      }
      const typed = await createAsk(app, { userId: "owner", runId, question: "还有其他方案吗？" });
      const form = ((await askCard(app, typed)).body as { elements: any[] }).elements.find((e) => e.tag === "form");
      expect(form.elements[0]).toMatchObject({ tag: "input" });
      expect(form.elements[1].columns[0].elements[0]).toMatchObject({ name: "answer", text: { content: "回答" } });
      await handleAskAction(app, "ci", typed.id, { name: "answer", formValue: { text: "先做只读核对" } }, "owner");
      expect((await getAsk(app, typed.id)).answer).toBe("先做只读核对");
    } finally { app.db.close(); }
  });

  it("lays a card's options out one way: short ones as even rows of buttons, all numbered lines once one is long", async () => {
    const { app, runId } = await working();
    const layout = async (labels: string[]) => {
      const ask = await createAsk(app, { userId: "owner", runId, question: "选哪个？", options: labels.map((label) => ({ label })) });
      return ((await askCard(app, ask)).body as { elements: any[] }).elements.find((e) => e.tag === "form").elements.filter((e: any) => e.tag === "column_set" && !e.columns.some((c: any) => c.elements[0].name === "answer"));
    };
    const labels = (rows: any[]) => rows.map((r: any) => r.columns.map((c: any) => c.elements[0].text.content));
    try {
      expect(labels(await layout(["周四", "周五"]))).toEqual([["周四", "周五"]]);
      // Rows fit a phone and come out even: 3 + 2, 2 + 2 rather than 3 + 1.
      expect(labels(await layout(["方案一", "方案二", "方案三", "方案四", "方案五"]))).toEqual([["方案一", "方案二", "方案三"], ["方案四", "方案五"]]);
      expect((await layout(["先核对口径", "分批处理", "下周再看", "现在处理"])).map((r: any) => r.columns.length)).toEqual([2, 2]);
      expect((await layout(["周四", "周五"]))[0]).toMatchObject({ flex_mode: "flow" });
      // One option too long for a button: every option is a numbered line with its own button, in order.
      const mixed = await layout(["先不改", "先核对旧订单的退款口径，再分批处理历史数据", "下周再看", "现在处理"]);
      expect(mixed).toHaveLength(4);
      expect(mixed.map((r: any) => r.columns[1].elements[0].name)).toEqual(["opt_0", "opt_1", "opt_2", "opt_3"]);
      expect(mixed.map((r: any) => r.columns[1].elements[0].text.content)).toEqual(["选择", "选择", "选择", "选择"]);
      expect(mixed.map((r: any) => r.columns[0].elements[0].content)).toEqual(["**1.** 先不改", "**2.** 先核对旧订单的退款口径，再分批处理历史数据", "**3.** 下周再看", "**4.** 现在处理"]);
      expect(mixed[0]).toMatchObject({ flex_mode: "none", columns: [{ width: "weighted", vertical_align: "center" }, { width: "auto", vertical_align: "center" }] });
      // Card Markdown keeps special characters literal only as entities; a backslash would show.
      const escaped = (await layout(["保留 <at id=all> 和 [原样] & ppe_tool 内容"]))[0].columns[0].elements[0].content;
      expect(escaped).toBe("**1.** 保留 &#60;at id=all&#62; 和 &#91;原样&#93; &#38; ppe&#95;tool 内容");
      expect(escaped).not.toContain("\\");
    } finally { app.db.close(); }
  });

  it("gives a question listing several points a box for several lines, and @s whoever has to answer", async () => {
    const { app, runId } = await working();
    try {
      const many = await createAsk(app, { userId: "owner", runId, question: "缺口是否按建议处理？\n\n1. 补提交成功的模式字段\n2. 补挂载成功的来源字段\n3. 补五处曝光\n\n可以整体确认，也可以按编号指出不同意见。", options: [{ label: "按建议补齐" }, { label: "先保留缺口" }] });
      const card = await askCard(app, many, { mention: "ou_owner" });
      const elements = (card.body as { elements: any[] }).elements;
      expect(elements[0].content.startsWith("<at id=ou_owner></at> **缺口是否按建议处理？**")).toBe(true);
      const input = elements.find((e) => e.tag === "form").elements.find((e: any) => e.tag === "input");
      expect(input).toMatchObject({ name: "text", input_type: "multiline_text", rows: 3, width: "fill", placeholder: { content: "可以整体回答，也可以按编号逐条写" } });
      // One question: one line, and no @ unless asked (a private chat, or a suggestion).
      const one = await createAsk(app, { userId: "owner", runId, question: "哪天发布？", options: [{ label: "周四" }] });
      const plain = ((await askCard(app, one)).body as { elements: any[] }).elements;
      expect(plain.find((e) => e.tag === "form").elements.find((e: any) => e.tag === "input").input_type).toBeUndefined();
      expect(JSON.stringify(plain)).not.toContain("<at");
      const next = await createAsk(app, { userId: "owner", runId, kind: "suggestion", question: "", options: [{ label: "继续" }] });
      expect(JSON.stringify(await askCard(app, next, { mention: "ou_owner" }))).not.toContain("<at");
      // A card with no question text still names its person.
      const bare = await createAsk(app, { userId: "owner", runId, kind: "approval", question: "", tool: "forget", args: {} });
      expect(((await askCard(app, bare, { mention: "ou_owner" })).body as { elements: any[] }).elements[0]).toEqual({ tag: "markdown", content: "<at id=ou_owner></at>" });
    } finally { app.db.close(); }
  });

  it("acknowledges before a synchronous host action starts", async () => {
    const { app, runId } = await working();
    let started = false;
    registerAskHandler("blocking-test", async () => {
      started = true;
      const end = performance.now() + 100;
      while (performance.now() < end) { /* simulate synchronous work */ }
    });
    const q = await createAsk(app, { userId: "owner", runId, question: "执行？", options: [{ label: "执行" }], context: { handler: "blocking-test" } });
    await handleAskAction(app, "ci", q.id, { name: "opt_0" }, "owner");
    expect(started).toBe(false);
    expect((await getAsk(app, q.id)).status).toBe("answered");
    await expect.poll(() => started).toBe(true);
  });

  it("acknowledges a card click within Feishu's limit when acting on the answer takes longer, and finishes it after", async () => {
    const { app, runId } = await working();
    let finished = false;
    registerAskHandler("slow-test", async () => {
      await new Promise((ok) => setTimeout(ok, ANSWER_WAIT_MS + 800));
      finished = true;
    });
    const q = await createAsk(app, { userId: "owner", runId, question: "确认并推送？", options: [{ label: "确认并推送" }], context: { handler: "slow-test" } });
    const started = Date.now();
    const r = await handleAskAction(app, "ci", q.id, { name: "opt_0" }, "owner");
    expect(Date.now() - started).toBeLessThan(ANSWER_WAIT_MS + 500);
    expect(r.toast).toContain("正在处理");
    expect(finished).toBe(false);
    await expect.poll(() => finished, { timeout: 5000 }).toBe(true);
    expect((await getAsk(app, q.id)).status).toBe("answered");
  });
});

describe("an answer to a background run that already ended", () => {
  it("starts that agent again with the answer instead of dropping it", async () => {
    const app = await testApp();
    const runId = "r_bg_asker";
    await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values(?,?,?,?,?,?,?)", runId, "agent", "personal", "done", "推进", JSON.stringify({ spec: "assistant", task: "推进这件事", listenAssist: "ctx_x" }), new Date().toISOString());
    const ask = await createAsk(app, { userId: "owner", runId, question: "前端的 5 条先交给 AI 改吗？", options: [{ label: "改" }, { label: "先不" }] });
    await answerAsk(app, ask.id, { choice: 0, by: "owner" });
    await settleAsks(app, runId);
    const next = (await all<{ input: string }>(app.db, "select input from runs where kind = 'agent' and id != ?", runId)).map((r) => JSON.parse(r.input));
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ spec: "assistant", resumeFromRun: runId, listenAssist: "ctx_x" });
    expect(next[0].task).toContain("改");
    expect(await one(app.db, "select 1 from notifications where title = '已记下你的回答'")).toBeUndefined();
  });

  it("writes on the question's own card that nothing picks the answer up, instead of sending a receipt", async () => {
    const app = await testApp();
    const runId = "r_bg_ended";
    // Not an agent that can be started again (no profile to run as).
    await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values(?,?,?,?,?,?,?)", runId, "digest", "personal", "done", "整理", "{}", new Date().toISOString());
    const ask = await createAsk(app, { userId: "owner", runId, question: "这批周报要不要并成一页？", options: [{ label: "并" }, { label: "不并" }] });
    const done = await answerAsk(app, ask.id, { choice: 1, by: "owner" });
    expect(done.result).toContain("提问的任务已经结束");
    // The answered card carries it under the choice.
    expect(JSON.stringify(await askCard(app, await getAsk(app, ask.id)))).toContain("提问的任务已经结束，需要接着做时在对话里说一声");
    // The notification is a record on the web only: nothing new reaches the owner's chat.
    expect(await one(app.db, "select json_extract(context, '$.urgency') urgency from notifications where title = '已记下你的回答'")).toEqual({ urgency: "silent" });
  });

  it("tells the one who asked that someone else answered, by who answered which question", async () => {
    const app = await testApp();
    const { createUser } = await import("../../../src/core/users.ts");
    await createUser(app, { id: "lin", name: "小林" });
    const runId = "r_bg_ended_2";
    await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values(?,?,?,?,?,?,?)", runId, "digest", "personal", "done", "整理", "{}", new Date().toISOString());
    const ask = await createAsk(app, { runId, conversationId: null, userId: "lin", question: "退款改造的排期定在哪一周？", context: { askedBy: "owner", toName: "小林" } });
    await answerAsk(app, ask.id, { text: "下周三开始", by: "lin" });
    const n = await one<{ user_id: string; title: string; body: string; urgency: string | null }>(app.db, "select user_id, title, body, json_extract(context, '$.urgency') urgency from notifications where title like '%回答了%'");
    expect(n).toMatchObject({ user_id: "owner", title: "小林 回答了「退款改造的排期定在哪一周？」", urgency: "normal" });
    expect(n?.body).toContain("回答：下周三开始");
    expect(n?.body).not.toContain(ask.id);
  });
});

it("an approval with no conversation becomes a notification that opens its page with the buttons, not one asking for a reply", async () => {
  const { vi } = await import("vitest");
  const app = await testApp();
  try {
    const ask = await createAsk(app, { runId: null, userId: "owner", kind: "approval", question: "Agent 要执行受保护的命令：sample update", options: [{ label: "只这一次" }] });
    await vi.waitFor(async () => expect(await one(app.db, "select 1 from notifications where title = '有操作等你批准'")).toBeTruthy());
    const n = (await one<{ body: string; link: string }>(app.db, "select body, link from notifications where title = '有操作等你批准'"))!;
    expect(n.link).toBe(`#/ui/${ask.id}`);
    expect(n.body).toContain("sample update");
    expect(n.body).toContain("打开这条通知，批准或拒绝");
    expect(n.body).not.toContain("回复");
  } finally { app.db.close(); }
});
