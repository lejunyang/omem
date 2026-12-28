import { afterEach, describe, expect, it, vi } from "vitest";
import * as messages from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { callTool, type ToolContext, toolContextForToken, revokeToolToken } from "../../../src/agents/tools.ts";
import { contextToolNames } from "../../../src/agents/tools.ts";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser, addMember } from "../../../src/core/users.ts";
import { saveRole } from "../../../src/kernel/identity/permissions.ts";
import { one, run } from "../../../src/core/db.ts";
import { listNotifications, notify } from "../../../src/kernel/asks/notify.ts";
import { deliverDueReminders } from "../../../src/context/items/reminders.ts";
import { addItemEvent, getItem, itemEvents, upsertItem, reminderSourceRefs } from "../../../src/context/items/store.ts";
import { upsertSource, deleteSource } from "../../../src/context/sources/store.ts";
import { notificationOrigins } from "../../../src/kernel/channels/common.ts";
import { itemDigestCard, itemNotificationCard } from "../../../src/adapters/channels/lark/cards/notification-cards.ts";
import { getInteraction, recordInteraction, setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { setLarkClient(null); for (const a of apps.splice(0)) a.db.close(); });
async function fixture() {
  const app = await testApp(); apps.push(app);
  testLarkConfig(app).ownerOpenId = "ou_owner";
  await createSpace(app, { id: "project-a", name: "项目 A" });
  const doc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://example.com/plan", title: "计划", text: "第一行\n第二行\n第三行" });
  const later = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://example.com/schema", title: "接口约定", text: "新的接口交付\n截止周五" });
  const refs = [`src:${doc.id}#L1-L1`, `src:${doc.id}#L2-L3`];
  const fresh = `src:${later.id}#L1-L2`;
  const ctx: ToolContext = { app, runId: null, spaceId: "personal", spaces: null, writable: undefined, tools: null, actor: "agent", userId: "owner", role: "assistant", larkChats: null };
  return { app, ctx, refs, fresh };
}

