import { afterEach, beforeEach, expect, it } from "vitest";
import { startServer } from "../../../../../src/app/http/server.ts";
import { setSubscribed } from "../../../../../src/adapters/channels/lark/personal/chats.ts";
import { createApiToken, createUser } from "../../../../../src/core/users.ts";
import { saveAgentSpec } from "../../../../../src/kernel/agent/prompt/specs.ts";
import { receive } from "../../../../../src/kernel/agent/session/inbox.ts";
import { chatSettings, setChatSettings } from "../../../../../src/kernel/agent/session/threads.ts";
import { saveRole } from "../../../../../src/kernel/identity/permissions.ts";
import { testApp } from "../../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const chatId = "oc_demo";
const channel = "lark";
beforeEach(async () => {
  app = await testApp();
  const role = await saveRole(app, { name: "管理设置", scope: "global", permissions: ["settings.manage"] });
  await createUser(app, { id: "member", name: "小王", role: role.id });
  const spec = { description: "答疑助手", tools: ["search"], prompt: "回答值班问题。" };
  saveAgentSpec(app, { ...spec, name: "duty", guest: {} }, "user");
  saveAgentSpec(app, { ...spec, name: "ordinary" }, "user");
  await setChatSettings(app, channel, chatId, { spec: "ordinary" });
});
afterEach(() => app.db.close());

it("本人在话题里绑定全群的访客档案，保留原回答者和其他机器人的设置", async () => {
  const group = { channel, chatId, isGroup: true, userId: "owner" };
  const settings = () => chatSettings(app, channel, chatId);
  const bound = await receive(app, { ...group, topicId: "topic", text: "/guest duty" });
  expect(bound.reply).toContain("duty");
  expect(bound.runId).toBeNull();
  expect(await settings()).toEqual({ spec: "ordinary", guestSpec: "duty" });
  expect((await receive(app, { ...group, text: "/guest" })).reply).toContain("duty");
  expect((await receive(app, { ...group, userId: "member", text: "/guest off" })).reply).toContain("只有本人");
  expect((await receive(app, { ...group, isGroup: false, text: "/guest off" })).reply).toContain("飞书群");
  expect((await receive(app, { ...group, text: "/guest ordinary" })).reply).toMatch(/guest|访客/);
  saveAgentSpec(app, { name: "pending", description: "答疑草稿", prompt: "回答值班问题。", status: "draft", tools: ["search"], guest: {} }, "user");
  expect((await receive(app, { ...group, text: "/guest pending" })).reply).toMatch(/草稿|启用/);
  expect((await settings()).guestSpec).toBe("duty");
  await receive(app, { ...group, channel: "lark:other", text: "/guest duty" });
  await receive(app, { ...group, text: "/guest off" });
  expect(await settings()).toEqual({ spec: "ordinary" });
  expect((await chatSettings(app, "lark:other", chatId)).guestSpec).toBe("duty");
});

it("群设置只允许本人改访客档案，单改档案保留采集策略，清空用 null", async () => {
  await setSubscribed(app, { chatId, name: "值班答疑群" }, true);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const put = (payload: object, headers = {}) => server.inject({ method: "PUT", url: `/api/lark/chats/${chatId}/policy`, payload, headers });
    const headers = { authorization: "Bearer " + await createApiToken(app, "member") };
    expect((await put({ policy: "store" }, headers)).statusCode).toBe(200);
    expect((await put({ guestSpec: "duty" }, headers)).statusCode).toBe(403);
    expect((await put({ guestSpec: "ordinary" })).statusCode).toBe(400);
    const expected = { own: "store", answering: { spec: "ordinary", guestSpec: "duty" } };
    expect((await put({ guestSpec: "duty" })).json().chat).toMatchObject(expected);
    expect((await server.inject("/api/lark/captured")).json().chats[0]).toMatchObject(expected);
    expect((await put({ guestSpec: null })).json().chat.answering).toEqual({ spec: "ordinary" });
    expect(await chatSettings(app, channel, chatId)).toEqual({ spec: "ordinary" });
  } finally {
    await server.close();
  }
});
