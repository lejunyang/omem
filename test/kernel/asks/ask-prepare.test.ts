import { afterEach, expect, it } from "vitest";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { HttpError } from "../../../src/core/util.ts";
import { addAskSink, answerAsk, createAsk, getAsk, registerAskHandler, type Ask } from "../../../src/kernel/asks/asks.ts";
import { testApp } from "../../helpers.ts";

// 回答前可等待的前置钩子：拒绝时提问不动、卡片不关；等待期间别人先答，后到的人得到“已经处理过”。
const closedCards: string[] = [];
addAskSink({ show: async () => false, closed: async (_app, a) => void closedCards.push(a.id) });

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(async () => {
  await new Promise(r => setTimeout(r, 100));
  for (const app of apps.splice(0)) app.db.close();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  for (const [id, name] of [["bob", "小林"], ["carol", "小陈"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "proj-a", name: "项目 A" });
  await addMember(app, "proj-a", "bob", "manager");
  await addMember(app, "proj-a", "carol", "manager");
  return app;
}

const ask = (app: Awaited<ReturnType<typeof testApp>>, handler: string) => createAsk(app, { runId: null, conversationId: null,
  decision: { action: "space.manage", spaceId: "proj-a" }, question: "采纳这条改动吗？", options: [{ label: "采纳" }, { label: "不采纳" }],
  context: { handler, noCard: true } });

it("前置钩子拒绝：提问仍是 pending，渠道没收到关卡，handler 不执行；钩子通过后照常记下回答", async () => {
  const app = await setup();
  const handled: Ask[] = [];
  let refuse = true;
  registerAskHandler("prepare-refuse", async (_app, a) => void handled.push(a), undefined, undefined, undefined, async () => {
    await new Promise(r => setTimeout(r, 10));
    if (refuse) throw new HttpError(409, "目标已经变了");
  });
  const q = await ask(app, "prepare-refuse");
  await expect(answerAsk(app, q.id, { choice: 0, by: "bob", deferEffects: true })).rejects.toThrow("目标已经变了");
  await new Promise(r => setTimeout(r, 100));
  expect(await getAsk(app, q.id)).toMatchObject({ status: "pending", answer: null, answeredBy: null });
  expect(closedCards).not.toContain(q.id);
  expect(handled).toEqual([]);

  refuse = false;
  await answerAsk(app, q.id, { choice: 0, by: "bob" });
  expect(await getAsk(app, q.id)).toMatchObject({ status: "answered", answeredBy: "bob" });
  expect(closedCards).toContain(q.id);
  expect(handled.map(a => a.answeredBy)).toEqual(["bob"]);
});

it("钩子等待期间另一人先答成功：后到的人得到“已经处理过”，回答只记一次", async () => {
  const app = await setup();
  const handled: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  registerAskHandler("prepare-race", async (_app, a) => void handled.push(a.answeredBy!), undefined, undefined, undefined,
    async (_app, _ask, _context, by) => { if (by === "bob") await gate; });
  const q = await ask(app, "prepare-race");
  const slow = answerAsk(app, q.id, { choice: 0, by: "bob" });
  await answerAsk(app, q.id, { choice: 1, by: "carol" });
  release();
  await expect(slow).rejects.toMatchObject({ status: 409, message: "这个提问已经处理过了" });
  expect(await getAsk(app, q.id)).toMatchObject({ status: "answered", answeredBy: "carol", choice: 1 });
  expect(handled).toEqual(["carol"]);
});
