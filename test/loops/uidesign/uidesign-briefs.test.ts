import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import "../../../src/kernel/agent/jobs.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { one } from "../../../src/core/db.ts";
import { pendingView } from "../../../src/context/items/pending.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity } from "../../../src/core/users.ts";
import { answerAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { cancelRun, createRun, startWorker, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { registerLarkAsks } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { loadPlugins } from "../../../src/kernel/modules/plugins/registry.ts";
import { endActing, setActing } from "../../../src/loops/rules/acting.ts";
import { consented } from "../../../src/loops/rules/run-as.ts";
import { requireInstance, startSituation } from "../../../src/loops/situations/instances.ts";
import { situationPrompt } from "../../../src/loops/situations/prompt.ts";
import { deleteSituation, saveSituation, situationMember, situationRuleId } from "../../../src/loops/situations/settings.ts";
import { getBrief, listBriefs } from "../../../src/loops/uidesign/briefs.ts";
import { registerUiDesignRoutes } from "../../../src/loops/uidesign/http/briefs.ts";

const app = await testApp();
const sent: { receive_id: string; content: string }[] = [];
let server: Awaited<ReturnType<typeof startServer>>;
const START = { trigger: { event: "message" as const }, conditions: { field: "message.text", op: "contains" as const, value: "设计看下" }, judge: "code" as const };

beforeAll(async () => {
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "uidesign" } })];
  testLarkConfig(app).appId = "cli_omem";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  // Cards go out at once whatever the hour the test runs at (no quiet hours).
  app.config.notify.quietStart = 0;
  app.config.notify.quietEnd = 0;
  await createUser(app, { id: "lin", name: "小林" });
  await linkIdentity(app, "lin", "lark", "ou_lin", { kind: "alias" });
  await createSpace(app, { id: "shop", name: "示例商城" });
  await addMember(app, "shop", "lin", "editor");
  setLarkClient({ im: { message: { create: async ({ data }: { data: { receive_id: string; content: string } }) => {
    sent.push(data);
    return { code: 0, data: { message_id: `om_ud_${sent.length}`, chat_id: data.receive_id } };
  } } } } as never);
  registerLarkAsks(app, () => "ou_owner");
  await loadPlugins(app, undefined, (m) => m.id === "uidesign");
  server = await startServer(app, { port: 0, quiet: true });
  await startWorker(app);
}, 60_000);
afterAll(async () => { stopWorker(); await releaseAll(); setLarkClient(null); await server?.close(); });

const call = (tool: string, args: Record<string, unknown>) => `UIDESIGN_CALL:${Buffer.from(JSON.stringify({ tool, args })).toString("base64")}`;
const brief = (covered: "yes" | "choice" | "no", extra: Record<string, unknown> = {}) => ({
  title: `退款详情页的撤回入口（${covered}）`, askedBy: "小王", background: "退款详情页，审核前用户可以撤回申请；本周要", flow: "从订单列表进详情页，点撤回后回到详情页",
  states: ["审核中可撤回", "已审核不显示", "撤回失败提示“请稍后再试”"], covered, ...extra,
});
const lastRun = async (lane: string) => (await one<{ id: string }>(app.db, "select id from runs where lane=? order by rowid desc limit 1", lane))!.id;
/** A 持续跟进 that the design assistant handles; `lin`: it works for 小林 once he agreed. */
async function situation(name: string, lin: boolean, reply: "none" | "draft" = "none") {
  const { context: c } = await saveSituation(app, "owner", { name, note: "群里有人问界面怎么做时，问清楚后交简报", recognize: "群里有人要设计看下界面", rule: START as never,
    spec: "uidesign-assistant", spaceId: "shop", knobs: { batchMinutes: 0, reply, ...(lin ? { forMember: "lin" } : {}) } });
  if (lin) {
    const [q] = (await listAsks(app, { userId: "lin", status: "pending" })).filter((a) => a.handler === "rule-run-as");
    expect(q.question).toContain(name);
    await answerAsk(app, q.id, { choice: 0, by: "lin" });
    await vi.waitFor(async () => expect(await consented(app, situationRuleId(c.id), "lin")).toBe(true));
    expect(await situationMember(app, c.id)).toBe("lin");
  }
  return c;
}
/** One round of the fake assistant: it calls the tool the marker names. */
async function round(contextId: string, tool: string, args: Record<string, unknown>) {
  const { instance, runId } = await startSituation(app, "owner", contextId, `小王问撤回入口 ${call(tool, args)}`);
  const done = await waitForRun(app, runId!);
  expect(done.status).toBe("done");
  return { instance, said: JSON.parse(String(done.output.answer)) as { tool: string; isError: boolean; text: string } };
}

