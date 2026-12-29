import { afterEach, expect, it, vi } from "vitest";
import { withBot } from "../../../../src/adapters/channels/lark/bot-context.ts";
import { guestAccess, receiveGuestAccess } from "../../../../src/adapters/channels/lark/bot/guest-access.ts";
import { handleCardAction } from "../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import type { Inbound } from "../../../../src/adapters/channels/lark/bot/messages.ts";
import { interactionForMessage, larkClientFor, setLarkBotClient, setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { dbTurn, run } from "../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import { answerAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { auditLog, can } from "../../../../src/kernel/identity/permissions.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  setLarkClient(null);
  setLarkBotClient("helper", null);
  for (const app of apps.splice(0)) app.db.close();
});

async function setup(members: string[] = ["ou_member"]) {
  const app = await testApp();
  apps.push(app);
  const cfg = testLarkConfig(app);
  cfg.appId = "cli_a";
  cfg.ownerOpenId = "ou_owner";
  cfg.guests = { ...cfg.guests, enabled: true, p2p: true, requireApproval: false };
  const member = await createUser(app, { id: "member", name: "小林" });
  await linkIdentity(app, member.id, "lark", "ou_member");
  expect(await can(app, member.id, "lark.guests.approve")).toBe(false);
  await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'lark.guests.approve','global','','allow',?,'owner')", member.id, new Date().toISOString());
  const sent: { to: string; content: string; id: string }[] = [];
  const fail = new Set<string>();
  setLarkClient({ im: {
    chatMembers: { get: async ({ params }: { params: { page_token?: string } }) => ({ code: 0, data: params.page_token ?
      { items: members.map(member_id => ({ member_id })), has_more: false } :
      { items: [{ member_id: "ou_other" }], has_more: true, page_token: "more" } }) },
    message: { create: async ({ data }: { data: { receive_id: string; content: string } }) => {
      if (fail.has(data.receive_id)) return { code: 1, msg: "未送达" };
      const id = `om_card_${sent.length}`;
      sent.push({ to: data.receive_id, content: data.content, id });
      return { code: 0, data: { message_id: id } };
    } },
  } }, "ou_bot", "答疑助手");
  const resumed: string[] = [];
  const recalled = new Set<string>();
  receiveGuestAccess(app, "main", {
    recalled: async m => recalled.has(m.messageId),
    resume: (m, ok) => resumed.push(ok ? m.messageId : "拒绝"),
  });
  const ask = (messageId: string, patch?: Partial<Inbound>, bot = "main") => dbTurn(() => guestAccess(app, bot, {
    senderId: "ou_guest", senderName: "小王", chatId: "oc_a", chatType: "group", messageId,
    text: "报销单在哪？", mentionsBot: true, mentions: ["ou_bot"], createTime: String(Date.now()), ...patch,
  }, "项目 A"));
  expect(await ask("off")).toBe("allow");
  expect(sent).toEqual([]);
  cfg.guests.requireApproval = true;
  const click = (index: number, open_id: string, name: "approve" | "reject", uses = "", minutes = "") => handleCardAction(app, {
    operator: { open_id }, context: { open_message_id: sent[index].id },
    action: { tag: "button", name: sent[index].content.match(new RegExp(name + "__ci[a-z0-9]+"))?.[0],
      form_value: { f_minutes: minutes, f_uses: uses } },
  });
  const id = async (i: number) => String((await interactionForMessage(app, sent[i].id))!.payload.askId);
  return { app, cfg, sent, fail, ask, id, click, resumed, recalled };
}

