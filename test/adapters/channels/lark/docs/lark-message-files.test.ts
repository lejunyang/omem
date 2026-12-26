import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { callTool } from "../../../../../src/agents/tools.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { persistChatMessages, type ResourceRef } from "../../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { one, run } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

afterEach(() => setLarkCliForTests(null));

const at = String(Date.now() - 60_000);
const fileMsg = (id: string, key: string, name: string, type = "file") => ({
  message_id: id,
  chat_id: "oc_proj",
  msg_type: type,
  content: `<file key="${key}" name="${name}"/>`,
  create_time: at,
  sender: { id: "cli_other_bot", name: "数据机器人", sender_type: "app" },
});
/** What lark-cli's read of each message (with its resources) downloads. */
const files: Record<string, [key: string, file: string, body: string]> = {
  om_txt: ["file_txt", "a.txt", "activity_id 101 春季活动\nactivity_id 102 测试活动\n"],
  om_csv: ["file_csv", "a.csv", "activity_id,name\n101,春季活动\n"],
  om_video: ["file_vid", "v.mp4", "not really a video"],
};

async function setup() {
  const app = await testApp();
  await createSpace(app, { id: "proj", name: "项目 A" });
  await persistChatMessages(app, {
    chatId: "oc_proj",
    spaceId: "proj",
    name: "项目 A 需求群",
    messages: [fileMsg("om_txt", "file_txt", "明细.txt"), fileMsg("om_csv", "file_csv", "明细.csv"), fileMsg("om_video", "file_vid", "录屏.mp4", "media")],
    resources: new Map<string, Record<string, ResourceRef>>([
      ["om_txt", { file_txt: { type: "file", name: "明细.txt" } }],
      ["om_csv", { file_csv: { type: "file", name: "明细.csv" } }],
      ["om_video", { file_vid: { type: "media", name: "录屏.mp4" } }],
    ]),
  });
  const downloads: string[] = [];
  // Capture never downloaded them.
  setLarkCliForTests(async (args, cwd) => {
    if (args.includes("+messages-mget") && args.includes("--download-resources")) {
      const id = args[args.indexOf("--message-ids") + 1];
      downloads.push(id);
      const [key, file, body] = files[id];
      writeFileSync(join(cwd!, file), body);
      return { ok: true, data: { messages: [{ message_id: id, resources: [{ key, local_path: file }] }] } };
    }
    return { ok: true, data: {} };
  });
  const ctx = (spaces: string[] | null) => ({ app, runId: null, spaceId: "proj", spaces, tools: null, actor: "agent" as const, userId: "owner", larkChats: [] });
  return { app, ctx, downloads };
}

it("gives an agent a message's file as a source it can read, downloading it once", async () => {
  const { app, ctx, downloads } = await setup();
  try {
    const readOnly = { ...ctx(["proj"]), writable: [] };
    const denied = await callTool(readOnly, "lark_read", { command: ["im","+messages-resources-download","--message-id","om_txt","--file-key","file_txt"] });
    expect(denied.isError).toBe(true);
    expect(downloads).toEqual([]);
    const r = await callTool(ctx(["proj"]), "lark_message_file", { message_id: "om_txt" });
    expect(r.isError).toBe(false);
    const id = /src:(s\w+)/.exec(r.text)![1];
    const s = (await one<{ space_id: string; title: string; text: string }>(app.db, "select space_id, title, text from sources where id = ?", id))!;
    expect(s.space_id).toBe("proj");
    expect(s.title).toContain("明细");
    expect(s.text).toContain("测试活动");
    const refs = JSON.parse((await one<{ resources: string }>(app.db, "select resources from lark_messages where message_id = 'om_txt'"))!.resources);
    expect(refs.file_txt.sourceId).toBe(id);
    // Asked again (or through lark_read's download command): the same source, nothing downloaded again.
    const again = await callTool(readOnly, "lark_read", { command: ["im", "+messages-resources-download", "--message-id", "om_txt", "--file-key", "file_txt", "--type", "file", "--output", "/tmp/x.txt"] });
    expect(again.isError).toBe(false);
    expect(again.text).toContain(`src:${id}`);
    expect(downloads).toEqual(["om_txt"]);
  } finally {
    app.db.close();
  }
});

