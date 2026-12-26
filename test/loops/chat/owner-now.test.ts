import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openHome } from "../../helpers.ts";
import { one, run } from "../../../src/core/db.ts";
import { ensurePersonalSpace } from "../../../src/core/spaces.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { ownerAlreadyThere, ownerContextText, ownerInChat, ownerNow, ownerSessions, toldOwner } from "../../../src/loops/chat/owner-now.ts";
import { addItemEvent, upsertItem } from "../../../src/context/items/store.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { addLocalMaterials } from "../../../src/context/items/work/materials.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { notify } from "../../../src/kernel/asks/notify.ts";
import { quietHandledNotification } from "../../../src/kernel/asks/notify-gate.ts";

describe("what the owner is doing right now", async () => {
  const app = await openHome(mkdtempSync(join(tmpdir(), "omem-owner-now-")));
  await ensurePersonalSpace(app);
  const at = Date.parse("2026-03-04T06:30:00Z");
  const iso = (min: number) => new Date(at + min * 60_000).toISOString();
  const meeting = (id: string, topic: string, status: string, start: number, end: number | null) =>
    run(app.db, "insert into lark_meetings(meeting_id, topic, status, started_at, ended_at, updated_at) values(?,?,?,?,?,?)", id, topic, status, iso(start), end === null ? null : iso(end), iso(0));
  const message = (id: string, chat: string, kind: string, min: number) =>
    run(app.db, "insert into lark_messages(message_id, chat_id, sender_name, sender_kind, content, create_ms) values(?,?,?,?,?,?)", id, chat, kind === "owner" ? "本人" : "小王", kind, "…", at + min * 60_000);

  it("says nothing when there is nothing to see", async () => {
    expect(await ownerNow(app, at)).toBe("");
  });

  it("names the meeting going on, today's finished ones and where the owner just spoke", async () => {
    await meeting("m1", "周会", "listening", -20, null);
    await meeting("m2", "方案评审", "ended", -180, -120);
    // One that never reported its end stops counting after a few hours.
    await meeting("m3", "昨晚的通话", "joined", -600, null);
    await message("om_1", "oc_team", "owner", -10);
    await message("om_2", "oc_team", "user", -5);
    await message("om_3", "oc_old", "owner", -300);
    const text = await ownerNow(app, at);
    expect(text).toContain("正在开会：「周会」");
    expect(text).toContain("今天开过的会：「方案评审」");
    expect(text).not.toContain("昨晚的通话");
    expect(text).toContain("「oc_team」（10 分钟前）");
    expect(text).not.toContain("oc_old");
  });

  it("tells how the owner uses a chat: how much they wrote there and what the assistant was asked", async () => {
    expect(await ownerInChat(app, "oc_quiet", at)).toContain("没有在这里发过言");
    const t = await createThread(app, { channel: "lark", spaceId: "personal", userId: "owner", key: "oc_team#omt_1" });
    const r = await createRun(app, { kind: "ask", spaceId: "personal", title: "查一下这个账号的审核单", input: { conversationId: t.id }, userId: "owner" });
    await run(app.db, "update runs set created_at = ? where id = ?", iso(-60), r.id);
    const text = await ownerInChat(app, "oc_team", at);
    expect(text).toContain("发了 1 条消息");
    expect(text).toContain("查一下这个账号的审核单");
  });

  describe("the conversations with the assistant the owner is working in", async () => {
    const say = async (conversation: string, min: number, text = "帮我把退款入口部署到测试环境", meta: Record<string, unknown> = {}) => {
      const id = await addMessage(app, conversation, "user", text, null, meta);
      await run(app.db, "update messages set created_at = ? where id = ?", iso(min), id);
    };
    const work = await createThread(app, { channel: "web", spaceId: "personal", userId: "owner", title: "改造退款入口" });
    const old = await createThread(app, { channel: "web", spaceId: "personal", userId: "owner", title: "上周的讨论" });
    const item = await upsertItem(app, undefined, { title: "退款入口改造", spaceId: "personal" }, "user");
    const other = await upsertItem(app, undefined, { title: "发货通知", spaceId: "personal" }, "user");
    await addLocalMaterials(app, item.id, [{ kind: "conversation", ref: work.id }], "owner", "user");
    const receipts = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_bot", title: "与 部署机器人 的私聊", meta: { chatKind: "bot", chatMode: "p2p" }, text: "[2026-03-04 06:20] 部署机器人: 部署失败：没有项目权限 (om_r1)" });
    const group = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_group", title: "项目 A 群", meta: { chatKind: "group", chatMode: "group" }, text: "[2026-03-04 06:20] 小王: 上线提前到今天下午 (om_g1)" });
    const transcript = await upsertSource(app, { spaceId: "personal", kind: "conversation", uri: `conversation:${work.id}`, title: "对话：改造退款入口", meta: { conversationId: work.id }, text: "本人：帮我把退款入口部署到测试环境\n助手：已创建" });

    it("counts a conversation the owner spoke in within two hours, with the unfinished items it is about", async () => {
      await say(work.id, -50);
      await say(old.id, -300);
      // What someone else said in a watched group's conversation is not the owner's word.
      await say(old.id, -5, "有人在吗", { speaker: "小王" });
      const sessions = await ownerSessions(app, at);
      expect(sessions.map((s) => s.title)).toContain("改造退款入口");
      expect(sessions.map((s) => s.title)).not.toContain("上周的讨论");
      expect(sessions.find((s) => s.title === "改造退款入口")!.items).toEqual([{ id: item.id, title: "退款入口改造" }]);
      const text = await ownerNow(app, at);
      expect(text).toContain("本人正在和助手的会话「改造退款入口」里亲自推进");
      expect(text).toContain(`${item.id}「退款入口改造」`);
      expect(text).toContain("50 分钟前还在说话");
    });

    it("a bot's receipt about that item, and that conversation itself, are where the owner already is", async () => {
      const receipt = { userId: "owner", entityId: item.id, sourceRefs: [`src:${receipts.id}#L1`] };
      expect(await ownerAlreadyThere(app, receipt, at)).toContain("你正在「改造退款入口」里和助手处理这件事");
      expect(await ownerAlreadyThere(app, { userId: "owner", sourceRefs: [`src:${transcript.id}#L1-L2`] }, at)).toBeTruthy();
      // The same receipt about an item the owner is not working on right now, or with no item at all: still news.
      expect(await ownerAlreadyThere(app, { ...receipt, entityId: other.id }, at)).toBeNull();
      expect(await ownerAlreadyThere(app, { ...receipt, entityId: undefined }, at)).toBeNull();
      // A colleague's message in a group about the same item: the owner may not have seen it.
      expect(await ownerAlreadyThere(app, { ...receipt, sourceRefs: [`src:${group.id}#L1`] }, at)).toBeNull();
      expect(await ownerAlreadyThere(app, { ...receipt, sourceRefs: [`src:${receipts.id}#L1`, `src:${group.id}#L1`] }, at)).toBeNull();
      // Nothing cited, someone else's notification, or the session long over.
      expect(await ownerAlreadyThere(app, { ...receipt, sourceRefs: [] }, at)).toBeNull();
      expect(await ownerAlreadyThere(app, { ...receipt, userId: "someone" }, at)).toBeNull();
      expect(await ownerAlreadyThere(app, receipt, at + 3 * 3600_000)).toBeNull();
    });

    it("the send-time gate keeps such a patrol notification on the web only; an urgent one still goes out", async () => {
      await say(work.id, 0);
      await run(app.db, "update messages set created_at = ? where conversation_id = ? and created_at = ?", new Date().toISOString(), work.id, iso(0));
      const r = await createRun(app, { userId: "owner", kind: "heartbeat", spaceId: "personal", title: "巡检" });
      await upsertItem(app, item.id, { sourceRefs: [`src:${receipts.id}#L1`] }, "agent");
      const make = (extra: Record<string, unknown> = {}) => notify(app, { userId: "owner", title: "退款入口改造：测试环境部署失败", body: "部署失败。", entity: "item", entityId: item.id, sourceRefs: [`src:${receipts.id}#L1`], runId: r.id, agentInitiated: true, graceDone: true, tone: "warning", ...extra }, { push: false });
      const n = await make();
      expect(await quietHandledNotification(app, n)).toBe(true);
      const row = JSON.parse((await one<{ context: string }>(app.db, "select context from notifications where id = ?", n.id))!.context);
      expect(row.quiet).toContain("你正在「改造退款入口」里和助手处理这件事");
      expect(await quietHandledNotification(app, await make({ replaces: n.id, urgency: "urgent" }))).toBe(false);
    });
  });

  describe("what the owner was already told about an item in the last day", async () => {
    const item = await upsertItem(app, undefined, { title: "对账报表迁移", spaceId: "personal" }, "user");
    const other = await upsertItem(app, undefined, { title: "换发票抬头", spaceId: "personal" }, "user");
    const talk = await createThread(app, { channel: "web", spaceId: "personal", userId: "owner", title: "迁移对账报表" });
    await addLocalMaterials(app, item.id, [{ kind: "conversation", ref: talk.id }], "owner", "user");
    const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
    const tell = async (itemId: string, title: string, body: string, hours: number, context: Record<string, unknown> = {}, read = false) => {
      const n = await notify(app, { userId: "owner", title, body, entity: "item", entityId: itemId, sourceRefs: [], graceDone: true }, { push: false });
      await run(app.db, "update notifications set at = ?, read_at = ?, context = json_patch(context, ?) where id = ?", ago(hours), read ? ago(hours - 0.1) : null, JSON.stringify(context), n.id);
      return n.id;
    };

    it("lists them newest first with what is on record of the owner's reaction; old, replaced and never-sent ones are left out", async () => {
      await tell(item.id, "对账报表迁移：很久以前的事", "不该出现。", 30);
      const first = await tell(item.id, "对账报表迁移：导出任务卡在只读账号", "导出任务连不上新库：只读账号没有新库的权限。\n细节见[运行记录](https://omem.example.test/#/runs/x)。", 5, { pushed: { channel: "lark", at: ago(5), messageId: "om_n1" }, larkMessageId: "om_n1" }, true);
      await tell(item.id, "对账报表迁移：旧状态", "被后一条顶替。", 4, { replacedBy: "n_new" });
      await tell(item.id, "对账报表迁移：没发出去就被顶替", "汇总里没有它。", 3.5, { held: 1 }, true);
      await tell(item.id, "对账报表迁移：字段对齐做完了", "**做完了**，不需要你做什么。", 3, { held: 1 });
      await tell(item.id, "对账报表迁移：小王确认了口径", "按自然月。", 2, { quiet: "你已经在飞书上看过或处理了，没有再推" }, true);
      await tell(other.id, "换发票抬头：财务回复了", "下周一前给。", 1);
      await run(app.db, "insert into feedback(id, message_id, actor_id, actor_kind, emoji, polarity, at) values('f1','om_n1','ou_owner','owner','OK','ack',?)", ago(4.9));
      await addItemEvent(app, item.id, "note", "本人：账号我去申请", "user");
      const said = await addMessage(app, talk.id, "user", "只读账号的权限我已经提了申请，等审批", null, {});
      await run(app.db, "update messages set created_at = ? where id = ?", ago(4.5), said);

      const told = await toldOwner(app, [item.id]);
      expect(told.map((t) => t.title)).toEqual(["对账报表迁移：小王确认了口径", "对账报表迁移：字段对齐做完了", "对账报表迁移：导出任务卡在只读账号"]);
      expect(told[0].reaction).toBe("没有推给本人（你已经在飞书上看过或处理了，没有再推）；之后本人在这件事上：本人：账号我去申请");
      expect(told[1].reaction).toContain("还没发出，在等固定时点的汇总"); expect(told[1].gist).toBe("做完了，不需要你做什么。");
      expect(told[2].id).toBe(first);
      expect(told[2].gist).toBe("导出任务连不上新库：只读账号没有新库的权限。");
      expect(told[2].reaction).toBe("已推到飞书；本人已读；本人回了表情表示知道了；之后本人在这件事上：本人：账号我去申请；之后本人在这件事的会话里说：“只读账号的权限我已经提了申请，等审批”");
      expect((await toldOwner(app, [other.id]))[0].reaction).toBe("只在网页通知里；本人还没看");
      expect(await toldOwner(app, [])).toEqual([]);
    });

    it("is capped: three per item and eight in all, so one noisy item does not push the others out", async () => {
      for (let i = 0; i < 4; i++) await tell(other.id, `换发票抬头：第 ${i} 次`, "…", 0.5 - i * 0.1);
      const told = await toldOwner(app, [item.id, other.id]);
      expect(told.filter((t) => t.itemId === other.id)).toHaveLength(3);
      expect(told.filter((t) => t.itemId === item.id)).toHaveLength(3);
      expect(told.length).toBeLessThanOrEqual(8);
    });

    it("goes into a run's material next to where the owner is, and into what read_item returns", async () => {
      const text = await ownerContextText(app, { now: true, told: [item.id], hints: { "最近 24 小时已经告诉过本人的": "说过的不再说" } });
      expect(text).toContain("最近 24 小时已经告诉过本人的（说过的不再说）：");
      expect(text).toMatch(new RegExp(`- \\d\\d-\\d\\d \\d\\d:\\d\\d ${item.id}「对账报表迁移：导出任务卡在只读账号」：导出任务连不上新库：只读账号没有新库的权限。（已推到飞书；本人已读；`));
      expect(await ownerContextText(app, { told: [(await upsertItem(app, undefined, { title: "没提过的事", spaceId: "personal" }, "user")).id] })).toBe("");
      const read = await callTool({ app, role: "assistant", runId: null, actor: "agent", userId: "owner", tools: null, spaces: ["personal"], spaceId: "personal" }, "read_item", { item_id: item.id });
      expect(read.isError).not.toBe(true);
      const told = JSON.parse(read.text).told as { title: string; reaction: string }[];
      expect(told.map((t) => t.title)).toContain("对账报表迁移：导出任务卡在只读账号");
      expect(told[0]).not.toHaveProperty("id");
    });
  });
});