describe("item evidence and notification scope", () => {
  it("排查通知按事项归属和空间授权，查询不附送修复或刷新卡片权限", async () => {
    const { app, ctx } = await fixture();
    const spaceId = "project-a";
    const userId = (await createUser(app, { id: "member-a", name: "小林" })).id;
    await saveRole(app, { id: "notices", name: "排查通知", scope: "space", permissions: ["space.read", "items.notifications.view"] });
    await addMember(app, spaceId, userId, "editor");
    const member = { ...ctx, userId, spaceId };
    const item = await upsertItem(app, undefined, { title: "季度计划", userId, spaceId });
    const notice = await notify(app, { userId, title: "更新计划", entity: "item", entityId: item.id });
    await addMember(app, spaceId, userId, "notices");
    const args = { notification_id: notice.id };
    expect((await callTool(member, "inspect_item_notification", args)).text).toContain("更新计划");
    expect((await callTool({ ...member, spaces: [ctx.spaceId] }, "inspect_item_notification", args)).isError).toBe(true);
    expect((await callTool(ctx, "inspect_item_notification", args)).isError).toBe(true);
    const names = await contextToolNames(member);
    for (const name of ["read_item_repair", "repair_item_association", "refresh_item_notification"]) expect(names).not.toContain(name);
    await addMember(app, spaceId, userId, "editor");
    expect((await callTool(member, "inspect_item_notification", args)).isError).toBe(true);
  });

  it("成员修复自己的两项关联，预览、执行和读快照都检查当下权限", async () => {
    const { app, ctx } = await fixture();
    const spaceId = "project-a";
    const { id: userId } = await createUser(app, { id: "editor-a", name: "小王" });
    await saveRole(app, { id: "fix-items", name: "改事项关联", scope: "space",
      permissions: ["space.read", "memory.write", "items.repairs.edit", "items.repairs.view"] });
    await addMember(app, spaceId, userId, "fix-items");
    const member = { ...ctx, userId, spaceId };
    const doc = await upsertSource(app, { spaceId, kind: "doc", uri: "example-plan", title: "排期", text: "第一版" });
    const from = await upsertItem(app, undefined, { userId, spaceId, title: "改进计划" });
    const to = await upsertItem(app, undefined, { userId, spaceId, title: "交付排期" });
    const ref = "src:" + doc.id;
    await upsertItem(app, from.id, { note: "已排期", sourceRefs: [ref] });
    const event = (await itemEvents(app, from.id)).at(-1)!;
    const origin = await createRun(app, { userId, spaceId, kind: "ingest", title: "整理", notBefore: "2999-01-01T00:00:00Z" });
    const n = await notify(app, { userId, title: "进度", entityId: from.id, sourceRefs: [ref], runId: origin.id });
    const args = { from_item_id: from.id, to_item_id: to.id, event_ids: [event.id], source_refs: [ref], expected_source_refs: [ref],
      run_id: origin.id, notification_id: n.id, title: "排期", body: "已排期", reason: "项目归属有误" };
    const preview = await callTool(member, "repair_item_association", args);
    expect(preview.isError, preview.text).toBe(false);
    expect((await callTool({ ...member, writable: [] }, "repair_item_association", { ...args, apply: true })).isError).toBe(true);
    const saved = await callTool(member, "repair_item_association", { ...args, apply: true });
    expect(saved.isError, saved.text).toBe(false);
    const read = { repair_id: /审计 (ir\w+)/.exec(saved.text)![1] };
    expect((await callTool(member, "read_item_repair", read)).text).toContain("项目归属有误");
    await addMember(app, spaceId, userId, "manager");
    expect((await callTool(member, "read_item_repair", read)).isError).toBe(true);
  });
  it("deduplicates final external URLs, snapshots each event, and keeps accumulated evidence", async () => {
    const { app, refs, fresh } = await fixture();
    const item = await upsertItem(app, undefined, { title: "项目 A 发布", sourceRefs: refs });
    const first = await notify(app, { userId: "owner", title: "创建", body: `[第一段](${refs[0]}) [第二段](${refs[1]}) [直链](https://example.com/plan)`, entityId: item.id });
    await upsertItem(app, item.id, { sourceRefs: [fresh], note: "接口交付变化" });
    const second = await notify(app, { userId: "owner", title: "进展", body: `[旧文](${refs[0]}) [新文](${fresh})`, entityId: item.id });
    expect((await notificationOrigins(app, refs, "owner")).match(/https:\/\//g)).toHaveLength(1);
    expect(first.sourceRefs).toEqual(refs);
    const firstCard = JSON.stringify(await itemNotificationCard(app, first));
    expect(firstCard.match(/https:\/\/example\.com\/plan/g)).toHaveLength(1);
    expect(firstCard).toContain("第一段");
    expect(firstCard).toContain("第二段");
    expect(firstCard).toContain("直链");
    expect(second.sourceRefs).toEqual([fresh]);
    const originsOnly = JSON.stringify(await itemNotificationCard(app, { ...first, body: "", sourceRefs: [...refs, fresh] }));
    expect(originsOnly.match(/https:\/\/example\.com\/plan/g)).toHaveLength(1);
    expect(originsOnly.match(/https:\/\/example\.com\/schema/g)).toHaveLength(1);
    await expect(() => notify(app, { userId: "owner", title: "错配事件", entityId: item.id, eventId: first.eventId, sourceRefs: [fresh] })).rejects.toThrow(/不属于指定事件/);
    const card = JSON.stringify(await itemNotificationCard(app, second));
    expect(card.match(/https:\/\/example\.com\/schema/g)).toHaveLength(1);
    expect(card).not.toContain("https://example.com/plan");
    expect((await getItem(app, item.id)).sourceRefs).toEqual([...refs, fresh]);
    expect((await listNotifications(app, "owner")).find((n) => n.id === first.id)?.sourceRefs).toEqual(refs);
    const another = await upsertItem(app, undefined, { title: "其他任务" });
    await expect(() => notify(app, { userId: "owner", title: "错误事件", entityId: another.id, eventId: second.eventId })).rejects.toThrow(/事件不属于/);
  });

  it("supports explicit source corrections with stale-set checks and retains history", async () => {
    const { app, ctx, refs, fresh } = await fixture();
    const item = await upsertItem(app, undefined, { title: "发布", sourceRefs: refs });
    expect((await callTool(ctx, "upsert_item", { id: item.id, source_refs: [] })).isError).toBe(false);
    expect((await getItem(app, item.id)).sourceRefs).toEqual(refs);
    for (const args of [
      { source_refs: [], expected_source_refs: refs },
      { source_refs: [fresh], expected_source_refs: [] },
      { source_refs: ["src:missing"], expected_source_refs: refs },
      { source_refs: [refs[0].replace("L1-L1", "L1-L99")], expected_source_refs: refs },
    ]) expect((await callTool(ctx, "upsert_item", { id: item.id, note: "纠正来源", source_refs_mode: "replace", ...args })).isError).toBe(true);
    expect((await callTool(ctx, "upsert_item", { id: item.id, note: "纠正来源", source_refs_mode: "replace", source_refs: [fresh], expected_source_refs: refs })).isError).toBe(false);
    expect((await getItem(app, item.id)).sourceRefs).toEqual([fresh]);
    expect((await itemEvents(app, item.id)).find((e) => e.kind === "sources-corrected")?.text).toContain(refs[0]);
    expect((await itemEvents(app, item.id))[0].sourceRefs).toEqual(refs);
    expect((await callTool(ctx, "upsert_item", { id: item.id, note: "撤回错误引用", source_refs_mode: "remove", source_refs: [refs[0]], expected_source_refs: [fresh] })).isError).toBe(true);
    expect((await callTool(ctx, "upsert_item", { id: item.id, note: "撤回错误引用", source_refs_mode: "remove", source_refs: [fresh], expected_source_refs: [fresh] })).isError).toBe(false);
    expect((await getItem(app, item.id)).sourceRefs).toEqual([]);
    expect((await notify(app, { userId: "owner", title: "旧事件不复活", entityId: item.id, eventId: (await itemEvents(app, item.id))[0].id })).sourceRefs).toEqual([]);
    await expect(() => notify(app, { userId: "owner", title: "不能显式恢复", entityId: item.id, sourceRefs: [fresh] })).rejects.toThrow(/当前有效来源/);
    expect((await notify(app, { userId: "owner", title: "已纠正", entityId: item.id })).sourceRefs).toEqual([]);
  });

  it("keeps scheduled reminder evidence distinct from later progress", async () => {
    const { app, refs, fresh } = await fixture();
    const item = await upsertItem(app, undefined, { title: "发布", sourceRefs: refs, remindAt: "2030-01-01T09:00:00Z" });
    await upsertItem(app, item.id, { sourceRefs: [fresh], note: "提醒：补一份发布说明", priority: 1 });
    expect(await reminderSourceRefs(app, await getItem(app, item.id))).toEqual(refs);
    await upsertItem(app, item.id, { remindAt: "2030-01-02T09:00:00Z", sourceRefs: [fresh] });
    expect(await reminderSourceRefs(app, await getItem(app, item.id))).toEqual([fresh]);
    await upsertItem(app, item.id, { title: "提醒：保留回滚方案", sourceRefs: refs });
    expect(await reminderSourceRefs(app, await getItem(app, item.id))).toEqual([fresh]);
    // Another device appends an older schedule, even though the item keeps the newer time.
    await addItemEvent(app, item.id, "reminder-scheduled", "提醒：2030-01-01T09:00:00Z", "agent", refs);
    expect(await reminderSourceRefs(app, await getItem(app, item.id))).toEqual([fresh]);
    // An older library only has the field change on the timeline.
    await run(app.db, "delete from item_events where item_id = ? and kind = 'reminder-scheduled'", item.id);
    expect(await reminderSourceRefs(app, await getItem(app, item.id))).toEqual([fresh]);
  });

  it("delivers stale-source reminders without leaking links or blocking later items", async () => {
    const { app, refs, fresh } = await fixture();
    const bad = await upsertItem(app, undefined, { title: "材料已删除的提醒", remindAt: "2000-01-01T00:00:00Z", sourceRefs: refs, detail: `[原文](${refs[0]})` });
    const good = await upsertItem(app, undefined, { title: "正常提醒", remindAt: "2000-01-01T00:00:00Z", sourceRefs: [fresh] });
    await deleteSource(app, refs[0].replace(/^src:/, "").split("#")[0]);
    await deliverDueReminders(app);
    const notices = await listNotifications(app, "owner");
    expect(notices.find((n) => n.entityId === bad.id)?.sourceRefs).toEqual([]);
    expect(notices.find((n) => n.entityId === bad.id)?.body).toBe("原文");
    expect(notices.find((n) => n.entityId === good.id)?.sourceRefs).toEqual([fresh]);
    expect((await getItem(app, bad.id)).remindAt).toBeNull();
    expect((await getItem(app, good.id)).remindAt).toBeNull();
    expect((await itemEvents(app, bad.id)).find((e) => e.kind === "reminded")?.sourceRefs).toEqual(refs);
  });

  it("discovers unrelated-space items without expanding ordinary read/write scope, then routes safely", async () => {
    const { app, ctx, fresh } = await fixture();
    const target = await upsertItem(app, undefined, { spaceId: "project-a", title: "接口 Schema 交付" });
    app.baseUrl = "http://127.0.0.1:1";
    const prepared = await prepareRun(app, { actor: { role: "ingest" }, spaceId: "personal", runId: null });
    const bg = (await toolContextForToken(app, prepared.token))!;
    try {
      expect(bg.spaces).toEqual(["personal"]);
      expect(bg.writable).toEqual(["personal"]);
      const restricted = await prepareRun(app, { actor: { role: "ingest" }, spaceId: "personal", spaces: ["personal"], runId: null });
      try {
        expect((await callTool((await toolContextForToken(app, restricted.token))!, "list_items", { space: "*", query: "Schema" })).text).not.toContain(target.id);
      } finally { await revokeToolToken(restricted.token); }
      expect((await callTool(bg, "list_items", { space: "*", query: "Schema" })).text).toContain(target.id);
      expect((await callTool(bg, "read_item", { item_id: target.id })).isError).toBe(false);
      expect((await callTool(bg, "upsert_item", { id: target.id, note: "越权" })).isError).toBe(true);
      expect((await callTool(bg, "notify", { entity_id: target.id, title: "越权", body: "x" })).isError).toBe(true);
      // 整理 hands progress in as a finding (record_findings), no longer with propose_item_update.
      expect((await callTool(bg, "propose_item_update", { item_id: target.id, note: "接口有更新", source_refs: [fresh] })).isError).toBe(true);
      const args = { findings: [{ kind: "progress", summary: "接口有更新", refs: [fresh], item_id: target.id }] };
      const proposed = await callTool(bg, "record_findings", args);
      expect(proposed.isError, proposed.text).toBe(false);
      // The owner's own item: the host puts the progress on its timeline at once, the item itself untouched, and nothing waits for a look.
      const id = /（(ip\w+)）/.exec(proposed.text)![1];
      expect(proposed.text).toContain("的时间线");
      expect((await callTool(bg, "record_findings", args)).text).toContain(id);
      expect(await getItem(app, target.id)).toMatchObject({ sourceRefs: [fresh], status: "open" });
      expect((await itemEvents(app, target.id)).filter((e) => e.text.startsWith("接口有更新\n（「"))).toHaveLength(1);
      expect(await one(app.db, "select status,resolved_by from item_update_proposals where id=?", id)).toEqual({ status: "apply", resolved_by: "host" });
      expect((await callTool(ctx, "list_item_proposals", {})).text).not.toContain(id);
      expect((await callTool(ctx, "resolve_item_proposal", { proposal_id: id, action: "apply", reason: "重复" })).isError).toBe(true);
    } finally { await revokeToolToken(prepared.token); }
  });

  it("does not discover inaccessible spaces or allow member readers to write or notify", async () => {
    const { app, refs } = await fixture();
    await createUser(app, { id: "wang", name: "小王" });
    await addMember(app, "project-a", "wang", "reader");
    const target = await upsertItem(app, undefined, { spaceId: "project-a", userId: "wang", title: "用户事项" });
    const secret = await upsertItem(app, undefined, { userId: "wang", title: "不可访问事项" });
    for (let i = 0; i < 101; i++) await upsertItem(app, undefined, { userId: "wang", title: `隐藏高优先级事项 ${i}`, priority: 1 });
    const member: ToolContext = { app, runId: null, spaceId: "personal-wang", spaces: ["personal-wang", "project-a"], tools: null, actor: "agent", userId: "wang" };
    const visible = (await callTool(member, "list_items", { space: "*" })).text;
    expect(visible).not.toContain(secret.id);
    expect(visible).toContain(target.id);
    expect((await callTool(member, "read_item", { item_id: secret.id })).isError).toBe(true);
    expect((await callTool(member, "upsert_item", { id: target.id, note: "越权" })).isError).toBe(true);
    expect((await callTool(member, "notify", { entity_id: target.id, title: "x", body: "x" })).isError).toBe(true);
    expect((await callTool(member, "upsert_item", { title: "引用机密", source_refs: refs })).isError).toBe(true);
    expect((await callTool(member, "repair_item_association", {})).isError).toBe(true);
  });

  it("rejects forged button targets and unauthorized operators against persisted payload", async () => {
    const { app } = await fixture();
    const a = await upsertItem(app, undefined, { title: "任务 A" }), b = await upsertItem(app, undefined, { title: "任务 B" });
    await recordInteraction(app, { messageId: "om_card", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: a.id } });
    const press = (id: string, who = "ou_owner") => handleCardAction(app, { operator: { open_id: who }, context: { open_message_id: "om_card" }, action: { value: { action: `item:done:${id}` } } });
    expect((await press(b.id)).toast.type).toBe("error");
    expect((await press(a.id, "ou_unknown")).toast.type).toBe("error");
    expect((await getItem(app, a.id)).status).toBe("open");
    expect((await getItem(app, b.id)).status).toBe("open");
    expect((await press(a.id)).toast.type).toBe("success");
    expect((await getItem(app, a.id)).status).toBe("done");
  });

  it("digest card: reopens or keeps only the items it lists, and stays usable for the rest", async () => {
    const { app } = await fixture();
    const gone = await upsertItem(app, undefined, { title: "已过期的事项" });
    await upsertItem(app, gone.id, { status: "expired", note: "自动过期" }, "agent");
    const soon = await upsertItem(app, undefined, { title: "明天过期的事项" });
    const other = await upsertItem(app, undefined, { title: "不在卡片里" });
    const card = JSON.stringify(await itemDigestCard(app, { id: "n1", at: "", title: "事项清点", body: "…", link: null, readAt: null, userId: "owner", digest: { closed: [gone.id], soon: [soon.id] } }));
    expect(card).toContain(`item:reopen:${gone.id}`);
    expect(card).toContain(`item:keep:${soon.id}`);
    await recordInteraction(app, { messageId: "om_digest", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { digest: true, itemIds: [gone.id, soon.id], userId: "owner" } });
    const press = (action: string) => handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_digest" }, action: { value: { action } } });
    expect((await press(`item:keep:${other.id}`)).toast.type).toBe("error");
    expect((await press(`item:reopen:${gone.id}`)).toast.content).toMatch(/已恢复/);
    expect((await getItem(app, gone.id)).status).toBe("open");
    expect((await press(`item:keep:${soon.id}`)).toast.content).toMatch(/已保留/);
    expect((await itemEvents(app, soon.id)).at(-1)!.actor).toBe("user");
  });

  it("rejects a stale callback that was waiting while maintenance expired the card", async () => {
    const { app } = await fixture();
    const item = await upsertItem(app, undefined, { title: "旧事项" });
    const interaction = await recordInteraction(app, { messageId: "om_race", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: item.id } });
    // Expire the real row after the first read, before the handler checks it again.
    const lookup = messages.interactionForMessage;
    const first = vi.spyOn(messages, "interactionForMessage").mockImplementationOnce(async (app, id) => {
      const card = await lookup(app, id);
      await run(app.db, "update card_interactions set status='expired' where id=?", interaction);
      return card;
    });
    try {
      const pending = handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: "om_race" }, action: { value: { action: `item:done:${item.id}` } } }, async () => "本人");
      expect((await pending).toast.type).toBe("warning");
    } finally { first.mockRestore(); }
    expect((await getItem(app, item.id)).status).toBe("open");
    expect((await getInteraction(app, interaction))?.status).toBe("expired");
  });

  it("keeps proposals pending when item editing is revoked in the target space", async () => {
    const { app, ctx } = await fixture();
    const userId = (await createUser(app, { id: "editor", name: "编辑者" })).id;
    const spaceId = "project-a";
    await addMember(app, spaceId, userId, "contributor");
    const member = { ...ctx, userId, spaceId, spaces: [spaceId] };
    const item = await upsertItem(app, undefined, { userId, spaceId, title: "目标事项" });
    const doc = await upsertSource(app, { spaceId, kind: "note", uri: "note:report", title: "报告", text: "进展" });
    const proposal = await callTool(member, "propose_item_update", { item_id: item.id, note: "进展", source_refs: [`src:${doc.id}#L1-L1`] });
    expect(proposal.isError, proposal.text).toBe(false);
    const id = /提案 (ip\w+)/.exec(proposal.text)![1];
    expect(await contextToolNames(member)).toContain("resolve_item_proposal");
    for (const cap of ["items.edit", "items.operate"])
      await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'space',?,'deny','0','owner')", userId, cap, spaceId);
    expect(await contextToolNames(member)).not.toContain("resolve_item_proposal");
    const args = { proposal_id: id, action: "apply", reason: "复核" };
    for (const spaces of [[spaceId], [spaceId, "personal-editor"]])
      expect((await callTool({ ...member, spaces }, "resolve_item_proposal", args)).isError).toBe(true);
    expect(await one(app.db, "select status from item_update_proposals where id=?", id)).toMatchObject({ status: "pending" });
    expect((await getItem(app, item.id)).sourceRefs).toEqual([]);
  });

  it("can reject a proposal after its source is deleted, with a durable resolution", async () => {
    const { app, ctx, fresh } = await fixture();
    const item = await upsertItem(app, undefined, { title: "接口交付", spaceId: "project-a" });
    // Progress for an item that has closed is not merged and does not reopen it; the row says so.
    await upsertItem(app, item.id, { status: "done" }, "user");
    const result = await callTool(ctx, "propose_item_update", { item_id: item.id, note: "过期进展", source_refs: [fresh] });
    const id = /（(ip\w+)）/.exec(result.text)![1];
    expect(result.text).toContain("没有并入");
    expect(await getItem(app, item.id)).toMatchObject({ status: "done", sourceRefs: [] });
    expect(await one(app.db, "select status,resolution from item_update_proposals where id=?", id)).toMatchObject({ status: "reject", resolution: "事项已经结束或不在了，没有并入" });
    // What piled up before (pending rows) is settled by the sweep the same way, once.
    const open = await upsertItem(app, undefined, { title: "接口联调", spaceId: "project-a" });
    for (const [pid, target] of [["ip_old1", open.id], ["ip_old2", item.id]])
      await run(app.db, "insert into item_update_proposals(id,item_id,user_id,from_space,note,source_refs,created_at) values(?,?,'owner','personal','以前攒下的进展',?,?)", pid, target, JSON.stringify([fresh]), "2026-11-01T00:00:00.000Z");
    const { settleItemUpdates } = await import("../../../src/context/items/changes/update-proposals.ts");
    expect(await settleItemUpdates(app)).toEqual({ applied: 1, rejected: 1 });
    expect(await settleItemUpdates(app)).toEqual({ applied: 0, rejected: 0 });
    expect((await itemEvents(app, open.id)).find((e) => e.text.startsWith("以前攒下的进展"))).toMatchObject({ at: "2026-11-01T00:00:00.000Z" });
  });

  it("retains shared evidence for unmoved events when repairing an association", async () => {
    const { app, ctx, refs, fresh } = await fixture();
    const from = await upsertItem(app, undefined, { title: "季度计划", sourceRefs: [refs[0]] });
    const keptEvent = (await itemEvents(app, from.id))[0];
    const to = await upsertItem(app, undefined, { title: "独立交付", spaceId: "project-a" });
    await upsertItem(app, from.id, { note: "待迁移进展", sourceRefs: [refs[0], fresh] });
    const movedEvent = (await itemEvents(app, from.id)).at(-1)!;
    const origin = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "整理", notBefore: "2999-01-01T00:00:00Z" });
    const n = await notify(app, { userId: "owner", title: "进展", entityId: from.id, eventId: movedEvent.id, runId: origin.id });
    const args = { from_item_id: from.id, to_item_id: to.id, event_ids: [movedEvent.id], source_refs: [refs[0], fresh], expected_source_refs: [refs[0], fresh], run_id: origin.id, notification_id: n.id, title: "独立交付进展", body: "交付更新", reason: "纠正错误关联" };
    const preview = await callTool(ctx, "repair_item_association", args);
    expect(preview.isError, preview.text).toBe(false);
    expect(JSON.parse(preview.text).snapshot).toMatchObject({ retainedSourceRefs: [refs[0]], removedSourceRefs: [fresh] });
    expect((await getItem(app, from.id)).sourceRefs).toEqual([refs[0], fresh]);
    const result = await callTool(ctx, "repair_item_association", { ...args, apply: true });
    expect(result.isError, result.text).toBe(false);
    expect((await getItem(app, from.id)).sourceRefs).toEqual([refs[0]]);
    expect((await getItem(app, to.id)).sourceRefs).toEqual([refs[0], fresh]);
    expect(await itemEvents(app, from.id)).toContainEqual(keptEvent);
    expect(await itemEvents(app, from.id)).not.toContainEqual(movedEvent);
    expect(await itemEvents(app, to.id)).toContainEqual({ ...movedEvent, itemId: to.id });
    expect((await notify(app, { userId: "owner", title: "保留事件仍可通知", entityId: from.id, eventId: keptEvent.id })).sourceRefs).toEqual([refs[0]]);
    const audit = /审计 (ir\w+)/.exec(result.text)![1];
    const saved = await callTool(ctx, "read_item_repair", { repair_id: audit });
    expect(JSON.parse(JSON.parse(saved.text).snapshot)).toMatchObject({ retainedSourceRefs: [refs[0]], removedSourceRefs: [fresh] });
  });

  it("previews and repairs only exact history, invalidates stale cards and refreshes coherent buttons with audit", async () => {
    const { app, ctx, refs, fresh } = await fixture();
    const from = await upsertItem(app, undefined, { title: "季度计划", sourceRefs: refs });
    const to = await upsertItem(app, undefined, { spaceId: "project-a", title: "接口 Schema 交付" });
    await upsertItem(app, from.id, { note: "接口进展挂错", sourceRefs: [fresh] });
    const event = (await itemEvents(app, from.id)).at(-1)!;
    const origin = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "整理", notBefore: "2999-01-01T00:00:00Z" });
    const n = await notify(app, { userId: "owner", title: "进展", body: "待复核", entityId: from.id, sourceRefs: [fresh], runId: origin.id });
    const interaction = await recordInteraction(app, { messageId: "om_old", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: from.id, notificationId: n.id } });
    const repeated = await notify(app, { userId: "owner", title: "重复通知", body: "待复核", entityId: from.id, sourceRefs: [fresh], runId: origin.id });
    const duplicateCard = await recordInteraction(app, { messageId: "om_duplicate", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: from.id, notificationId: n.id } });
    const repeatedCard = await recordInteraction(app, { messageId: "om_repeated", chatId: "oc_owner", conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: from.id, notificationId: repeated.id } });
    const args = { notification_ids: [repeated.id], interaction_ids: [duplicateCard, repeatedCard], from_item_id: from.id, to_item_id: to.id, event_ids: [event.id], source_refs: [fresh], expected_source_refs: [...refs, fresh], notification_id: n.id, interaction_id: interaction, run_id: origin.id, title: "接口交付更新", body: "Schema 已明确", reason: "误关联具体交付", apply: false };
    expect((await callTool(ctx, "repair_item_association", args)).isError).toBe(false);
    expect(await itemEvents(app, from.id)).toContainEqual(event);
    expect((await callTool(ctx, "inspect_item_notification", { notification_id: n.id })).text).toContain(interaction);
    const noNotice = await callTool(ctx, "repair_item_association", { ...args, notification_id: undefined, interaction_id: undefined, notification_ids: undefined, interaction_ids: undefined, apply: true });
    expect(noNotice.isError).toBe(true);
    expect(noNotice.text).toContain("不能遗漏");
    const invalid = await callTool(ctx, "repair_item_association", { ...args, event_ids: [(await itemEvents(app, to.id))[0].id], apply: true });
    expect(invalid.isError).toBe(true);
    expect((await callTool(ctx, "repair_item_association", { ...args, interaction_id: undefined, apply: true })).isError).toBe(true);
    const result = await callTool(ctx, "repair_item_association", { ...args, apply: true });
    expect(result.isError, result.text).toBe(false);
    expect((await getItem(app, from.id)).sourceRefs).toEqual(refs);
    expect((await getItem(app, to.id)).sourceRefs).toEqual([fresh]);
    expect(await itemEvents(app, to.id)).toContainEqual({ ...event, itemId: to.id });
    for (const id of [interaction, duplicateCard, repeatedCard]) expect(await getInteraction(app, id)).toMatchObject({ status: "expired", payload: { itemId: to.id } });
    expect((await listNotifications(app, "owner")).find((x) => x.id === n.id)?.entityId).toBe(to.id);
    expect((await getRun(app, origin.id)).output.itemAssociationCorrection).toMatchObject({ itemId: to.id });
    expect((await callTool(ctx, "repair_item_association", { ...args, apply: true })).isError).toBe(true);
    const audit = /审计 (ir\w+)/.exec(result.text)![1];
    expect((await callTool(ctx, "read_item_repair", { repair_id: audit })).text).toContain("接口进展挂错");
    setLarkClient({ im: { message: { patch: async () => { throw new Error("模拟网络失败"); } } } });
    expect((await callTool(ctx, "refresh_item_notification", { interaction_id: interaction, reason: "修复卡片" })).isError).toBe(true);
    expect((await getInteraction(app, interaction))?.status).toBe("expired");
    let patched = "";
    setLarkClient({ im: { message: { patch: async (p: any) => { patched = p.data.content; return { code: 0 }; } } } });
    expect((await callTool(ctx, "refresh_item_notification", { interaction_id: interaction, reason: "重试修复卡片" })).isError).toBe(false);
    // The refreshed card answers through its feedback form (这件事办完了 settles the item it now belongs to).
    expect(patched).toContain('"value":"done"');
    expect(patched).not.toContain(from.id);
    expect(patched).not.toContain("example.com/plan");
    expect(await getInteraction(app, interaction)).toMatchObject({ status: "open", payload: { itemId: to.id } });
    expect((await one<{ n: number }>(app.db, "select count(*) n from item_repairs"))?.n).toBe(3);
    // An older PATCH may finish after a second repair and a newer refresh.
    const finalItem = await upsertItem(app, undefined, { spaceId: "project-a", title: "最终独立交付" });
    let release!: () => void, started!: () => void;
    const waitPatch = new Promise<void>((resolve) => { release = resolve; });
    const patchStarted = new Promise<void>((resolve) => { started = resolve; });
    let requests = 0;
    setLarkClient({ im: { message: { patch: async (p: any) => {
      if (++requests === 1) { started(); await waitPatch; }
      patched = p.data.content;
      return { code: 0 };
    } } } });
    const oldRefresh = callTool(ctx, "refresh_item_notification", { interaction_id: interaction, reason: "并发中的旧刷新" });
    await patchStarted;
    const movedAgain = await callTool(ctx, "repair_item_association", { ...args, from_item_id: to.id, to_item_id: finalItem.id, expected_source_refs: [fresh], title: "最终交付", apply: true });
    expect(movedAgain.isError, movedAgain.text).toBe(false);
    expect((await callTool(ctx, "refresh_item_notification", { interaction_id: interaction, reason: "新版本刷新" })).isError).toBe(false);
    expect((await getInteraction(app, interaction))?.status).toBe("open");
    release();
    expect((await oldRefresh).isError).toBe(true);
    expect(await getInteraction(app, interaction)).toMatchObject({ status: "expired", payload: { itemId: finalItem.id } });
    expect((await callTool(ctx, "refresh_item_notification", { interaction_id: interaction, reason: "冲突后重试" })).isError).toBe(false);
    expect(patched).toContain("最终交付");
    expect(patched).toContain('"value":"done"');

  });
});
