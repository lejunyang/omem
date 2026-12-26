import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { automaticReadingTier } from "../../../../src/context/sources/intake/reading-tier.ts";
import { appendToSource, getSource, type Source } from "../../../../src/context/sources/store.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity } from "../../../../src/core/users.ts";
import { now } from "../../../../src/core/util.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
let chat: Source;
let chatId: string;
let sequence = 0;
const spaceId = "team";
const day = 86400_000;
const read = (userId: string, from = 1) => automaticReadingTier(app, chat, userId, from);
const item = (refs: string[] = []) => upsertItem(app, undefined, { spaceId, userId: "owner", title: "项目 A 验收", sourceRefs: refs }, "user");
async function profile(fields: Record<string, unknown>) {
  const ctx: ToolContext = { app, runId: null, spaceId, spaces: null, tools: null, actor: "agent", userId: "owner", role: "ingest" };
  const result = await callTool(ctx, "update_profile", { subject: `chat:${chatId}`, refs: [`src:${chat.id}#L1`], ...fields });
  expect(result.isError, result.text).toBe(false);
}
async function message(line: number, sender: string, opts: { days?: number; kind?: string; mention?: string } = {}) {
  await run(app.db, `insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,mentions,create_ms)
    values(?,?,?,?,?,?,?,?)`, `om_${chatId}_${line}`, chatId, chat.id, line, sender, opts.kind ?? "user",
    JSON.stringify(opts.mention ? [{ id: opts.mention }] : []), Date.now() - (opts.days ?? 0) * day);
}

beforeAll(async () => {
  app = await testApp();
  await createSpace(app, { id: spaceId, name: "项目 A" });
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, spaceId, "lin", "editor");
});
afterAll(() => app.db.close());
beforeEach(async () => {
  chatId = `oc_a${++sequence}`;
  const { id } = await appendToSource(app, { spaceId, kind: "chat", uri: `lark:${chatId}`, title: "项目 A 群", lines: ["小王负责验收", "小林收到了"] });
  chat = await getSource(app, id);
});

it("本人没有发言，绑着自己的未结事项也跟，结了就按参与情况算", async () => {
  const task = await item([`src:${chat.id}#L1`]);
  expect(await read("owner")).toEqual({ tier: "follow", reason: "有未结事项关联这份材料" });
  expect((await read("lin")).tier).toBe("digest");
  await upsertItem(app, task.id, { status: "done" }, "user");
  expect((await read("owner")).tier).toBe("digest");
});

it("事项关注另加的群也由事项跟进", async () => {
  await saveContext(app, { kind: "item", name: "项目 A", itemId: (await item()).id, chats: [chatId], added: [chatId] });
  expect(await read("owner")).toEqual({ tier: "follow", reason: "有未结事项在跟这个会话" });
  expect((await read("lin")).tier).toBe("digest");
});

it("关注只在生效时为设置的人升档，默认关注只看未结的问题", async () => {
  const watch = await saveContext(app, { kind: "place", name: "项目 A", userId: "lin", chats: [chatId] });
  expect(await read("lin")).toEqual({ tier: "follow", reason: "有生效的关注在看这个会话" });
  expect((await read("owner")).tier).toBe("digest");
  await saveContext(app, { id: watch.id, kind: watch.kind, name: watch.name, status: "paused" });
  expect((await read("lin")).tier).toBe("digest");
  const inbox = await saveContext(app, { kind: "default", userId: "owner", name: "有人找你" });
  await run(app.db, `insert into listen_problems(id,context_id,chat_id,title,state,created_at,updated_at)
    values('p',?,?,'项目 A','waiting',?,?)`, inbox.id, chatId, now(), now());
  expect(await read("owner")).toEqual({ tier: "follow", reason: "这个会话有还在跟的问题" });
  expect((await read("lin")).tier).toBe("digest");
  await run(app.db, "update listen_problems set state='closed' where id='p'");
  expect((await read("owner")).tier).toBe("digest");
});

it("持续跟进只在这一轮还盯着会话时升档", async () => {
  const context = await saveContext(app, { kind: "situation", name: "项目 A", userId: "owner" });
  await run(app.db, `insert into situation_instances(id,context_id,user_id,item_id,conversation_id,space_id,title,status,started_at,window_until,current,chat_id)
    values('r',?,'owner',?,'c',?,'项目 A','active',?,?,'',?)`, context.id, (await item()).id, spaceId, now(), new Date(Date.now() + day).toISOString(), chatId);
  expect(await read("owner")).toEqual({ tier: "follow", reason: "这个会话有正在进行的持续跟进" });
  expect((await read("lin")).tier).toBe("digest");
  await run(app.db, "update situation_instances set status='ended' where id='r'");
  expect((await read("owner")).tier).toBe("digest");
});

