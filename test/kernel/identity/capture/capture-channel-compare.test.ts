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
import { pgMode, testApp, testHome } from "../../../helpers.ts";

function fixture(disabled: string[] = [], defaultSpace = "project-default") {
  const app = testApp(testHome({ modules: { disabled }, lark: { capture: {
    space: defaultSpace, attachments: false, docs: false, calendar: false, minutes: false,
  } } }));
  onTestFinished(() => {
    setLarkCliForTests(null);
    vi.restoreAllMocks();
    app.db.close();
    syncModules({});
  });
  for (const id of ["project-chat", "project-watch", "project-detail", "project-sub", "project-map", "project-copy", "project-default"])
    createSpace(app, { id, name: `项目 ${id.slice(8)}` });
  return app;
}

function copy(app: App, chatId: string, spaceId: string) {
  return upsertSource(app, { archive: false, spaceId, kind: "chat", uri: `lark:${chatId}`, title: "项目 A 讨论", text: "讨论纪要" });
}

function bindings(app: App) {
  setChatSettings(app, "lark", "oc_chat", { spaceId: "project-chat" });
  setChatSettings(app, "lark-watch", "oc_chat", { spaceId: "project-watch", watch: { spec: "assistant", on: "all", reply: "none", spaceId: "project-detail" } });
  setChatSettings(app, "lark-watch", "oc_watch", { spaceId: "project-watch", watch: { spec: "assistant", on: "all", reply: "none", spaceId: "project-detail" } });
  setChatSettings(app, "lark-watch", "oc_detail", { spaceId: "gone", watch: { spec: "assistant", on: "all", reply: "none", spaceId: "project-detail" } });
  setChatSettings(app, "lark-watch", "oc_sub", { spaceId: "gone", watch: { spec: "assistant", on: "all", reply: "none", spaceId: "gone" } });
  setSubscriptions(app, ["oc_chat", "oc_watch", "oc_detail", "oc_sub"].map(chatId => ({ chatId, name: "项目 A", spaceId: "project-sub" })));
  updateSpace(app, "personal", { settings: { larkGroups: Object.fromEntries(
    ["oc_chat", "oc_watch", "oc_detail", "oc_sub", "oc_map"].map(id => [id, "project-map"]),
  ) } });
  for (const id of ["oc_chat", "oc_watch", "oc_detail", "oc_sub", "oc_map", "oc_copy"]) copy(app, id, "project-copy");
}

it.each([
  ["会话绑定", "oc_chat", "project-chat", "project-chat"],
  ["关注空间", "oc_watch", "project-watch", "project-watch"],
  ["关注的 watch.spaceId", "oc_detail", "project-detail", "project-detail"],
  ["订阅", "oc_sub", "project-sub", "project-sub"],
  ["larkGroups 映射", "oc_map", "project-map", "project-map"],
  ["已有副本", "oc_copy", "project-copy", undefined],
  ["默认空间", "oc_default", "project-default", undefined],
])("飞书开启：%s 保持改前落点，单条、批量与会话入口一致", (_name, chatId, expected, bound) => {
  const app = fixture();
  bindings(app);
  expect(chatBinding(app, "lark", chatId!)).toBe(bound);
  expect(captureSpace(app, "lark", chatId, "owner")).toBe(expected);
  expect(hostCaptureSpace(app, "lark", chatId)).toBe(expected);
  expect(ownerCaptureSpaces(app, "lark", [chatId!]).get(chatId!)).toBe(expected);
  expect(messageSourceSpaces(app, "lark", [{ chatId }, { chatId }])).toEqual([[expected], [expected]]);
  expect(resolveThread(app, { channel: "lark", chatId: chatId!, userId: "owner" }).thread.spaceId).toBe(expected);
});

it("无有效绑定、副本和默认空间时回个人空间，墓碑副本也不复用", () => {
  const app = fixture([], "gone");
  setChatSettings(app, "lark", "oc_fallback", { spaceId: "gone" });
  const removed = copy(app, "oc_fallback", "project-copy");
  run(app.db, "update sources set deleted_at=? where id=?", "2026-12-01T00:00:00.000Z", removed.id);
  expect(chatBinding(app, "lark", "oc_fallback")).toBeUndefined();
  expect(existingChatSpace(app, "lark", "oc_fallback", "owner")).toBeUndefined();
  expect(captureSpace(app, "lark", "oc_fallback", "owner")).toBe("personal");
  expect(hostCaptureSpace(app, "lark")).toBe("personal");
  expect(ownerCaptureSpaces(app, "lark", ["oc_fallback"])).toEqual(new Map([["oc_fallback", "personal"]]));
});

it("成员沿用 capture.route：只读绑定不够，先用可采集副本，再回自己的个人空间", () => {
  const app = fixture();
  const member = createUser(app, { id: "member-a", name: "小林" });
  setChatSettings(app, "lark", "oc_member", { spaceId: "project-chat" });
  addMember(app, "project-chat", member.id, "reader");
  copy(app, "oc_member", "project-copy");
  expect(captureSpace(app, "lark", "oc_member", member.id)).toBe("personal-member-a");
  addMember(app, "project-copy", member.id, "editor");
  expect(captureSpace(app, "lark", "oc_member", member.id)).toBe("project-copy");
  addMember(app, "project-chat", member.id, "editor");
  expect(captureSpace(app, "lark", "oc_member", member.id)).toBe("project-chat");
  expect(captureSpace(app, "lark", undefined, member.id)).toBe("personal-member-a");
});