describe("设计助理的简报", () => {
  it("规范覆盖：本人收到带“不对，我来看”的知会；点了以后回到这次跟进，记成推翻", async () => {
    const c = await situation("设计提问（本人）", false);
    const { instance, said } = await round(c.id, "uidesign_brief", brief("yes", { pattern: "详情页次要操作", answer: "用详情页次要操作的模式：标题右侧的文字按钮“撤回申请”，点后二次确认。" }));
    expect(said).toMatchObject({ tool: "uidesign_brief", isError: false, text: expect.stringContaining("可以按 answer") });
    const [b] = (await listBriefs(app, "owner", { spaceId: "shop" })).filter((x) => x.conversationId === instance.conversationId);
    expect(b).toMatchObject({ covered: "yes", status: "answered", designer: "owner", requester: "owner", askedBy: "小王", itemId: instance.itemId, overturned: false });
    expect(b.leadMs).toBeGreaterThanOrEqual(0);
    const ask = await getAsk(app, b.askId!);
    expect(ask).toMatchObject({ userId: "owner", askedBy: null, options: [{ label: "不对，我来看" }] });
    // A host card: the owner's private chat, not the 持续跟进's conversation.
    await vi.waitFor(() => expect(sent.some((m) => m.receive_id === "ou_owner" && m.content.includes("不对，我来看"))).toBe(true));
    await answerAsk(app, ask.id, { choice: 0, text: "这里要和售后入口统一", by: "owner" });
    expect(await getBrief(app, b.id)).toMatchObject({ status: "overturned", overturned: true, decision: expect.stringContaining("售后入口") });
    const next = await lastRun(instance.conversationId);
    expect((await waitForRun(app, next)).status).toBe("done");
    const texts = (await threadMessages(app, instance.conversationId, { limit: 40 })).map((m) => m.text).join("\n");
    expect(texts).toContain("[设计同学] 本人对简报");
    expect(texts).toContain("已按设计同学的结论回群");
    await deleteSituation(app, "owner", c.id);
  }, 90_000);

  it("有几种做法：为成员做时选项卡发给小林，选完回到会话；只有小林能选", async () => {
    const c = await situation("设计提问（小林）", true);
    const { instance, said } = await round(c.id, "uidesign_brief", brief("choice", { decide: "撤回放在标题右侧还是底部操作栏",
      options: [{ label: "标题右侧", note: "和详情页其他次要操作一致", proto: "https://proto.example.com/refund/a" }, { label: "底部操作栏", note: "手机上更好点" }] }));
    expect(said).toMatchObject({ isError: false, text: expect.stringContaining("交给小林") });
    const [b] = (await listBriefs(app, "owner", { status: "waiting" })).filter((x) => x.conversationId === instance.conversationId);
    expect(b).toMatchObject({ covered: "choice", designer: "lin", requester: "owner", options: [{ label: "标题右侧" }, { label: "底部操作栏" }] });
    const ask = await getAsk(app, b.askId!);
    expect(ask).toMatchObject({ userId: "lin", askedBy: "owner", options: [{ label: "标题右侧" }, { label: "底部操作栏" }] });
    await vi.waitFor(() => expect(sent.some((m) => m.receive_id === "ou_lin" && m.content.includes("底部操作栏"))).toBe(true));
    expect(sent.some((m) => m.receive_id === "ou_owner" && m.content.includes("底部操作栏"))).toBe(false);
    await expect(answerAsk(app, ask.id, { choice: 0, by: "owner" })).rejects.toThrow(/设计同学/);
    await answerAsk(app, ask.id, { choice: 1, by: "lin" });
    expect(await getBrief(app, b.id)).toMatchObject({ status: "decided", decision: "底部操作栏", overturned: false });
    expect((await waitForRun(app, await lastRun(instance.conversationId))).status).toBe("done");
    const texts = (await threadMessages(app, instance.conversationId, { limit: 40 })).map((m) => m.text).join("\n");
    expect(texts).toContain("[设计同学] 小林对简报「退款详情页的撤回入口（choice）」选了：底部操作栏");
    // 小林 sees it on the web too; someone who cannot read the space does not.
    await createUser(app, { id: "wang", name: "小王" });
    expect((await listBriefs(app, "lin")).map((x) => x.id)).toContain(b.id);
    expect(await listBriefs(app, "wang")).toEqual([]);
    await deleteSituation(app, "owner", c.id);
  }, 90_000);

  it("规范没覆盖：小林收到简报、回复文字；再交同一件事会收回旧卡片", async () => {
    const c = await situation("设计提问（没覆盖）", true);
    const first = await round(c.id, "uidesign_brief", brief("no", { decide: "撤回要不要做成新的悬浮按钮" }));
    expect(first.said.isError).toBe(false);
    const [old] = (await listBriefs(app, "lin", { spaceId: "shop" })).filter((x) => x.conversationId === first.instance.conversationId);
    expect(old).toMatchObject({ covered: "no", status: "waiting", designer: "lin" });
    // The same thing handed in again in the same round's conversation replaces the first.
    const ctx: ToolContext = { app, userId: "owner", actor: "agent", runId: await lastRun(first.instance.conversationId), spaceId: "shop", spaces: null, tools: null };
    await setActing(app, ctx.runId!, "lin", true);
    try {
      expect(await callTool(ctx, "uidesign_brief", brief("no", { decide: "要不要新做一个悬浮按钮" }))).toMatchObject({ isError: false });
    } finally { endActing(ctx.runId!); }
    expect((await getBrief(app, old.id)).status).toBe("replaced");
    expect((await getAsk(app, old.askId!)).status).toBe("cancelled");
    const [b] = (await listBriefs(app, "lin", { status: "waiting" })).filter((x) => x.conversationId === first.instance.conversationId);
    await answerAsk(app, b.askId!, { text: "先不做悬浮按钮，用标题右侧的文字按钮", by: "lin" });
    expect(await getBrief(app, b.id)).toMatchObject({ status: "decided", decision: "先不做悬浮按钮，用标题右侧的文字按钮" });
    expect((await waitForRun(app, await lastRun(first.instance.conversationId))).status).toBe("done");
    expect((await threadMessages(app, first.instance.conversationId, { limit: 40 })).map((m) => m.text).join("\n")).toContain("的决定：先不做悬浮按钮");
    await deleteSituation(app, "owner", c.id);
  }, 90_000);

  it("参数不全的简报交不了；接口按空间筛", async () => {
    const c = await situation("设计提问（参数）", false);
    const { said } = await round(c.id, "uidesign_brief", brief("choice", { decide: "放哪", options: [{ label: "只有一种" }] }));
    expect(said).toMatchObject({ isError: true, text: expect.stringContaining("两到四种做法") });
    const web = Fastify();
    registerUiDesignRoutes(web, app, (req) => String(req.headers["x-user"] ?? "owner"));
    const all = (await web.inject({ url: "/api/uidesign/briefs?space=shop" })).json() as { id: string }[];
    expect(all.length).toBeGreaterThan(0);
    expect((await web.inject({ url: `/api/uidesign/briefs/${all[0].id}` })).json()).toMatchObject({ id: all[0].id, spaceId: "shop" });
    expect((await web.inject({ url: "/api/uidesign/briefs?space=shop", headers: { "x-user": "wang" } })).statusCode).toBe(403);
    expect((await web.inject({ url: `/api/uidesign/briefs/${all[0].id}`, headers: { "x-user": "wang" } })).statusCode).toBe(404);
    await web.close();
    await deleteSituation(app, "owner", c.id);
  }, 90_000);
});

