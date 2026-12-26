import { expect, it, onTestFinished, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { resolveThread, setChatSettings } from "../../../../src/kernel/agent/session/threads.ts";
import { captureRoutingOf } from "../../../../src/kernel/channels/points.ts";
import { captureSpace, chatBinding, existingChatSpace, hostCaptureSpace, messageSourceSpaces, ownerCaptureSpaces } from "../../../../src/kernel/identity/capture-space.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { captureChatNow } from "../../../../src/adapters/channels/lark/lark-personal.ts";
import { setSubscribed, setSubscriptions } from "../../../../src/adapters/channels/lark/personal/chats.ts";
import { mysqlPlan } from "../../../db-backends.ts";
import { pgMode, testApp, testHome } from "../../../helpers.ts";

async function fixture(disabled: string[] = [], defaultSpace = "project-default") {
  const app = await testApp(await testHome({ modules: { disabled }, lark: { capture: {
    space: defaultSpace, attachments: false, docs: false, calendar: false, minutes: false,
  } } }));
  onTestFinished(() => {
    setLarkCliForTests(null);
    vi.restoreAllMocks();
    app.db.close();
    syncModules({});
  });
  for (const id of ["project-chat", "project-watch", "project-detail", "project-sub", "project-map", "project-copy", "project-default"])
    await createSpace(app, { id, name: `项目 ${id.slice(8)}` });
  return app;
}

async function copy(app: App, chatId: string, spaceId: string) {
  return upsertSource(app, { archive: false, spaceId, kind: "chat", uri: `lark:${chatId}`, title: "项目 A 讨论", text: "讨论纪要" });
}

async function bindings(app: App) {
  await setChatSettings(app, "lark", "oc_chat", { spaceId: "project-chat" });
  await setChatSettings(app, "lark-watch", "oc_chat", { spaceId: "project-watch", watch: { spec: "assistant", on: "all", reply: "none", spaceId: "project-detail" } });
  await setChatSettings(app, "lark-watch", "oc_watch", { spaceId: "project-watch", watch: { spec: "assistant", on: "all", reply: "none", spaceId: "project-detail" } });
  await setChatSettings(app, "lark-watch", "oc_detail", { spaceId: "gone", watch: { spec: "assistant", on: "all", reply: "none", spaceId: "project-detail" } });
  await setChatSettings(app, "lark-watch", "oc_sub", { spaceId: "gone", watch: { spec: "assistant", on: "all", reply: "none", spaceId: "gone" } });
  await setSubscriptions(app, ["oc_chat", "oc_watch", "oc_detail", "oc_sub"].map(chatId => ({ chatId, name: "项目 A", spaceId: "project-sub" })));
  await updateSpace(app, "personal", { settings: { larkGroups: Object.fromEntries(
    ["oc_chat", "oc_watch", "oc_detail", "oc_sub", "oc_map"].map(id => [id, "project-map"]),
  ) } });
  for (const id of ["oc_chat", "oc_watch", "oc_detail", "oc_sub", "oc_map", "oc_copy"]) await copy(app, id, "project-copy");
}

it.each([
  ["会话绑定", "oc_chat", "project-chat", "project-chat"],
  ["关注空间", "oc_watch", "project-watch", "project-watch"],
  ["关注的 watch.spaceId", "oc_detail", "project-detail", "project-detail"],
  ["订阅", "oc_sub", "project-sub", "project-sub"],
  ["larkGroups 映射", "oc_map", "project-map", "project-map"],
  ["已有副本", "oc_copy", "project-copy", undefined],
  ["默认空间", "oc_default", "project-default", undefined],
])("飞书开启：%s 保持改前落点，单条、批量与会话入口一致", async (_name, chatId, expected, bound) => {
  const app = await fixture();
  await bindings(app);
  expect(await chatBinding(app, "lark", chatId!)).toBe(bound);
  expect(await captureSpace(app, "lark", chatId, "owner")).toBe(expected);
  expect(await hostCaptureSpace(app, "lark", chatId)).toBe(expected);
  expect((await ownerCaptureSpaces(app, "lark", [chatId!])).get(chatId!)).toBe(expected);
  expect(await messageSourceSpaces(app, "lark", [{ chatId }, { chatId }])).toEqual([[expected], [expected]]);
  expect((await resolveThread(app, { channel: "lark", chatId: chatId!, userId: "owner" })).thread.spaceId).toBe(expected);
});

it("无有效绑定、副本和默认空间时回个人空间，墓碑副本也不复用", async () => {
  const app = await fixture([], "gone");
  await setChatSettings(app, "lark", "oc_fallback", { spaceId: "gone" });
  const removed = await copy(app, "oc_fallback", "project-copy");
  await run(app.db, "update sources set deleted_at=? where id=?", "2026-12-01T00:00:00.000Z", removed.id);
  expect(await chatBinding(app, "lark", "oc_fallback")).toBeUndefined();
  expect(await existingChatSpace(app, "lark", "oc_fallback", "owner")).toBeUndefined();
  expect(await captureSpace(app, "lark", "oc_fallback", "owner")).toBe("personal");
  expect(await hostCaptureSpace(app, "lark")).toBe("personal");
  expect(await ownerCaptureSpaces(app, "lark", ["oc_fallback"])).toEqual(new Map([["oc_fallback", "personal"]]));
});

it("成员沿用 capture.route：只读绑定不够，先用可采集副本，再回自己的个人空间", async () => {
  const app = await fixture();
  const member = await createUser(app, { id: "member-a", name: "小林" });
  await setChatSettings(app, "lark", "oc_member", { spaceId: "project-chat" });
  await addMember(app, "project-chat", member.id, "reader");
  await copy(app, "oc_member", "project-copy");
  expect(await captureSpace(app, "lark", "oc_member", member.id)).toBe("personal-member-a");
  await addMember(app, "project-copy", member.id, "editor");
  expect(await captureSpace(app, "lark", "oc_member", member.id)).toBe("project-copy");
  await addMember(app, "project-chat", member.id, "editor");
  expect(await captureSpace(app, "lark", "oc_member", member.id)).toBe("project-chat");
  expect(await captureSpace(app, "lark", undefined, member.id)).toBe("personal-member-a");
});

it("本人和成员都不把对方的个人副本当作自己的采集落点", async () => {
  const app = await fixture([], "gone");
  await createUser(app, { id: "member-a", name: "小林" });
  await copy(app, "oc_owner_copy", "personal");
  await copy(app, "oc_member_copy", "personal-member-a");
  expect(await captureSpace(app, "lark", "oc_owner_copy", "member-a")).toBe("personal-member-a");
  expect(await captureSpace(app, "lark", "oc_member_copy", "owner")).toBe("personal");
  expect((await ownerCaptureSpaces(app, "lark", ["oc_member_copy"])).get("oc_member_copy")).toBe("personal");
  expect(await captureSpace(app, "lark", "oc_member_copy", "member-a")).toBe("personal-member-a");
});

it.each(["lark-watch", "lark:extra"])("辅助渠道 %s 由飞书 hook 认领，保持原有会话落点", async channel => {
  const app = await fixture();
  await setChatSettings(app, "lark", "oc_extra", { spaceId: "project-chat" });
  expect(captureRoutingOf(channel)).toBe(captureRoutingOf("lark"));
  expect((await resolveThread(app, { channel, chatId: "oc_extra", userId: "owner" })).thread.spaceId).toBe("project-chat");
  expect((await ownerCaptureSpaces(app, channel, ["oc_extra"])).get("oc_extra")).toBe("project-chat");
});

it("未登记的渠道不读取飞书绑定、默认和副本，回各自个人空间", async () => {
  const app = await fixture();
  await bindings(app);
  await createUser(app, { id: "member-a", name: "小林" });
  expect(captureRoutingOf("example")).toBeNull();
  expect(await chatBinding(app, "example", "oc_chat")).toBeUndefined();
  expect(await existingChatSpace(app, "example", "oc_copy", "owner")).toBeUndefined();
  expect(await captureSpace(app, "example", "oc_chat", "owner")).toBe("personal");
  expect(await captureSpace(app, "example", "oc_chat", "member-a")).toBe("personal-member-a");
  expect(await hostCaptureSpace(app, "example", "oc_chat")).toBe("personal");
  expect(await ownerCaptureSpaces(app, "example", ["oc_chat", "oc_copy"])).toEqual(new Map([["oc_chat", "personal"], ["oc_copy", "personal"]]));
  expect((await resolveThread(app, { channel: "example", chatId: "oc_chat", userId: "owner" })).thread.spaceId).toBe("personal");
});

it("飞书关闭时历史绑定、副本和默认不参与路由，重新启用即恢复", async () => {
  const app = await fixture(["lark"]);
  await bindings(app);
  await createUser(app, { id: "member-a", name: "小林" });
  const ids = ["oc_chat", "oc_watch", "oc_detail", "oc_sub", "oc_map", "oc_copy", "oc_default"];
  for (const channel of ["lark", "lark-watch", "lark:extra"]) {
    expect(captureRoutingOf(channel)).toBeNull();
    expect(await ownerCaptureSpaces(app, channel, ids)).toEqual(new Map(ids.map(id => [id, "personal"])));
    for (const id of ids) {
      expect(await chatBinding(app, channel, id)).toBeUndefined();
      expect(await existingChatSpace(app, channel, id, "owner")).toBeUndefined();
      expect(await captureSpace(app, channel, id, "owner")).toBe("personal");
      expect(await captureSpace(app, channel, id, "member-a")).toBe("personal-member-a");
      expect(await hostCaptureSpace(app, channel, id)).toBe("personal");
    }
  }
  syncModules({});
  expect(await captureSpace(app, "lark", "oc_chat", "owner")).toBe("project-chat");
  expect(await captureSpace(app, "lark", "oc_copy", "owner")).toBe("project-copy");
  expect(await captureSpace(app, "lark", "oc_default", "owner")).toBe("project-default");
});

it("重复订阅保留改前的单会话首条、批量末条选择", async () => {
  const app = await fixture();
  await setSubscriptions(app, [
    { chatId: "oc_duplicate", name: "项目 A", spaceId: "project-chat" },
    { chatId: "oc_duplicate", name: "项目 B", spaceId: "project-sub" },
  ]);
  expect(await captureSpace(app, "lark", "oc_duplicate", "owner")).toBe("project-chat");
  expect((await ownerCaptureSpaces(app, "lark", ["oc_duplicate"])).get("oc_duplicate")).toBe("project-sub");
});

it.skipIf(pgMode)("批量绑定只返回给定会话，并使用 chat_settings 主键范围索引", async () => {
  const app = await fixture();
  await bindings(app);
  const route = captureRoutingOf("lark")!;
  expect(await route.bindings!(app, [])).toEqual(new Map());
  expect([...(await route.bindings!(app, ["oc_watch", "oc_chat"])).keys()]).toEqual(["oc_watch", "oc_chat"]);
  const sql = `select channel, chat_id, settings from chat_settings
    where channel in ('lark', 'lark-watch') and chat_id between ? and ?`;
  const mysql = (await mysqlPlan(app.db, sql, ["oc_chat", "oc_watch"]))?.rows;
  if (mysql) {
    expect(mysql).toMatchObject([{ possible_keys: expect.stringContaining("PRIMARY") }]);
    return;
  }
  const rows = await all<{ detail: string }>(app.db, `explain query plan ${sql}`, "oc_chat", "oc_watch");
  expect(rows.map(row => row.detail).join("\n")).toMatch(/SEARCH chat_settings USING INDEX .*channel=\? AND chat_id>\? AND chat_id<\?/);
});

it("从订阅和立即采集入口到入库，保留绑定落点与材料 URI（假飞书 CLI）", async () => {
  const app = await fixture();
  await setChatSettings(app, "lark", "oc_capture", { spaceId: "project-chat" });
  expect(await setSubscribed(app, { chatId: "oc_capture", name: "项目 A" }, true)).toEqual([
    { chatId: "oc_capture", name: "项目 A", spaceId: "project-chat" },
  ]);
  setLarkCliForTests(async args => {
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_owner" } } } };
    if (args[1] === "+chat-messages-list") return { data: { messages: [{
      message_id: "om_capture", chat_id: "oc_capture", msg_type: "text", content: "项目 A 进展",
      create_time: String(Date.now() - 1000), sender: { id: "ou_other", name: "小王" },
    }], has_more: false } };
    return { data: {} };
  });
  expect(await captureChatNow(app, "oc_capture", "项目 A")).toBe(1);
  expect(await one(app.db, "select space_id, uri from sources where uri=? and deleted_at is null", "lark:oc_capture"))
    .toEqual({ space_id: "project-chat", uri: "lark:oc_capture" });
  expect(await one(app.db, "select source_id from lark_messages where message_id=?", "om_capture"))
    .toMatchObject({ source_id: expect.any(String) });
});
