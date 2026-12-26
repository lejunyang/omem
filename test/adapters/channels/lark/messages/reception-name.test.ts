import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rested, testApp, testLarkConfig } from "../../../../helpers.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import * as oneshot from "../../../../../src/kernel/agent/backends/oneshot.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import {
  awaitGroupName, GROUP_NAME_TASK, heardInReception, keepGroupNames, LONGEST_WAIT_MS, nameReceptionGroup, QUIET_MS,
} from "../../../../../src/adapters/channels/lark/bot/reception-name.ts";

const CHAT = "oc_new", MADE = "小林 · 咨询 001";
let app: Awaited<ReturnType<typeof testApp>>;
let title = MADE;
let said: { text: string; bot?: boolean }[] = [];
const get = vi.fn(async () => ({ code: 0, data: { name: title } }));
const update = vi.fn(async ({ data }: any) => { title = data.name; return { code: 0 }; });
const list = vi.fn(async () => ({
  code: 0,
  data: { items: said.map((m, i) => ({ message_id: "om_" + i, chat_id: CHAT, msg_type: "text", create_time: String(1_000 + i), sender: { id: m.bot ? "cli_test" : "ou_guest", id_type: m.bot ? "app_id" : "open_id", sender_type: m.bot ? "app" : "user" }, body: { content: JSON.stringify({ text: m.text }) } })) },
}));
const ask = () => vi.spyOn(oneshot, "askModel");
const says = (name: string) => ask().mockResolvedValue(JSON.stringify({ name }));
const left = async () => (await all(app.db, "select key from kv where key like 'lark.reception.chat.%'")).length;
const message = (over: object = {}) => ({ sender: { sender_type: "user" }, message: { chat_id: CHAT, chat_type: "group", ...over } });

beforeEach(async () => {
  vi.clearAllMocks();
  title = MADE;
  said = [{ text: "你好" }, { text: "退款一直超时，能帮忙看下吗" }];
  app = await testApp();
  Object.assign(testLarkConfig(app), { enabled: true, ownerOpenId: "ou_host", appId: "cli_test" });
  setLarkClient({ im: { chat: { get, update }, message: { list } } }, "ou_bot");
  await awaitGroupName(app, CHAT, { user: "owner", appId: "cli_test", name: MADE });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  app.db.close();
  setLarkClient(null);
});

it("聊起来以后按那件事改一次名，以后不再改", async () => {
  const model = says("「退款超时排查」");
  expect(await nameReceptionGroup(app, CHAT)).toBe("退款超时排查");
  expect(update).toHaveBeenCalledWith({ path: { chat_id: CHAT }, data: { name: "退款超时排查" } });
  expect(model.mock.calls[0][1]).toContain("群成员：退款一直超时，能帮忙看下吗");
  expect(model.mock.calls[0][2]).toMatchObject({ task: GROUP_NAME_TASK, userId: "owner", memberRouting: false });
  expect((await one<{ detail: string }>(app.db, "select detail from audit_events where action = 'lark.reception.named'"))!.detail).toContain(MADE);
  expect(await nameReceptionGroup(app, CHAT)).toBeNull();
  expect(update).toHaveBeenCalledTimes(1);
});

it("只打了招呼就等下一条；看过五次还看不出来就算了", async () => {
  const model = says("");
  for (let i = 0; i < 7; i++) expect(await nameReceptionGroup(app, CHAT)).toBeNull();
  expect(model).toHaveBeenCalledTimes(5);
  expect(await left()).toBe(0);
  expect(update).not.toHaveBeenCalled();
});

it("只有机器人说话时不问模型", async () => {
  said = [{ text: "你好，有什么可以帮你", bot: true }];
  const model = says("不该问");
  expect(await nameReceptionGroup(app, CHAT)).toBeNull();
  expect(model).not.toHaveBeenCalled();
  expect(await left()).toBe(1);
});

it("模型写的名字带手机号、链接或太长时不用", async () => {
  for (const bad of ["联系 13800000000", "看 https://example.com", "退".repeat(25)]) {
    says(bad);
    expect(await nameReceptionGroup(app, CHAT)).toBeNull();
  }
  expect(update).not.toHaveBeenCalled();
});

it("有人手动改过名字就不动，想名字的那一会儿里改的也算", async () => {
  ask().mockImplementation(async () => { title = "大家自己起的名"; return JSON.stringify({ name: "退款超时排查" }); });
  expect(await nameReceptionGroup(app, CHAT)).toBeNull();
  expect([title, await left()]).toEqual(["大家自己起的名", 0]);
  await awaitGroupName(app, CHAT, { user: "owner", appId: "cli_test", name: MADE });
  const model = says("退款超时排查");
  model.mockClear();
  expect(await nameReceptionGroup(app, CHAT)).toBeNull();
  expect(model).not.toHaveBeenCalled();
  expect(update).not.toHaveBeenCalled();
});

it("关掉自动改名、停用链接或换了应用以后，还没改的也不改", async () => {
  says("退款超时排查");
  await keepGroupNames(app, "someone-else");
  expect(await left()).toBe(1);
  await keepGroupNames(app, "owner");
  expect(await nameReceptionGroup(app, CHAT)).toBeNull();
  await awaitGroupName(app, CHAT, { user: "owner", appId: "cli_old", name: MADE });
  expect(await nameReceptionGroup(app, CHAT)).toBeNull();
  expect([update.mock.calls.length, await left()]).toEqual([0, 0]);
});

it("等人把话说完再看；一直有人说，最多等五分钟", async () => {
  vi.useFakeTimers();
  says("");
  const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await rested(); };
  await heardInReception(app, message({ chat_id: "oc_other" }));
  await heardInReception(app, message({ chat_type: "p2p" }));
  await heardInReception(app, { ...message(), sender: { sender_type: "app" } });
  await tick(QUIET_MS);
  expect(get).not.toHaveBeenCalled();
  await heardInReception(app, message());
  await tick(QUIET_MS - 1);
  expect(get).not.toHaveBeenCalled();
  await tick(1);
  expect(get).toHaveBeenCalledTimes(1);
  for (let t = 0; t < LONGEST_WAIT_MS; t += QUIET_MS / 2) { await heardInReception(app, message()); await tick(QUIET_MS / 2); }
  expect(get).toHaveBeenCalledTimes(2);
  await run(app.db, "delete from kv where key like 'lark.reception.chat.%'");
});
