import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../../../../helpers.ts";
import { one } from "../../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../../src/core/users.ts";
import { answerAsk, listAsks } from "../../../../../../src/kernel/asks/asks.ts";
import { confirmCredential } from "../../../../../../src/kernel/agent/credentials/credential-confirm.ts";
import { createRun } from "../../../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../../../src/kernel/agent/session/threads.ts";
import { registerLarkAsks } from "../../../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { rememberPerson } from "../../../../../../src/adapters/channels/lark/identity/lark-people.ts";
import { setLarkClient } from "../../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { aiLoginChannel } from "../../../../../../src/kernel/agent/accounts/channel-points.ts";
import { credentialConfirmChannel } from "../../../../../../src/kernel/agent/credentials/channel-points.ts";

/**
 * The credential question and the AI login card after their kernel callers went through extension points
 * (credentials/channel-points.ts, accounts/channel-points.ts, registered by hooks/command-cards.ts): with the Feishu
 * module on, the question, the holder's cards and the login card equal what the code before produced
 * (fixtures/*.json, generated on 2af782d69 with CAPTURE_COMMAND_CARDS=1, when the kernel called identity/ directly).
 */
const capture = !!process.env.CAPTURE_COMMAND_CARDS;
const dir = new URL("./fixtures/", import.meta.url);
function same(name: string, actual: unknown) {
  const file = new URL(name + ".json", dir);
  const value = JSON.parse(JSON.stringify(actual));
  if (capture) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
    return;
  }
  expect(value).toEqual(JSON.parse(readFileSync(file, "utf8")));
}
/** The AI login card as the kernel reaches it now; the fixture came from identity/lark-ai-login.ts called directly. */
const login = () => aiLoginChannel()!;

let app: Awaited<ReturnType<typeof testApp>>;
const calls: { api: string; args: unknown }[] = [];
const members = vi.fn();
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T11:00:00Z"));
  app = await testApp();
  app.config.timezone = "Asia/Shanghai";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  await createUser(app, { id: "holder", name: "持有人甲" });
  await linkIdentity(app, "holder", "lark", "ou_holder");
  await rememberPerson(app, { botOpenId: "ou_holder", cliOpenId: "ou_cli_holder", name: "持有人甲" });
  calls.length = 0;
  const record = (api: string) => async (args: { data?: { content?: string } }) => {
    calls.push({ api, args: args.data?.content ? { ...args, data: { ...args.data, content: JSON.parse(args.data.content) } } : args });
    return { code: 0, data: { message_id: `om_${calls.length}` }, image_key: "img_qr" };
  };
  members.mockResolvedValue({ data: { items: [{ member_id: "ou_holder" }], has_more: false } });
  setLarkClient({ im: { message: { create: record("create"), reply: record("reply"), patch: record("patch") }, chatMembers: { get: members, create: record("invite") }, image: { create: record("image") } },
    request: record("request") } as never);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); setLarkClient(null); app.db.close(); });

/** Ask, run, thread and interaction ids are random; the card's own message ids are counted. */
function stable(value: unknown, idsInOrder: string[]) {
  let text = JSON.stringify(value);
  idsInOrder.forEach((id, i) => { text = text.split(id).join(`<id${i + 1}>`); });
  return JSON.parse(text.replace(/ci0[0-9a-z]{15,}/g, "<interaction>"));
}

it.each([
  { name: "credential-group", channel: "lark", group: true },
  { name: "credential-web", channel: "web", group: false },
])("凭据确认：$name 的提问、私聊卡和群里提醒等于迁移前", async ({ name, channel, group }) => {
  registerLarkAsks(app, () => "ou_owner");
  expect(credentialConfirmChannel()).toBeDefined();
  const thread = await createThread(app, { userId: "owner", title: "核对项目 A", key: "oc_trigger#topic", channel, spaceId: "personal", settings: { group } });
  const r = await createRun(app, { userId: "owner", kind: "ask", title: "核对项目", input: { conversationId: thread.id } });
  const controller = new AbortController();
  const waiting = confirmCredential(app, r.id, "owner", "holder", "sample:key", "project:A", "sample show 'project A'", controller.signal);
  await vi.waitFor(async () => expect(await listAsks(app, { userId: "holder", status: "pending" })).toHaveLength(1));
  const ask = (await listAsks(app, { userId: "holder", status: "pending" }))[0];
  await vi.waitFor(() => expect(calls.some((c) => c.api === "create")).toBe(true));
  if (group) await vi.waitFor(() => expect(calls.some((c) => c.api === "request")).toBe(true));
  await answerAsk(app, ask.id, { by: "holder", approved: true, choice: 0 });
  expect(await waiting).toBe(true);
  const { expiresAt: _, sentAt: __, ...context } = JSON.parse((await one<{ context: string }>(app.db, "select context from asks where id = ?", ask.id))!.context) as Record<string, unknown>;
  same(name, stable({ question: ask.question, options: ask.options, ui: ask.ui, context, calls: calls.filter((c) => c.api !== "patch"), members: members.mock.calls.length }, [ask.id, r.id, thread.id]));
});

it("AI 登录卡：私聊、群里只给发起人看、话题里另发提示，和状态消息的去处等于迁移前", async () => {
  await createUser(app, { id: "ann", name: "小安" });
  await linkIdentity(app, "ann", "lark", "ou_ann");
  const group = await createThread(app, { userId: "ann", title: "群", key: "oc_group#om_root", channel: "lark", spaceId: "personal", settings: { group: true } });
  const chat = await createThread(app, { userId: "ann", title: "私聊", key: "oc_dm", channel: "lark", spaceId: "personal", settings: { group: false } });
  const web = await createThread(app, { userId: "ann", title: "网页", key: null, channel: "web", spaceId: "personal", settings: {} });
  const wheres = {
    private: { userId: "ann" },
    group: { userId: "ann", thread: group, replyTo: "om_ask", inThread: true, senderId: "ou_sender" },
    chat: { userId: "ann", thread: chat, replyTo: "om_ask", inThread: false },
    web: { userId: "ann", thread: web },
    nobody: { userId: "owner" },
  };
  const out: Record<string, unknown> = {};
  for (const [key, where] of Object.entries(wheres)) {
    calls.length = 0;
    const reachable = await login().reachable(app, where);
    const card = await login().card(app, where, "示例 AI", "请用自己的账号授权，完成后这次运行会继续。", { url: "https://auth.example.test/device", code: "WXYZ-1234" } as never, key === "group")
      .then(() => "ok", (e: Error) => e.message);
    const qr = await login().card(app, where, "示例 AI", "扫码授权", { qr: "data:image/png;base64," + Buffer.from("png").toString("base64") } as never).then(() => "ok", (e: Error) => e.message);
    const nothing = await login().card(app, where, "示例 AI", "无", {} as never).then(() => "ok", (e: Error) => e.message);
    const status = await login().status(app, where, "示例 AI 登录等待已超时。");
    out[key] = { reachable, card, qr, nothing, status, calls: [...calls] };
  }
  same("ai-login", stable(out, [group.id, chat.id, web.id]));
});