describe("为成员做的持续跟进：同意", () => {
  it("小林同意前仍为本人做；取消为成员做时收回同意卡", async () => {
    const { context: c } = await saveSituation(app, "owner", { name: "设计提问（待同意）", note: "问清楚后交简报", recognize: "群里有人要设计看下界面", rule: START as never,
      spec: "uidesign-assistant", spaceId: "shop", knobs: { batchMinutes: 0, forMember: "lin" } });
    const [q] = (await listAsks(app, { userId: "lin", status: "pending" })).filter((a) => a.handler === "rule-run-as" && a.question.includes("待同意"));
    expect(q.conversationId).toBeNull();
    expect(await situationMember(app, c.id)).toBeNull();
    const { instance, runId } = await startSituation(app, "owner", c.id, "小王问撤回入口");
    await waitForRun(app, runId!);
    expect(await situationPrompt(app, await requireInstance(app, "owner", instance.id), "新线索", false, true)).toContain("小林还没同意：这一次仍为本人做");
    await expect(saveSituation(app, "owner", { id: c.id, knobs: { forMember: "nobody" } })).rejects.toThrow(/可用成员/);
    await saveSituation(app, "owner", { id: c.id, knobs: { forMember: undefined } });
    expect((await getAsk(app, q.id)).status).toBe("cancelled");
    expect(await situationPrompt(app, await requireInstance(app, "owner", instance.id), "新线索", false, true)).not.toContain("小林");
    await deleteSituation(app, "owner", c.id);
  }, 90_000);
});