it("群内按权限发一张申请，只有名单内仍有权限的成员能批，次数含原问且并发不会超用", async () => {
  const { app, sent, ask, id, click, resumed } = await setup();
  expect(await ask("first")).toBe("group");
  expect(await ask("second")).toBe("waiting");
  expect(sent.map(c => c.to)).toEqual(["oc_a"]);
  expect(sent[0].content).toContain("<at id=ou_member>");
  expect(sent[0].content).toContain("报销单在哪");
  const form = JSON.parse(sent[0].content).body.elements.find((e: { tag: string }) => e.tag === "form");
  const inputs = form.elements.filter((e: { tag: string }) => e.tag === "input");
  expect(inputs).toMatchObject([{ name: "f_minutes", default_value: "30" }, { name: "f_uses", default_value: "5" }]);
  expect(inputs.some((e: { required?: boolean }) => e.required)).toBe(false);
  expect(sent[0].content).not.toMatch(/select_static|审批决定/);
  const request = await id(0);
  expect((await getAsk(app, request)).answerers).toEqual(["member"]);
  expect(await listAsks(app, { userId: "owner" })).not.toContainEqual(expect.objectContaining({ id: request }));
  await expect(answerAsk(app, request, { by: "owner", approved: true, value: { uses: 2 } })).rejects.toThrow(/名单/);
  expect((await click(0, "ou_guest", "approve")).toast.type).toBe("error");
  expect((await click(0, "ou_member", "approve", "1.5")).toast.type).toBe("error");
  expect((await click(0, "ou_member", "approve", "3", "0")).toast.type).toBe("error");
  expect((await getAsk(app, request)).status).toBe("pending");
  await click(0, "ou_member", "approve", "2");
  await click(0, "ou_member", "approve", "8");
  await vi.waitFor(() => expect(resumed).toEqual(["first"]));
  expect((await auditLog(app)).filter(a => a.action === "lark.guest-access")).toMatchObject([{ actor: "member", detail: { minutes: 30, uses: 2 } }]);
  expect((await Promise.all([ask("a"), ask("b")])).sort()).toEqual(["allow", "group"]);
  expect(sent).toHaveLength(2);
});

it("群里没有审批人则优先私聊主人，按分钟允许多次提问，访客、群和私聊之间隔离", async () => {
  const { app, sent, ask, id, resumed } = await setup([]);
  expect(await ask("a")).toBe("private");
  expect(sent[0].to).toBe("ou_owner");
  expect(sent[0].content).not.toContain("报销单");
  await answerAsk(app, await id(0), { by: "owner", approved: true, value: { minutes: 15 } });
  expect(resumed).toEqual(["a"]);
  expect(await ask("b")).toBe("allow");
  expect(await ask("c", { topicId: "topic" })).toBe("allow");
  expect(await ask("d", { senderId: "ou_other" })).toBe("private");
  expect(await ask("e", { chatId: "oc_b" })).toBe("private");
  expect(await ask("f", { chatType: "p2p" })).toBe("private");
  expect(sent[3].content).not.toContain("报销单");
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15 * 60_000);
  expect(await ask("g")).toBe("private");
});

it("群卡和主人私聊失败后改发其他有权限的成员，拒绝后再问须重新申请", async () => {
  const { sent, ask, click, resumed, fail } = await setup(["ou_member", "ou_owner"]);
  fail.add("oc_a");
  fail.add("ou_owner");
  expect(await ask("a")).toBe("private");
  expect(sent[0].to).toBe("ou_member");
  expect(sent[0].content).not.toContain("报销单");
  await click(0, "ou_member", "reject", "0");
  await vi.waitFor(() => expect(resumed).toEqual(["拒绝"]));
  fail.add("ou_member");
  expect(await ask("b")).toBe("unavailable");
  fail.clear();
  expect(await ask("c")).toBe("group");
  expect(sent[1].content).toContain("<at id=ou_member>");
  expect(sent[1].content).toContain("<at id=ou_owner>");
});