it("本人和成员都不把对方的个人副本当作自己的采集落点", () => {
  const app = fixture([], "gone");
  createUser(app, { id: "member-a", name: "小林" });
  copy(app, "oc_owner_copy", "personal");
  copy(app, "oc_member_copy", "personal-member-a");
  expect(captureSpace(app, "lark", "oc_owner_copy", "member-a")).toBe("personal-member-a");
  expect(captureSpace(app, "lark", "oc_member_copy", "owner")).toBe("personal");
  expect(ownerCaptureSpaces(app, "lark", ["oc_member_copy"]).get("oc_member_copy")).toBe("personal");
  expect(captureSpace(app, "lark", "oc_member_copy", "member-a")).toBe("personal-member-a");
});

it.each(["lark-watch", "lark:extra"])("辅助渠道 %s 由飞书 hook 认领，保持原有会话落点", channel => {
  const app = fixture();
  setChatSettings(app, "lark", "oc_extra", { spaceId: "project-chat" });
  expect(captureRoutingOf(channel)).toBe(captureRoutingOf("lark"));
  expect(resolveThread(app, { channel, chatId: "oc_extra", userId: "owner" }).thread.spaceId).toBe("project-chat");
  expect(ownerCaptureSpaces(app, channel, ["oc_extra"]).get("oc_extra")).toBe("project-chat");
});

it("未登记的渠道不读取飞书绑定、默认和副本，回各自个人空间", () => {
  const app = fixture();
  bindings(app);
  createUser(app, { id: "member-a", name: "小林" });
  expect(captureRoutingOf("example")).toBeNull();
  expect(chatBinding(app, "example", "oc_chat")).toBeUndefined();
  expect(existingChatSpace(app, "example", "oc_copy", "owner")).toBeUndefined();
  expect(captureSpace(app, "example", "oc_chat", "owner")).toBe("personal");
  expect(captureSpace(app, "example", "oc_chat", "member-a")).toBe("personal-member-a");
  expect(hostCaptureSpace(app, "example", "oc_chat")).toBe("personal");
  expect(ownerCaptureSpaces(app, "example", ["oc_chat", "oc_copy"])).toEqual(new Map([["oc_chat", "personal"], ["oc_copy", "personal"]]));
  expect(resolveThread(app, { channel: "example", chatId: "oc_chat", userId: "owner" }).thread.spaceId).toBe("personal");
});

it("飞书关闭时历史绑定、副本和默认不参与路由，重新启用即恢复", () => {
  const app = fixture(["lark"]);
  bindings(app);
  createUser(app, { id: "member-a", name: "小林" });
  const ids = ["oc_chat", "oc_watch", "oc_detail", "oc_sub", "oc_map", "oc_copy", "oc_default"];
  for (const channel of ["lark", "lark-watch", "lark:extra"]) {
    expect(captureRoutingOf(channel)).toBeNull();
    expect(ownerCaptureSpaces(app, channel, ids)).toEqual(new Map(ids.map(id => [id, "personal"])));
    for (const id of ids) {
      expect(chatBinding(app, channel, id)).toBeUndefined();
      expect(existingChatSpace(app, channel, id, "owner")).toBeUndefined();
      expect(captureSpace(app, channel, id, "owner")).toBe("personal");
      expect(captureSpace(app, channel, id, "member-a")).toBe("personal-member-a");
      expect(hostCaptureSpace(app, channel, id)).toBe("personal");
    }
  }
  syncModules({});
  expect(captureSpace(app, "lark", "oc_chat", "owner")).toBe("project-chat");
  expect(captureSpace(app, "lark", "oc_copy", "owner")).toBe("project-copy");
  expect(captureSpace(app, "lark", "oc_default", "owner")).toBe("project-default");
});

it("重复订阅保留改前的单会话首条、批量末条选择", () => {
  const app = fixture();
  setSubscriptions(app, [
    { chatId: "oc_duplicate", name: "项目 A", spaceId: "project-chat" },
    { chatId: "oc_duplicate", name: "项目 B", spaceId: "project-sub" },
  ]);
  expect(captureSpace(app, "lark", "oc_duplicate", "owner")).toBe("project-chat");
  expect(ownerCaptureSpaces(app, "lark", ["oc_duplicate"]).get("oc_duplicate")).toBe("project-sub");
});

it.skipIf(pgMode)("批量绑定只返回给定会话，并使用 chat_settings 主键范围索引", () => {
  const app = fixture();
  bindings(app);
  const route = captureRoutingOf("lark")!;
  expect(route.bindings!(app, [])).toEqual(new Map());
  expect([...route.bindings!(app, ["oc_watch", "oc_chat"]).keys()]).toEqual(["oc_watch", "oc_chat"]);
  const rows = all<{ detail: string }>(app.db, `explain query plan select channel, chat_id, settings from chat_settings
    where channel in ('lark', 'lark-watch') and chat_id between ? and ?`, "oc_chat", "oc_watch");
  expect(rows.map(row => row.detail).join("\n")).toMatch(/SEARCH chat_settings USING INDEX .*channel=\? AND chat_id>\? AND chat_id<\?/);
});

it("从订阅和立即采集入口到入库，保留绑定落点与材料 URI（假飞书 CLI）", async () => {
  const app = fixture();
  setChatSettings(app, "lark", "oc_capture", { spaceId: "project-chat" });
  expect(setSubscribed(app, { chatId: "oc_capture", name: "项目 A" }, true)).toEqual([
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
  expect(one(app.db, "select space_id, uri from sources where uri=? and deleted_at is null", "lark:oc_capture"))
    .toEqual({ space_id: "project-chat", uri: "lark:oc_capture" });
  expect(one(app.db, "select source_id from lark_messages where message_id=?", "om_capture"))
    .toMatchObject({ source_id: expect.any(String) });
});