describe("为成员做的持续跟进：群里回复的草稿确认", () => {
  it("草稿卡发给小林，只有小林能点发送；没有换人时照旧发给本人", async () => {
    const c = await situation("设计提问（草稿）", true, "draft");
    const cli = vi.fn(async (args: string[]) => {
      if (args[1] === "chats" && args[2] === "get") return { code: 0, data: { name: "退款改造群", chat_mode: "group" } };
      if (args[0] === "api" && args[1] === "GET" && args[2].endsWith("/members/is_in_chat")) return { code: 0, data: { is_in_chat: true } };
      throw new Error(`意外的调用：${args.join(" ")}`);
    });
    setLarkCliForTests(cli);
    try {
      const { instance, runId } = await startSituation(app, "owner", c.id, "小王问撤回入口");
      const done = await waitForRun(app, runId!);
      const current = await createRun(app, { kind: "ask", userId: "owner", spaceId: "shop", lane: instance.conversationId,
        title: "继续处理设计提问", input: { ...done.input, conversationId: instance.conversationId }, taken: true });
      const ctx: ToolContext = { app, userId: "owner", actor: "agent", role: "assistant", runId: current.id, spaceId: "shop", spaces: null, tools: null, larkChats: [], larkDraft: true };
      expect((await callTool({ ...ctx, runId: done.id }, "update_situation", { current: "已结束的运行" })).isError).toBe(true);
      // Binding the chat checks the owner's membership with the owner's login: not while working for 小林
      // (a chat-keyed 持续跟进 binds by itself); the round's own state still can be written.
      await setActing(app, ctx.runId!, "lin", true);
      expect(await callTool(ctx, "update_situation", { chat: "oc_refund" })).toMatchObject({ isError: true, text: expect.stringContaining("act_as(null)") });
      expect(await callTool(ctx, "update_situation", { current: "等小王补充状态" })).toMatchObject({ isError: false });
      endActing(ctx.runId!);
      expect(await callTool(ctx, "update_situation", { chat: "oc_refund" })).toMatchObject({ isError: false });
      await setActing(app, ctx.runId!, "lin", true);
      expect(await situationPrompt(app, await requireInstance(app, "owner", instance.id), "新线索", false, true)).toContain("这条持续跟进为小林做");
      const before = sent.length;
      const draftsBefore = (await pendingView(app, "owner")).drafts;
      expect(await callTool(ctx, "lark_send", { chat_id: "oc_refund", text: "撤回入口已交给设计同学，今天内答复" })).toMatchObject({ isError: false, text: expect.stringContaining("发给小林确认") });
      const draft = sent.slice(before).filter((m) => m.content.includes("待确认的回复"));
      expect(draft).toHaveLength(1);
      expect(draft[0]).toMatchObject({ receive_id: "ou_lin" });
      expect((await pendingView(app, "owner")).drafts).toBe(draftsBefore);
      const { message_id: messageId, allowed } = (await one<{ message_id: string; allowed: string }>(app.db, "select message_id, allowed from card_interactions where purpose = 'draft' order by created_at desc, rowid desc limit 1"))!;
      expect(JSON.parse(allowed)).toEqual(["ou_lin"]);
      expect(await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: messageId }, action: { value: { action: "send" } } })).toMatchObject({ toast: { type: "error" } });
      expect(await handleCardAction(app, { operator: { open_id: "ou_lin" }, context: { open_message_id: messageId }, action: { value: { action: "send" } } })).toMatchObject({ toast: { type: "success" } });
      expect(sent.at(-1)).toMatchObject({ receive_id: "oc_refund", content: expect.stringContaining("今天内答复") });
      expect((await callTool(ctx, "lark_send", { chat_id: "oc_refund", text: "再核对一次" })).isError).toBe(false);
      const revoked = `om_ud_${sent.length}`;
      await saveSituation(app, "owner", { id: c.id, knobs: { forMember: undefined } });
      const beforeClick = sent.length;
      expect(await handleCardAction(app, { operator: { open_id: "ou_lin" }, context: { open_message_id: revoked }, action: { value: { action: "send" } } })).toMatchObject({ toast: { type: "error" } });
      expect(sent).toHaveLength(beforeClick);
      expect(await one(app.db, "select status from card_interactions where message_id=?", revoked)).toEqual({ status: "expired" });
      // Back to the owner: the draft goes to the owner again.
      endActing(ctx.runId!);
      await callTool(ctx, "lark_send", { chat_id: "oc_refund", text: "再补一句" });
      expect(sent.at(-1)).toMatchObject({ receive_id: "ou_owner", content: expect.stringContaining("待确认的回复") });
      await cancelRun(app, current.id);
      await deleteSituation(app, "owner", c.id);
    } finally { setLarkCliForTests(null); }
  }, 90_000);
});