it("撤权、关开关、撤回提问后不能凭原卡继续", async () => {
  const { app, cfg, ask, id, recalled, resumed } = await setup();
  await ask("a");
  const grant = () => id(0).then(key => answerAsk(app, key, { by: "member", approved: true, value: { uses: 3 } }));
  cfg.guests.requireApproval = false;
  await expect(grant()).rejects.toThrow(/失效/);
  cfg.guests.requireApproval = true;
  recalled.add("a");
  await expect(grant()).rejects.toThrow(/撤回/);
  recalled.clear();
  await run(app.db, "update member_capability_overrides set revoked=1 where capability='lark.guests.approve'");
  await expect(grant()).rejects.toThrow(/名单/);
  expect(await ask("b")).toBe("private");
  expect((await getAsk(app, await id(0))).status).toBe("cancelled");
  expect((await getAsk(app, await id(1))).userId).toBe("owner");
  recalled.add("b");
  expect(await ask("c")).toBe("private");
  expect((await getAsk(app, await id(1))).status).toBe("cancelled");
  expect(resumed).toEqual([]);
});

it("同群同名访客对不同机器人分别申请，其他应用用自己的身份收卡、审批和恢复", async () => {
  const { app, cfg, ask, sent, id, click } = await setup(["ou_creator"]);
  cfg.bots = [{ id: "helper", appId: "cli_b", enabled: true, ownerOpenId: "ou_creator", userId: "member", agent: "assistant" }];
  setLarkBotClient("helper", larkClientFor("main"), "ou_helper", "助手");
  const resume = vi.fn();
  receiveGuestAccess(app, "helper", { recalled: async () => false, resume });
  expect(await ask("a", {}, "helper")).toBe("group");
  expect(sent[0].content).toContain("<at id=ou_creator>");
  expect((await getAsk(app, await id(0))).answerers).toEqual(["member"]);
  expect((await click(0, "ou_creator", "approve", "2")).toast.type).toBe("error");
  await withBot("helper", () => click(0, "ou_creator", "approve", "2"));
  await vi.waitFor(() => expect(resume).toHaveBeenCalledWith(expect.objectContaining({ messageId: "a" }), true));
  expect(await ask("b")).toBe("private");
  expect(sent[1].to).toBe("ou_owner");
  expect(await ask("c", {}, "helper")).toBe("allow");
});

it("申请过期、审批人失去权限后重新选人，旧授权和旧卡都不能继续用", async () => {
  const { app, sent, ask, id } = await setup();
  expect(await ask("a")).toBe("group");
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 3600_000);
  const byMember = { by: "member", approved: true, value: { uses: 3 } };
  await expect(answerAsk(app, await id(0), byMember)).rejects.toThrow(/失效/);
  expect(await ask("b")).toBe("group");
  await answerAsk(app, await id(1), byMember);
  await run(app.db, "update member_capability_overrides set revoked=1 where capability='lark.guests.approve'");
  expect(await ask("c")).toBe("private");
  expect(sent[2].to).toBe("ou_owner");
});

it("卡片两个框都留空沿用发卡时的设置，新卡可以同时改时间和次数", async () => {
  const { app, cfg, sent, ask, id, click, resumed } = await setup();
  Object.assign(cfg.guests, { approvalMinutes: 12, approvalUses: 3 });
  expect(await ask("a")).toBe("group");
  expect(sent[0].content).toContain('"default_value":"12"');
  expect(sent[0].content).toContain('"default_value":"3"');
  Object.assign(cfg.guests, { approvalMinutes: 60, approvalUses: 10 });
  await click(0, "ou_member", "approve");
  await vi.waitFor(() => expect(resumed).toEqual(["a"]));
  expect((await getAsk(app, await id(0))).result).toContain("12 分钟内使用 3 次");
  expect(await ask("b")).toBe("allow");
  expect(await ask("c")).toBe("allow");
  expect(await ask("d")).toBe("group");
  const updated = await click(1, "ou_member", "approve", "4", "2");
  expect(JSON.stringify(updated.card)).toContain("2 分钟内使用 4 次");
  await vi.waitFor(() => expect(resumed).toEqual(["a", "d"]));
  expect(await ask("e")).toBe("allow");
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60_000);
  expect(await ask("f")).toBe("group");
});
