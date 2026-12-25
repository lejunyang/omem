import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { prefilterBatch } from "../../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { createUser } from "../../../../src/core/users.ts";
import type { FirstLookInput } from "../../../../src/kernel/agent/first-look/first-look.ts";
import { getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { receive } from "../../../../src/kernel/agent/session/inbox.ts";
import { messagesById } from "../../../../src/kernel/agent/session/threads.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { prepareListen, queueListenLook, release } from "../../../../src/loops/intake/listen-first-look.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const chat = { id: "oc_project", name: "项目 A" };
beforeEach(async () => {
  app = await testApp();
  vi.spyOn(decision, "decisionReady").mockResolvedValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  app.db.close();
});

async function watch(userId: string) {
  if (userId !== "owner") await createUser(app, { id: userId, name: "小林" });
  const c = await saveContext(app, { userId, kind: "place", name: chat.name, chats: [chat.id],
    knobs: { firstLook: true, listen: "relevant", reply: "none", prefilter: true } });
  const conversationId = c.conversationId!;
  const m = { id: "om_first", sender: "小王", text: "项目 A 今天上线", topicId: null, at: new Date().toISOString() };
  const add = (id: string, text: string) => receive(app, { userId, conversationId, channel: "listen", speaker: m.sender,
    text, externalMessageId: id, meta: { chatId: chat.id }, mergeMs: 120_000, fixedWindow: true });
  const first = await add(m.id, m.text);
  const run = await getRun(app, (await queueListenLook(app, c, chat, m))!);
  const input = run.input as unknown as FirstLookInput;
  const prepare = () => prepareListen({ app, run, signal: new AbortController().signal, event() {}, output() {} }, input);
  const batch = () => getRun(app, first.runId!);
  const rows = async () => messagesById(app, conversationId, (await batch()).input.messageIds as string[]);
  const screen = async () => prefilterBatch(app, conversationId, await rows());
  return { prepare, input, add, batch, rows, screen };
}

const no = { choice: "no", probabilities: { yes: 0.1, no: 0.9 }, confidence: 0.9, by: "示例模型" };
const yes = { choice: "yes", probabilities: { yes: 0.9, no: 0.1 }, confidence: 0.9, by: "示例模型" };

it.each([
  ["legacy", "owner", 2],
  ["shared", "owner", 1],
  ["shared", "member", 2],
] as const)("%s 下 %s 的快看预筛判否，连同批次共问 %i 次", async (mode, userId, count) => {
  app.config.firstLook.ladder = mode;
  const judge = vi.spyOn(decision, "decide").mockResolvedValue(no);
  const w = await watch(userId);
  expect(await w.prepare()).toMatchObject({ done: { prefiltered: expect.stringContaining("不用看") } });
  if ((await w.batch()).status === "queued") expect(await w.screen()).toContain("不用看");
  expect((await w.batch()).status).toBe(count === 1 ? "cancelled" : "queued");
  expect(judge).toHaveBeenCalledTimes(count);
});

it("共用阶梯只移出已判不用看的消息，同批新消息仍有自己的轻判", async () => {
  app.config.firstLook.ladder = "shared";
  const judge = vi.spyOn(decision, "decide").mockResolvedValueOnce(no).mockResolvedValueOnce(yes);
  const w = await watch("owner");
  await w.add("om_new", "帮忙看一下报错");
  await w.prepare();
  expect((await w.rows()).map(m => m.meta.externalId)).toEqual(["om_new"]);
  expect(await w.screen()).toBeNull();
  expect(judge).toHaveBeenCalledTimes(2);
  expect(judge.mock.calls[1][1]).toMatchObject({ 这一批消息: "小王：帮忙看一下报错" });
});

it("共用阶梯预筛已判要看，快看把消息交回时批次复用判断", async () => {
  app.config.firstLook.ladder = "shared";
  const judge = vi.spyOn(decision, "decide").mockResolvedValue(yes);
  const w = await watch("owner");
  const prep = await w.prepare();
  if ("done" in prep) throw new Error("应进入快看");
  await release(app, prep.held, w.input);
  await w.add("om_more", "补充进展");
  expect(await w.rows()).toHaveLength(2);
  expect(await w.screen()).toBeNull();
  expect(judge).toHaveBeenCalledOnce();
});