it.each(["works_on", "key_in"])("发言人的 %s 只给对应事项的主人升档，只看本批发言，@ 到的人不算发言人", async aspect => {
  await message(1, "ou_wang");
  await message(2, "ou_lin", { mention: "ou_wang" });
  const task = await item();
  await profile({ subject: "person:ou_wang", aspect, item_id: task.id, topic: "项目 A", text: "小王负责验收" });
  expect(await read("owner")).toEqual({ tier: "follow", reason: "本批发言人正在做未结事项或是其中的关键人" });
  expect((await read("lin")).tier).toBe("digest");
  expect((await read("owner", 2)).tier).toBe("digest");
  await upsertItem(app, task.id, { status: "done" }, "user");
  expect((await read("owner")).tier).toBe("digest");
});

it("近 14 天发言和被 @ 算参与，成员身份、过期的发言与早先的采集标记都不算", async () => {
  await linkIdentity(app, "lin", "lark", "ou_member");
  await run(app.db, "insert into lark_people(name,cli_open_id,bot_open_id,updated_at) values('小林','ou_capture','ou_member',?)", now());
  await run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values(?,'lin',?)", chatId, now());
  await run(app.db, "insert into lark_cursors(chat_id,name,chat_mode,last_time,last_ids,updated_at,involved) values(?,'项目 A','group',?,'[]',?,1)", chatId, Date.now(), now());
  await message(1, "ou_me", { kind: "owner", days: 15, mention: "ou_capture" });
  expect((await read("owner")).tier).toBe("digest");
  expect((await read("lin")).tier).toBe("digest");
  await message(2, "ou_wang", { days: 13, mention: "ou_capture" });
  expect(await read("lin")).toEqual({ tier: "normal", reason: "近 14 天在这个会话发过言或被 @ 过" });
  expect((await read("owner")).tier).toBe("digest");
  await message(3, "ou_me", { kind: "owner" });
  expect((await read("owner")).tier).toBe("normal");
});

it("成员自己采集的发言不算实例本人的参与", async () => {
  const { id } = await appendToSource(app, { spaceId: "personal-lin", kind: "chat", uri: chat.uri, title: chat.title, lines: ["小林发言"] });
  await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,create_ms) values('om_mine',?,?,1,'ou_member','owner',?)", chatId, id, Date.now());
  expect((await read("lin")).tier).toBe("normal");
  expect((await read("owner")).tier).toBe("digest");
});

it("先只填类型文字，后补机器可读代码，工作群才转常规", async () => {
  const fact = { aspect: "kind", text: "项目 A 的项目群" };
  await profile(fact);
  expect(await read("owner")).toEqual({ tier: "digest", reason: "近 14 天没有发言或被 @ 的记录" });
  await profile({ ...fact, kind_code: "project" });
  expect(await read("owner")).toEqual({ tier: "normal", reason: "群画像标为工作类" });
});

it("没有参与的通知群走汇总，被 @ 后转常规", async () => {
  await profile({ aspect: "kind", kind_code: "notice", text: "通知群" });
  expect(await read("owner")).toEqual({ tier: "digest", reason: "通知群，近 14 天没有发言或被 @ 的记录" });
  testLarkConfig(app).ownerOpenId = "ou_me";
  await message(1, "ou_bot", { kind: "app", mention: "ou_me" });
  expect((await read("owner")).tier).toBe("normal");
});

it("追加的日程按常规，事项直接引用后跟，工作线的引用不算", async () => {
  const { id } = await appendToSource(app, { spaceId, kind: "event", uri: "event:a", title: "项目 A", lines: ["周五验收"] });
  const source = await getSource(app, id);
  await upsertItem(app, undefined, { spaceId, userId: "owner", kind: "line", title: "项目 A", sourceRefs: [`src:${id}`] }, "user");
  expect((await automaticReadingTier(app, source, "owner", 1)).tier).toBe("normal");
  await item([`src:${id}#L1`]);
  expect((await automaticReadingTier(app, source, "owner", 1)).tier).toBe("follow");
  expect((await automaticReadingTier(app, source, "lin", 1)).tier).toBe("normal");
});
