import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../../helpers.ts";
import { run } from "../../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../../src/core/users.ts";
import { callTool } from "../../../../../src/agents/tools.ts";
import type { ToolContext } from "../../../../../src/kernel/tools/context.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { encodeQr, qrPng } from "../../../../../src/kernel/base/media/qr.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  setLarkClient(null);
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
});

async function setup(sender = "ou_member") {
  const app = await testApp();
  apps.push(app);
  const userId = (await createUser(app, { name: "小林", id: "member" })).id;
  await linkIdentity(app, userId, "lark", "ou_member", { kind: "alias" });
  const spaceId = "personal";
  const thread = await createThread(app, { userId, channel: "lark", spaceId, key: "oc_team#topic", settings: { group: true } });
  const message = await addMessage(app, thread.id, "user", "请用我的账号查询", null, { userId, externalId: "om_ask", larkSenderId: sender });
  const runId = (await createRun(app, { userId, kind: "ask", spaceId, title: "查订单", input: { userId, conversationId: thread.id, messageIds: [message] } })).id;
  await run(app.db, "update runs set status='running' where id=?", runId);
  const upload = vi.fn().mockResolvedValue({ image_key: "img_demo" });
  const create = vi.fn().mockResolvedValue({ code: 0, data: { message_id: "om_done" } });
  setLarkClient({ im: { image: { create: upload }, message: { create } } } as unknown as Parameters<typeof setLarkClient>[0]);
  const ctx: ToolContext = { app, userId, runId, spaceId, spaces: null, tools: new Set(["lark_send_file"]), actor: "agent", role: "assistant",
    commandHomeUser: userId, larkChats: ["oc_team"], commandSandbox: { workspace: { privateTmp: app.home, rw: [], ro: [] } } as unknown as ToolContext["commandSandbox"] };
  const send = (n = 1, extra = {}, overrides: Partial<ToolContext> = {}) => {
    writeFileSync(join(app.home, "login.png"), n ? qrPng(encodeQr("demo-" + n).modules) : "bad");
    return callTool({ ...ctx, ...overrides }, "lark_send_file", { path: "/tmp/login.png", user_id: "self_login_qr", ...extra });
  };
  return { send, upload, create };
}

it("keeps the group scope for ordinary files and sends at most three distinct login images to the verified sender", async () => {
  const { send, upload, create } = await setup();
  expect((await send(1, { user_id: "ou_member" })).isError).toBe(true);
  expect((await send()).text).toContain("第 1/3 张");
  expect((await send()).text).toContain("未重复");
  expect((await send(2)).text).toContain("第 2/3 张");
  expect((await send(3)).text).toContain("第 3/3 张");
  expect((await send(4)).isError).toBe(true);
  expect(upload).toHaveBeenCalledTimes(3);
  expect(create).toHaveBeenCalledTimes(3);
  for (const [arg] of create.mock.calls) expect(arg).toMatchObject({ params: { receive_id_type: "open_id" }, data: { receive_id: "ou_member", msg_type: "image" } });
});

it("never falls back to the group, a guest, another account, a draft or a background task", async () => {
  const { send, upload } = await setup("ou_other");
  expect((await send()).isError).toBe(true);
  expect(upload).not.toHaveBeenCalled();
  const own = await setup();
  for (const extra of [{ chat_id: "oc_team" }, { reply_to: "om_ask" }, { only_to: ["小林"] }])
    expect((await own.send(1, extra)).isError).toBe(true);
  for (const ctx of [{ larkDraft: true }, { role: "guest" }, { larkChats: [] }, { runId: null }, { commandHomeUser: "other" }, { larkBot: "other" }])
    expect((await own.send(1, {}, ctx)).isError).toBe(true);
  expect((await own.send(0)).isError).toBe(true);
  expect(own.upload).not.toHaveBeenCalled();
});

it("allows retry after failure, rejects concurrent deliveries and stops after five minutes", async () => {
  const { send, upload, create } = await setup();
  upload.mockRejectedValueOnce(new Error("offline"));
  expect((await send()).isError).toBe(true);
  const results = await Promise.all([send(), send()]);
  expect(results.filter(r => r.text.startsWith("已向提问人私发"))).toHaveLength(1);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);
  expect((await send(2)).isError).toBe(true);
  expect(create).toHaveBeenCalledTimes(1);
});