it("refuses a chat outside the run's spaces; a file it cannot parse or a video comes back as the file", async () => {
  const { app, ctx } = await setup();
  try {
    const out = await callTool(ctx(["personal"]), "lark_message_file", { message_id: "om_txt" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("不在本次任务");
    // Exercise the fallback regardless of which converters are installed on this machine.
    app.config.documents.engines = [];
    const csv = await callTool(ctx(["proj"]), "lark_message_file", { message_id: "om_csv" });
    expect(csv.isError).toBe(false);
    expect(csv.text).toContain("已下载到");
    const video = await callTool(ctx(["proj"]), "lark_message_file", { message_id: "om_video" });
    expect(video.isError).toBe(false);
    expect(video.text).toContain("不转写、不抽帧");
    expect(await one(app.db, "select 1 from sources where uri like 'lark:oc_proj/om_video/%'")).toBeFalsy();
    expect((await callTool(ctx(["proj"]), "lark_message_file", { message_id: "om_none" })).isError).toBe(true);
  } finally {
    app.db.close();
  }
});

it("an image known only by its key becomes an image source, copied where the run can open it", async () => {
  const { app, ctx } = await setup();
  try {
    // Not captured: no name, the key is all the context line has (`![Image](img_…)`).
    setLarkCliForTests(async (args, cwd) => {
      if (args.includes("--download-resources")) {
        writeFileSync(join(cwd!, "shot.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]));
        return { ok: true, data: { messages: [{ message_id: "om_img", chat_id: "oc_proj", resources: [{ key: "img_v3_abc", local_path: "shot.jpg" }] }] } };
      }
      if (args.includes("+messages-mget")) return { ok: true, data: { messages: [{ message_id: "om_img", chat_id: "oc_proj", msg_type: "image", content: "![Image](img_v3_abc)" }] } };
      return { ok: true, data: {} };
    });
    const r = await callTool({ ...ctx(["proj"]), runId: "r_img" }, "lark_message_file", { message_id: "om_img", file_key: "img_v3_abc" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("是图片");
    const id = /src:(s\w+)/.exec(r.text)![1];
    expect((await one<{ kind: string }>(app.db, "select kind from sources where id = ?", id))!.kind).toBe("image");
    expect(r.text).toContain(join(app.runsDir, "r_img", "scratch", "files"));
  } finally {
    app.db.close();
  }
});

it("saves an unarchived file fetched with a member's login in their own collection", async () => {
  const { app } = await setup();
  try {
    const { createUser, personalSpaceId } = await import("../../../../../src/core/users.ts");
    const { asLarkUser } = await import("../../../../../src/adapters/channels/lark/auth/lark-user.ts");
    const { messageFile } = await import("../../../../../src/adapters/channels/lark/messages/lark-message-files.ts");
    const { storeConnection } = await import("../../../../../src/kernel/identity/vault.ts");
    const { scopesFor } = await import("../../../../../src/kernel/identity/features.ts");
    const user = (await createUser(app, { id: "member", name: "项目成员" })).id;
    testLarkConfig(app).appId = "cli_example";
    await storeConnection(app, { userId: user, provider: "lark", accountId: "fixture", accountName: "项目成员",
      scopes: scopesFor("lark", ["messages"]), accessToken: "sample-token", expiresIn: 7200 });
    const own = personalSpaceId(user);
    const logins: (string | undefined)[] = [];
    setLarkCliForTests(async (args, cwd, login) => {
      logins.push(login);
      const msg = { ...fileMsg("om_private", "file_txt", "明细.txt"), chat_id: "oc_unbound" };
      if (!args.includes("--download-resources")) return { ok: true, data: { messages: [msg] } };
      writeFileSync(join(cwd!, "details.txt"), "成员上传的明细");
      return { ok: true, data: { messages: [{ ...msg, resources: [{ key: "file_txt", local_path: "details.txt" }] }] } };
    });
    const file = await asLarkUser(app, user, () => messageFile(app, "om_private", "file_txt", {
      user, space: id => id === own, chat: () => false, writable: [own],
    }));
    expect(logins).toEqual([user, user]);
    expect(await one(app.db, "select space_id from sources where id=?", file.sourceId!)).toEqual({ space_id: own });
  } finally {
    app.db.close();
  }
});

it("a member's turn saves a chat's attachment where the chat is filed, and those in the chat read it there", async () => {
  const { app, ctx } = await setup();
  try {
    const { createUser, linkIdentity } = await import("../../../../../src/core/users.ts");
    const { forgetReaders, readerAccess } = await import("../../../../../src/kernel/identity/chat-readers.ts");
    const { keepOriginal } = await import("../../../../../src/context/sources/import.ts");
    for (const [id, name, openId] of [["xiaowang", "小王", "ou_wang"], ["xiaolin", "小林", "ou_lin"], ["xiaozhou", "小周", "ou_zhou"]]) {
      await createUser(app, { id, name });
      await linkIdentity(app, id, "lark", openId);
    }
    // Feishu lists 小王 and 小林 in the group; 小林's history there starts after the message.
    await run(app.db, "insert into lark_chat_members(chat_id, user_id, since_ms, listed_at) values('oc_proj', 'xiaowang', null, ?1), ('oc_proj', 'xiaolin', ?2, ?1)", new Date().toISOString(), Date.now());
    await run(app.db, "insert into lark_chat_member_sync(chat_id, checked_at, ok) values('oc_proj', ?, 1)", new Date().toISOString());
    // The members have no Feishu login here; the file is kept already (the bot fetches it in a chat it is in).
    const local = join(app.home, "明细.txt");
    writeFileSync(local, files.om_txt[2]);
    await run(app.db, "update lark_messages set resources = ? where message_id = 'om_txt'", JSON.stringify({ file_txt: { type: "file", name: "明细.txt", file: await keepOriginal(app, local) } }));
    const as = (user: string, chats: string[] = []) => ({ ...ctx([`personal-${user}`]), userId: user, writable: [`personal-${user}`], larkChats: chats });

    // Not in the group: refused. In it by Feishu's list (asking elsewhere): saved in the group's space, not theirs.
    expect((await callTool(as("xiaozhou"), "lark_message_file", { message_id: "om_txt" })).isError).toBe(true);
    const r = await callTool(as("xiaowang"), "lark_message_file", { message_id: "om_txt" });
    expect(r.isError, r.text).toBe(false);
    const id = /src:(s\w+)/.exec(r.text)![1];
    expect((await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", id))!.space_id).toBe("proj");
    expect(JSON.parse((await one<{ resources: string }>(app.db, "select resources from lark_messages where message_id = 'om_txt'"))!.resources).file_txt.sourceId).toBe(id);
    expect((await callTool(as("xiaowang"), "read_source", { source: id })).text).toContain("测试活动");

    // The same original for the next one; a turn in the chat reads it even before Feishu's list has them.
    forgetReaders(app);
    expect(await readerAccess(app, "xiaowang", id)).toEqual({ kind: "chat", lines: null });
    expect(await readerAccess(app, "xiaolin", id)).toBeNull();
    expect(await readerAccess(app, "xiaozhou", id)).toBeNull();
    const inChat = await callTool(as("xiaozhou", ["oc_proj"]), "lark_message_file", { message_id: "om_txt" });
    expect(inChat.text).toContain(`src:${id}`);
    // Restricted by the owner: no longer read this way.
    await run(app.db, "update sources set visibility = 'restricted' where id = ?", id);
    forgetReaders(app);
    expect(await readerAccess(app, "xiaowang", id)).toBeNull();
    expect((await callTool(as("xiaozhou", ["oc_proj"]), "lark_message_file", { message_id: "om_txt" })).isError).toBe(true);
    // A read-only run gets only what is saved already.
    expect((await callTool({ ...as("xiaowang"), writable: [] }, "lark_message_file", { message_id: "om_csv" })).text).toContain("只读");
  } finally {
    app.db.close();
  }
});
