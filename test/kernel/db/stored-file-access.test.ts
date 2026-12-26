import { it, expect } from "vitest";
import { addRunEvent, createRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { saveAttachment } from "../../../src/kernel/agent/run/attachments.ts";
import { persistChatMessages } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser, createApiToken, addMember, removeMember } from "../../../src/core/users.ts";
import { deleteSource, upsertSource } from "../../../src/context/sources/store.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

it("用材料、聊天上传者或运行的当前权限读取文件，包括压缩副本和历史附件", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  await createSpace(app, { id: "team", name: "团队" });
  const tokens = new Map<string, string>();
  for (const user of ["a", "b"]) {
    await createUser(app, { id: user, name: user });
    await addMember(app, "team", user, "editor");
    tokens.set(user, await createApiToken(app, user, "test"));
  }
  const get = async (name: string, user = "a") => (await server.inject({ url: "/api/files/" + name, headers: tokens.has(user) ? { authorization: "Bearer " + tokens.get(user) } : {} })).statusCode;
  const file = async (content: string) => (await saveAttachment(app, Buffer.from(content), "file.txt", undefined, "owner")).name;
  try {
    const pdf = await file("材料"), media = await file("插图"), copy = await file("压缩"), other = await file("个人"), orphan = await file("无归属");
    const source = await upsertSource(app, { spaceId: "team", kind: "doc", uri: "guide", title: "指引", text: "正文", meta: { original: pdf, media: { cover: media } } });
    await upsertSource(app, { spaceId: "personal-b", kind: "doc", uri: "private", title: "个人", text: "", meta: { original: other } });
    await run(app.db, "insert into file_variants(original,file,status,mode,original_bytes,created_at) values(?,?,'done','test',10,'2026-11-01')", pdf, copy);
    expect(await get(pdf)).toBe(200);
    await setVisibility(app, source.id, "restricted", ["b"]);
    for (const name of [pdf, media, copy, other, orphan]) {
      expect(await get(name)).toBe(404);
      expect(await get(name, "owner")).toBe(200);
    }
    expect(await get(copy, "b")).toBe(200);
    const chatFile = await file("群聊图片");
    await run(app.db, "insert into lark_messages(message_id,chat_id,create_ms,source_id,resources) values(?,?,?,?,?)", "demo-msg", "demo-chat", 1, source.id, JSON.stringify({ image: { file: chatFile } }));
    expect(await get(chatFile)).toBe(404);
    expect(await get(chatFile, "b")).toBe(200);
    const mine = await saveAttachment(app, Buffer.from("上传"), "image.png", "image/png", "a");
    expect(await get(mine.name)).toBe(200);
    expect(await get(mine.name, "b")).toBe(404);
    const forged = await server.inject({ method: "POST", url: "/api/ask", headers: { authorization: "Bearer " + tokens.get("a") }, payload: { text: "附件", attachments: [{ ...mine, name: other, label: "图" }] } });
    expect(forged.statusCode).toBe(403);

    const sharedRun = await createRun(app, { kind: "ask", title: "共享运行", userId: "b", spaceId: "team", input: { spaces: ["team"] } });
    const image = await file("生成图"), attached = await file("历史附件");
    await addRunEvent(app, sharedRun.id, "image", { name: image });
    const thread = await createThread(app, { spaceId: "team", userId: "b", channel: "web" });
    await addMessage(app, thread.id, "user", "附件", sharedRun.id, { attachments: [{ name: attached }] });
    await addMessage(app, thread.id, "user", "旧引用", sharedRun.id, { attachments: [{ name: pdf }] });
    expect(await get(pdf)).toBe(404);
    await deleteSource(app, source.id);
    for (const name of [pdf, media, copy, chatFile]) {
      expect(await get(name)).toBe(404);
      expect(await get(name, "b")).toBe(404);
    }
    // The deleted material's files are gone for the owner too; one a message still has attached is not.
    for (const name of [media, chatFile]) expect(await get(name, "owner")).toBe(404);
    for (const name of [pdf, copy]) expect(await get(name, "owner")).toBe(200);
    // Simulate records written before the ownership index existed.
    await addRunEvent(app, sharedRun.id, "status", { note: "旧记录" });
    await run(app.db, "delete from stored_file_refs where origin in ('messages','run_events','sources')");
    for (const table of ["messages", "run_events", "sources"])
      await run(app.db, `insert into stored_file_backfill select ?,0,max(rowid) from ${table}`, table);
    for (const name of [image, attached]) expect(await get(name)).toBe(200);
    expect(await get(pdf)).toBe(404);
    await removeMember(app, "team", "a");
    for (const name of [image, attached]) {
      expect(await get(name)).toBe(404);
      expect(await get(name, "b")).toBe(200);
    }
  } finally { await server.close(); app.db.close(); }
});

it("同一群消息的各人聊天副本与解析材料分别授权附件", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    for (const id of ["a", "b"]) await createUser(app, { id, name: id });
    const headers = { authorization: `Bearer ${await createApiToken(app, "b", "test")}` };
    const name = (await saveAttachment(app, Buffer.from("原始附件"), "file.txt", undefined, "owner")).name;
    const download = () => server.inject({ url: "/api/files/" + name, headers });
    const message = { message_id: "demo-file", msg_type: "file", content: "附件", create_time: "1770000000000" };
    const capture = (userId: string, sourceId?: string) => persistChatMessages(app, {
      chatId: "demo-group", name: "项目讨论", spaceId: "personal-" + userId, userId, messages: [message],
      resources: new Map([[message.message_id, { attachment: { type: "file", file: name, sourceId } }]]),
    });
    await capture("a");
    const chatB = await capture("b");
    expect((await download()).statusCode).toBe(200);
    const parsed = await upsertSource(app, { spaceId: "personal-a", kind: "doc", uri: "demo:parsed", title: "解析文档", text: "正文" });
    await capture("a", parsed.id);
    expect((await download()).statusCode).toBe(200);
    expect((await server.inject({ url: "/api/sources/" + parsed.id, headers })).statusCode).not.toBe(200);
    await deleteSource(app, chatB.id!);
    expect((await download()).statusCode).toBe(404);
    const thread = await createThread(app, { spaceId: "personal-b", userId: "b", channel: "web" });
    await addMessage(app, thread.id, "user", "以前的附件", null, { attachments: [{ name }] });
    expect((await download()).statusCode).toBe(404);
  } finally { await server.close(); app.db.close(); }
});
