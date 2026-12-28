import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember } from "../../../../src/core/users.ts";
import { createRun, getRun, __testHandlers, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import { setChatSettings } from "../../../../src/kernel/agent/session/threads.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as jobs from "../../../../src/kernel/agent/jobs.ts";
import * as files from "../../../../src/context/sources/import.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { pollOwnerCommands } from "../../../../src/adapters/channels/lark/bot/lark-commands.ts";
import { askAsGuest } from "../../../../src/adapters/channels/lark/bot/lark-guest.ts";
import { getKb } from "../../../../src/adapters/channels/lark/knowledge/bases.ts";
import { scheduleScout } from "../../../../src/adapters/channels/lark/docs/lark-knowledge.ts";
import { persistChatMessages, sourceMessages } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { captureSpace, ownerCaptureSpaces } from "../../../../src/kernel/identity/capture-space.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const member = "writer";
const personal = personalSpaceId(member);
const shop = "shop";
const chat = "oc_shop";
const later = "other";
const answer = (text: string) => ({ text, profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>);

afterEach(async () => {
  setLarkCliForTests(null);
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  await createUser(app, { id: member, name: "小林" });
  await createSpace(app, { id: shop, name: "示例商城" });
  await createSpace(app, { id: later, name: "项目 B" });
  await setChatSettings(app, "lark", chat, { spaceId: shop });
  const model = vi.spyOn(runner, "runRole").mockResolvedValue(answer("已查过"));
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  const stored = (job: Run) => one(app.db, "select user_id, space_id from runs where id=?", job.id);
  const guest = async (id: string, groupSpace?: string) => (await askAsGuest(app, {
    messageId: id, senderId: "ou_guest", senderName: "小王", chatId: chat, chatType: groupSpace ? "group" : "p2p",
    text: "退款多久到账", fromApp: false, groupSpace,
  }))!;
  app.config.ai.decision.gatekeeper = false;
  testLarkConfig(app).guests.spaces = [];
  return { app, handle, stored, guest, model };
}

it("飞书按发送者搜索漏消息时，翻完单聊各页，只处理本人发给别人的指令一次", async () => {
  const { app } = await setup();
  testLarkConfig(app).commands.enabled = true;
  await run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_bot')");
  const message = (id: string, sender: string, chatId = chat) => ({
    message_id: id, chat_id: chatId, msg_type: "text", content: "/ai拉群 排查登录问题",
    sender: { id: sender }, create_time: String(Date.now()),
  });
  const pages = [
    [message("om_other", "ou_other")],
    [message("om_unknown", "")],
    [message("om_bot", "ou_local", "oc_bot")],
    [message("om_group", "ou_local")],
  ];
  setLarkCliForTests(async args => {
    if (args[0] === "auth") return { identities: { user: { openId: "ou_local" } } };
    expect(args[args.indexOf("--chat-type") + 1]).toBe("p2p");
    if (args.includes("--sender")) return { data: { messages: [], has_more: false } };
    const page = args.includes("--page-token") ? Number(args[args.indexOf("--page-token") + 1]) : 0;
    return { data: { messages: pages[page], has_more: page + 1 < pages.length, page_token: String(page + 1) } };
  });
  expect(await pollOwnerCommands(app)).toBe(1);
  expect(await pollOwnerCommands(app)).toBe(0);
  const jobs = await all<{ id: string }>(app.db, "select id from runs where kind='lark-command'");
  expect(jobs).toHaveLength(1);
  expect((await getRun(app, jobs[0]!.id)).input).toMatchObject({ kind: "group", messageId: "om_group", ownerOpenId: "ou_local" });
});

it("私聊指令延迟五分钟才搜到时仍能处理，升级不扩大旧窗口，最多回看十五分钟", async () => {
  const { app } = await setup();
  testLarkConfig(app).commands.enabled = true;
  const minute = 60_000;
  const at = Math.floor(Date.now() / minute) * minute;
  await run(app.db, "insert into kv(key,value) values('lark_cmd_since_ms',?)", String(at - minute));
  const now = vi.spyOn(Date, "now").mockReturnValue(at);
  const starts: number[] = [];
  setLarkCliForTests(async args => {
    if (args[0] === "auth") return { identities: { user: { openId: "ou_local" } } };
    const start = Date.parse(args[args.indexOf("--start") + 1]!);
    starts.push(start);
    const visible = Date.now() >= at + 5 * minute && start <= at;
    return { data: { has_more: false, messages: visible ? [{
      message_id: "om_late", chat_id: chat, msg_type: "text", content: "/ai拉群",
      sender: { id: "ou_local" }, create_time: String(at),
    }] : [] } };
  });
  for (const minutes of [0, 4, 5, 6, 16]) {
    now.mockReturnValue(at + minutes * minute);
    expect(await pollOwnerCommands(app)).toBe(minutes === 5 ? 1 : 0);
  }
  expect(starts[0]).toBe(at - 3 * minute);
  expect(starts.at(-1)).toBe(at + minute);
});

it("私聊指令记录本人和发指令的登录，切换飞书账号后不读原来的私聊", async () => {
  const { app, model, stored, handle } = await setup();
  testLarkConfig(app).commands.enabled = true;
  let login = "ou_local";
  const calls: string[][] = [];
  setLarkCliForTests(async args => {
    if (args[0] === "auth") return { identities: { user: { openId: login } } };
    calls.push(args);
    return { data: { has_more: false, messages: [{ message_id: "om_cmd", chat_id: chat, msg_type: "text", content: "/ai 核对退款",
      sender: { id: login }, create_time: String(Date.now()) }] } };
  });
  expect(await pollOwnerCommands(app)).toBe(1);
  const job = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='lark-command'"))!.id);
  expect(await stored(job)).toEqual({ user_id: "owner", space_id: shop });
  calls.length = 0;
  login = "ou_another";
  await expect(handle(job)).rejects.toThrow("登录已变化");
  await run(app.db, "update runs set user_id=? where id=?", member, job.id);
  await expect(handle(job)).rejects.toThrow("主人");
  expect(model).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
});

it("私聊指令生成回复期间换登录，不能再以新账号发出", async () => {
  const { app, model, handle } = await setup();
  let login = "ou_local";
  const sent: string[][] = [];
  setLarkCliForTests(async args => {
    if (args[0] === "auth") return { identities: { user: { openId: login } } };
    if (args.includes("+chat-messages-list")) return { data: { messages: [], has_more: false } };
    sent.push(args);
    return {};
  });
  const job = await createRun(app, { kind: "lark-command", userId: "owner", spaceId: shop, title: "代回", input: {
    ownerOpenId: login, kind: "ai", chatId: chat, chatName: "示例商城", messageId: "om_cmd", at: Date.now(), text: "回复已收到",
  } });
  model.mockImplementationOnce(async () => { login = "ou_another"; return answer("已收到"); });
  await expect(handle(job)).rejects.toThrow("登录已变化");
  expect(model).toHaveBeenCalledWith(app, expect.objectContaining({ userId: "owner", spaceId: shop }));
  expect(sent).toEqual([]);
});

it("访客用机器人的账号处理，门卫和回答者都只能读排队时已开放的空间", async () => {
  const { app, model, stored, guest, handle } = await setup();
  testLarkConfig(app).guests.fullAccess = false;
  const job = await guest("om_q", shop);
  expect(await stored(job)).toEqual({ user_id: "owner", space_id: shop });
  testLarkConfig(app).guests.spaces = [later];
  testLarkConfig(app).guests.fullAccess = true;
  model.mockResolvedValueOnce(answer('{"verdict":"answer"}'));
  await expect(handle(job)).resolves.toMatchObject({ verdict: "answer" });
  for (const role of ["gatekeeper", "guest"]) expect(model).toHaveBeenCalledWith(app, expect.objectContaining({
    role, userId: "owner", spaceId: shop, spaces: [shop], readScope: [shop],
  }));
  expect(model.mock.calls[1][1].fullAccess).toBe(false);
});

it("群换空间、撤销开放或有人把访客任务换成成员账号，都不能沿用旧范围", async () => {
  const { app, model, guest, handle } = await setup();
  const group = await guest("om_g", shop);
  await setChatSettings(app, "lark", chat, { spaceId: later });
  await expect(handle(group)).resolves.toMatchObject({ verdict: "ignore" });
  testLarkConfig(app).guests.spaces = [shop];
  const direct = await guest("om_d");
  testLarkConfig(app).guests.spaces = [];
  await expect(handle(direct)).resolves.toMatchObject({ verdict: "ignore" });
  await run(app.db, "update runs set user_id=? where id=?", member, direct.id);
  await expect(handle(direct)).rejects.toThrow("主人");
  expect(model).not.toHaveBeenCalled();
});

it("访客回答生成后发现空间已关闭，不返回答案", async () => {
  const { app, guest, model, handle } = await setup();
  testLarkConfig(app).guests.spaces = [shop];
  const job = await guest("om_reply");
  model.mockResolvedValueOnce(answer('{"verdict":"answer"}')).mockImplementationOnce(async () => {
    testLarkConfig(app).guests.spaces = [];
    return answer("仅供测试的材料");
  });
  const result = await handle(job);
  expect(model).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({ verdict: "ignore" });
  expect(result).not.toHaveProperty("answer");
});

it("知识库建议只认本人的全库任务，错误的排队记录不能挡住新任务", async () => {
  const { app, handle, stored, model } = await setup();
  testLarkConfig(app).knowledge.autoApply = "off";
  await run(app.db, "insert into wiki_spaces(id,name,status,discovered_at) values('kb-a','退款说明','new',?)", new Date().toISOString());
  const old = await createRun(app, { kind: "kb-scout", userId: member, spaceId: personal, title: "旧任务", input: { kbIds: ["kb-a"] } });
  const limited = await createRun(app, { kind: "kb-scout", userId: "owner", spaceId: "personal", title: "只看商城", input: { spaces: [shop], kbIds: ["kb-a"] } });
  await expect(handle(old)).rejects.toThrow("本机账号");
  await expect(handle(limited)).rejects.toThrow("全部空间");
  expect(model).not.toHaveBeenCalled();
  const job = await getRun(app, (await scheduleScout(app))!);
  expect(await stored(job)).toEqual({ user_id: "owner", space_id: "personal" });
  expect(await scheduleScout(app)).toBeNull();
  const propose = (runId: string, userId: string) => callTool({
    app, runId, userId, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "kb-scout",
  }, "propose_knowledge_mapping", { kb: "kb-a", action: "map", space: shop, reason: "归入示例商城" });
  expect((await propose(old.id, "owner")).isError).toBe(true);
  expect((await propose(limited.id, "owner")).isError).toBe(true);
  expect((await propose(job.id, member)).isError).toBe(true);
  expect((await getKb(app, "kb-a"))?.status).toBe("new");
  expect((await propose(job.id, "owner")).isError).toBe(false);
  expect(await getKb(app, "kb-a")).toMatchObject({ status: "proposed", proposal: { runId: job.id, space: shop } });
});

async function attachment(spaceId = shop) {
  const { app, handle, stored } = await setup();
  if (spaceId === shop) await addMember(app, shop, member, "editor");
  const messageId = "om_note";
  const file = "refund.md";
  mkdirSync(app.filesDir, { recursive: true });
  writeFileSync(join(app.filesDir, file), "# 退款说明\n按订单状态核对。");
  const resources = new Map([[messageId, { file_note: { type: "file", file, name: file, parse: { status: "pending" as const } } }]]);
  await persistChatMessages(app, {
    chatId: chat, userId: member, name: "示例商城", spaceId, resources,
    messages: [{ message_id: messageId, chat_id: chat, msg_type: "file", content: '<file key="file_note" name="refund.md"/>', create_time: String(Date.now()) }],
  });
  const job = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='lark-resource-parse'"))!.id);
  const material = () => one(app.db, "select space_id from sources where uri=?", `lark:${chat}/${messageId}/file_note/${file}`);
  const original = async () => (await one<{ text: string }>(app.db, "select text from sources where kind='chat' and space_id=?", spaceId))!.text;
  return { app, job, handle, stored, material, original };
}

it("采集成员自己的附件时，解析器和后续整理都沿用该成员", async () => {
  const { app, job, handle, stored, material, original } = await attachment(personal);
  const prepare = vi.spyOn(files, "prepareFileImport");
  expect(await stored(job)).toEqual({ user_id: member, space_id: personal });
  await expect(handle(job)).resolves.toHaveProperty("sourceId");
  expect(prepare.mock.calls[0][3]).toMatchObject({ user: member });
  expect(await material()).toEqual({ space_id: personal });
  expect(await original()).toContain("src:");
  expect(await all(app.db, "select user_id,space_id from runs where kind='ingest'")).toEqual([{ user_id: member, space_id: personal }]);
});

it("同一群先后采进成员个人空间和团队，附件只写回最初的那一份，重放也不跨空间挂引用", async () => {
  const { app, job, handle, original, material } = await attachment(personal);
  expect(await captureSpace(app, "lark", chat, member)).toBe(personal);
  expect(await all(app.db, "select space_id from sources where kind='chat'")).toEqual([{ space_id: personal }]);
  const capture = async () => persistChatMessages(app, {
    chatId: chat, spaceId: await captureSpace(app, "lark", chat, "owner"), name: "示例商城",
    messages: [{ message_id: "om_note", chat_id: chat, msg_type: "file", content: '<file key="file_note" name="refund.md"/>', create_time: "1700000000000" }],
  });
  const team = (await capture()).id!;
  expect(team).not.toBe(job.input.sourceId);
  expect(await one(app.db, "select space_id from sources where id=?", team)).toEqual({ space_id: shop });
  const result = await handle(job);
  expect(result).toHaveProperty("sourceId");
  expect(await material()).toEqual({ space_id: personal });
  expect(await original()).toContain("src:");
  expect((await capture()).id).toBe(team);
  expect((await one<{ text: string }>(app.db, "select text from sources where id=?", team))!.text).not.toContain("src:");
  const file = async (id: string) => (await sourceMessages(app, id)).messages[0].resources.file_note;
  expect(await file(team)).not.toHaveProperty("sourceId");
  expect(await file(team)).not.toHaveProperty("parse");
  expect(await file(String(job.input.sourceId))).toMatchObject(result as { sourceId: string });
  expect(await all(app.db, "select user_id from runs where kind='lark-resource-parse'")).toEqual([{ user_id: member }]);
});

it("没有绑定的群只有成员的个人副本时，本人采集另存一份", async () => {
  const { app, job } = await attachment(personal);
  await setChatSettings(app, "lark", chat, { spaceId: undefined });
  expect(await captureSpace(app, "lark", chat, "owner")).toBe("personal");
  expect((await ownerCaptureSpaces(app, "lark", [chat])).get(chat)).toBe("personal");
  expect(await captureSpace(app, "lark", chat, member)).toBe(personal);
  expect((await persistChatMessages(app, {
    chatId: chat, spaceId: "personal", name: "示例商城",
    messages: [{ message_id: "om_more", chat_id: chat, msg_type: "text", content: "新消息", create_time: "1700000000000" }],
  })).id).not.toBe(job.input.sourceId);
  expect(await one(app.db, "select space_id from sources where id=?", String(job.input.sourceId))).toEqual({ space_id: personal });
});

it("旧个人附件没有记录账号时按空间主人处理，其他账号不能重试", async () => {
  const { app, job, handle, stored } = await attachment(personal);
  await run(app.db, "update runs set user_id='owner' where id=?", job.id);
  await expect(handle(job)).rejects.toThrow("采集账号");
  const { capturedBy: _capture, ...legacy } = job.input;
  await run(app.db, "update runs set user_id=null, beneficiary_id=null, identity_id=null, scope=null, input=? where id=?", JSON.stringify(legacy), job.id);
  await handle(await getRun(app, job.id));
  expect(await stored(job)).toEqual({ user_id: member, space_id: personal });
});

it("附件转换期间撤回成员的空间权限，保留原消息和文件，不存解析结果", async () => {
  const { app, job, handle, material, original } = await attachment();
  const before = await original();
  const read = files.prepareFileImport;
  vi.spyOn(files, "prepareFileImport").mockImplementationOnce(async (...args) => {
    const source = await read(...args);
    await removeMember(app, shop, member);
    return source;
  });
  await expect(handle(job)).rejects.toThrow();
  expect(await material()).toBeFalsy();
  expect(await original()).toBe(before);
  expect(await one(app.db, "select id from runs where kind='ingest'")).toBeFalsy();
});

it("转换期间原聊天被移到其他空间，不能在新旧空间写入附件或引用", async () => {
  const { app, job, handle, material } = await attachment();
  const read = files.prepareFileImport;
  vi.spyOn(files, "prepareFileImport").mockImplementationOnce(async (...args) => {
    const source = await read(...args);
    await run(app.db, "update sources set space_id=? where kind='chat' and space_id=?", later, shop);
    return source;
  });
  await expect(handle(job)).resolves.toMatchObject({ quiet: true, skipped: "附件已变化" });
  expect(await material()).toBeFalsy();
  expect((await one<{ text: string }>(app.db, "select text from sources where kind='chat' and space_id=?", later))?.text).not.toContain("src:");
});

it("附件写入的最后一步失败，材料、原消息引用和后续任务一起回滚", async () => {
  const { app, job, handle, material, original } = await attachment();
  const before = await original();
  const ingest = jobs.scheduleIngest;
  vi.spyOn(jobs, "scheduleIngest").mockImplementationOnce(async (...args) => {
    await ingest(...args);
    expect(await material()).toEqual({ space_id: shop });
    expect(await original()).toContain("src:");
    throw new Error("测试中断");
  });
  await expect(handle(job)).rejects.toThrow("测试中断");
  expect(await material()).toBeFalsy();
  expect(await original()).toBe(before);
  expect(await one(app.db, "select id from runs where kind='ingest'")).toBeFalsy();
  const row = (await one<{ resources: string }>(app.db, "select resources from lark_messages where message_id='om_note'"))!;
  expect(JSON.parse(row.resources).file_note.parse).toMatchObject({ status: "failed", runId: job.id });
});

it("成员自己接受指定知识库后仅获该项简介和目标空间，建议不自动应用", async () => {
  const { app, handle, model } = await setup();
  const { kbAction } = await import("../../../../src/adapters/channels/lark/docs/lark-knowledge.ts");
  const { answerAsk } = await import("../../../../src/kernel/asks/asks.ts");
  testLarkConfig(app).knowledge.autoApply = "all";
  await addMember(app, shop, member, "editor");
  await run(app.db, "insert into wiki_spaces(id,name,status,discovered_at) values('kb-team','退款说明','new',?)", new Date().toISOString());
  const assign = () => kbAction(app, "kb-team", { action: "assign", userId: member, space: shop });
  await expect(assign()).rejects.toThrow();
  await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'lark.knowledge.suggest','global','','allow',?,'owner')", member, new Date().toISOString());
  const { askId } = await assign() as { askId: string };
  await expect(answerAsk(app, askId, { by: "owner", choice: 0 })).rejects.toThrow();
  await answerAsk(app, askId, { by: member, choice: 0 });
  const row = await one<{ id: string }>(app.db, "select id from runs where kind='kb-scout' and user_id=?", member);
  const job = await getRun(app, row!.id);
  await handle(job);
  expect(model).toHaveBeenCalledWith(app, expect.objectContaining({ userId: member, spaces: [shop], task: expect.stringContaining("退款说明") }));
  expect(model.mock.calls[0][1].task).not.toContain("项目 B");
  const propose = (space: string) => callTool({ app, runId: job.id, userId: member, spaceId: shop, spaces: null, tools: null, actor: "agent", role: "kb-scout" },
    "propose_knowledge_mapping", { kb: "kb-team", action: "map", space, reason: "退款说明归入商城" });
  expect((await propose(later)).isError).toBe(true);
  expect((await propose(shop)).text).toContain("等本人确认");
  expect(await getKb(app, "kb-team")).toMatchObject({ status: "proposed", proposal: { space: shop } });
});
