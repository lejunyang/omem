import { seqMap } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { createRun, runUser, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { addScope } from "../../../src/kernel/agent/run/run-scope.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { offerDeadlineChecks, queueDeadlineCheck } from "../../../src/context/items/changes/deadline-check.ts";
import { deliverDueReminders } from "../../../src/context/items/reminders.ts";
import { addItemEvent, getItem, itemEvents, upsertItem, type ItemInput } from "../../../src/context/items/store.ts";
import { pendingActions } from "../../../src/context/items/pending.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { testApp } from "../../helpers.ts";

const HOUR = 3600_000;
let app: Awaited<ReturnType<typeof testApp>>;
let now: Date;
const at = (hours: number) => new Date(now.getTime() + hours * HOUR).toISOString();
async function make(input: ItemInput = {}) {
  const i = await upsertItem(app, undefined, { title: "核对项目 A 的材料", dueAt: at(36), ...input });
  await run(app.db, "update items set created_at=? where id=?", at(-48), i.id);
  await run(app.db, "update item_events set at=? where item_id=?", at(-48), i.id);
  return i;
}
const cards = async () => seqMap(await all<{ id: string }>(app.db, "select id from asks where json_extract(context,'$.handler')='item-deadline-check'"), r => getAsk(app, r.id));
const report = "已查到两张表的字段不同。下一步：助手先核对映射；需本人确认验收范围。";
async function finish(id: string) {
  await setRunOutput(app, id, { summary: report });
  await run(app.db, "update runs set status='done', finished_at=? where id=?", now.toISOString(), id);
}

beforeEach(async () => {
  app = await testApp();
  app.config.timezone = "UTC";
  app.config.notify.quietStart = app.config.notify.quietEnd = 0;
  now = new Date(Date.now() + 5000);
}, 30_000);
afterEach(async () => {
  // Let the standard fallback ask notification finish before closing the fixture.
  await new Promise(resolve => setImmediate(resolve));
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

describe("临期预查", () => {
  it("只选本人有未来截止、未结束、少于 48 小时且超过 24 小时没有动静的事项", async () => {
    await make({ dueAt: null });
    await make({ dueAt: at(-1) });
    await make({ dueAt: at(48) });
    await make({ status: "done" });
    await make({ status: "candidate" });
    await make({ userId: "member-example" });
    const newItem = await upsertItem(app, undefined, { title: "新建事项", dueAt: at(1) });
    const withEvent = await make();
    await addItemEvent(app, withEvent.id, "note", "已核对", "agent");
    const withRun = await make();
    const job = await createRun(app, { userId: "owner", kind: "ask", title: "核对过" });
    await addScope(app, job.id, "item", withRun.id);
    await run(app.db, "update runs set status='done',finished_at=? where id=?", at(-2), job.id);
    const withQueuedRun = await make();
    await createRun(app, { userId: "owner", kind: "code", title: "排队", input: { itemId: withQueuedRun.id } });
    const withFlow = await make();
    await run(app.db, "insert into item_flows(item_id,flow_id,definition,started_at,started_by,updated_at) values(?,'sample','{}',?,'owner',?)", withFlow.id, at(-40), at(-40));
    expect(await queueDeadlineCheck(app, now)).toBeNull();
    const ok = await make({ dueAt: new Date(at(20)).toISOString().replace(/Z$/, "+00:00") });
    expect((await queueDeadlineCheck(app, now))?.input).toMatchObject({ itemId: ok.id, deadline: at(20) });
    expect(await itemEvents(app, newItem.id)).toHaveLength(1);
  });

  it("免打扰不排队，同一截止无论成败只触发一次，延后才可再查", async () => {
    const item = await make();
    const hour = now.getUTCHours();
    app.config.notify.quietStart = hour;
    app.config.notify.quietEnd = (hour + 1) % 24;
    expect(await queueDeadlineCheck(app, now)).toBeNull();
    app.config.notify.quietStart = app.config.notify.quietEnd = 0;
    const first = (await queueDeadlineCheck(app, now))!;
    expect(await queueDeadlineCheck(app, now)).toBeNull();
    await run(app.db, "update runs set status='failed', created_at=?, finished_at=? where id=?", at(-26), at(-26), first.id);
    expect(await queueDeadlineCheck(app, now)).toBeNull();
    await run(app.db, "update items set due_at=? where id=?", at(30), item.id);
    expect(await queueDeadlineCheck(app, now)).toBeNull();
    await upsertItem(app, item.id, { dueAt: at(40) }, "user");
    expect(await queueDeadlineCheck(app, now)).toBeNull();
    await run(app.db, "update item_events set at=? where item_id=?", at(-25), item.id);
    expect((await queueDeadlineCheck(app, now))?.input).toMatchObject({ itemId: item.id, deadline: at(40) });
  });

  it("已有定时提醒时只发一张带结论的卡，只有本人可继续原事项会话", async () => {
    const item = await make({ remindAt: at(1) });
    const job = (await queueDeadlineCheck(app, now))!;
    await finish(job.id);
    await offerDeadlineChecks(app, now);
    expect(await cards()).toHaveLength(0);
    const hour = new Date(at(1)).getUTCHours();
    app.config.notify.quietStart = hour;
    app.config.notify.quietEnd = (hour + 1) % 24;
    expect((await deliverDueReminders(app, new Date(at(1)))).map(i => i.id)).toEqual([item.id]);
    expect(await deliverDueReminders(app, new Date(at(1)))).toEqual([]);
    await offerDeadlineChecks(app, now);
    const [card] = await cards();
    expect(await cards()).toHaveLength(1);
    expect(card.question).toContain(report);
    expect(await one(app.db, "select 1 from asks where id=? and json_extract(context,'$.scheduledReminder')=1", card.id)).toBeTruthy();
    expect(card.options.map(o => o.label)).toEqual(["按这个开始", "先不用"]);
    expect((await itemEvents(app, item.id)).find(e => e.kind === "reminded")?.text).toBe("提醒已并入临期预查卡");
    expect((await listNotifications(app, "owner")).filter(n => n.entityId === item.id)).toEqual([]);
    expect((await pendingActions(app, "owner")).some(a => a.askId === card.id && a.itemId === item.id)).toBe(true);
    await expect(answerAsk(app, card.id, { by: "member-example", choice: 0 })).rejects.toThrow();
    await answerAsk(app, card.id, { by: "owner", choice: 0 });
    const thread = (await one<{ id: string }>(app.db, "select id from conversations where json_extract(settings,'$.itemId')=?", item.id))!;
    expect(await one(app.db, "select 1 from item_materials where item_id=? and kind='conversation' and ref=?", item.id, thread.id)).toBeTruthy();
    expect(await one(app.db, "select 1 from runs where lane=? and kind='ask'", thread.id)).toBeTruthy();
    const continuation = (await one<{ text: string }>(app.db, "select text from messages where conversation_id=? and role='user'", thread.id))!;
    expect(continuation.text).toContain("flow_start 的内联阶段清单");
    expect(continuation.text).toContain("需要确认的外部动作照常确认");
  });

  it("预查卡送达后新设的提醒到点照发，不重复预查", async () => {
    const item = await make({ remindAt: at(1) });
    await finish((await queueDeadlineCheck(app, now))!.id);
    await deliverDueReminders(app, new Date(at(1)));
    const [card] = await cards();
    await answerAsk(app, card.id, { by: "owner", choice: 1 });
    await upsertItem(app, item.id, { remindAt: at(2) }, "user");
    expect(await deliverDueReminders(app, new Date(at(1)))).toEqual([]);
    await deliverDueReminders(app, new Date(at(2)));
    expect(await deliverDueReminders(app, new Date(at(2)))).toEqual([]);
    expect(await cards()).toHaveLength(1);
    expect((await listNotifications(app, "owner")).filter(n => n.entityId === item.id && n.title.startsWith("提醒："))).toHaveLength(1);
    // A reminder set by an older device only has a field change on its timeline.
    await upsertItem(app, item.id, { remindAt: at(3) }, "user");
    await run(app.db, "delete from item_events where item_id = ? and kind = 'reminder-scheduled' and text = ?", item.id, `提醒：${at(3)}`);
    await deliverDueReminders(app, new Date(at(3)));
    expect((await listNotifications(app, "owner")).filter(n => n.entityId === item.id && n.title.startsWith("提醒："))).toHaveLength(2);
  });

  it("提醒等不及预查时仍照常发，迟到的结果不再发第二条", async () => {
    const item = await make({ remindAt: at(1) });
    const job = (await queueDeadlineCheck(app, now))!;
    expect(await deliverDueReminders(app, new Date(at(1)))).toEqual([]);
    expect((await deliverDueReminders(app, new Date(at(2)))).map(i => i.id)).toEqual([item.id]);
    // In production the reminder event is recorded at the time of delivery.
    await run(app.db, "update item_events set at=? where item_id=? and kind='reminded'", at(2), item.id);
    await finish(job.id);
    await offerDeadlineChecks(app, new Date(at(2)));
    expect(await cards()).toEqual([]);
    expect((await listNotifications(app, "owner")).filter(n => n.entityId === item.id)).toHaveLength(1);
  });

  it("无定时提醒的结论也进入待处理；改期后不能用旧卡继续", async () => {
    const item = await make();
    await finish((await queueDeadlineCheck(app, now))!.id);
    await offerDeadlineChecks(app, now);
    await offerDeadlineChecks(app, now);
    const [card] = await cards();
    expect(await cards()).toHaveLength(1);
    await upsertItem(app, item.id, { dueAt: at(47) });
    await expect(answerAsk(app, card.id, { choice: 0, by: "owner" })).rejects.toThrow("已改期");
    await offerDeadlineChecks(app, now);
    expect((await getAsk(app, card.id)).status).not.toBe("pending");
    expect((await getItem(app, item.id)).status).toBe("open");
  });
  it("成员的事项也预查：运行归成员；成员默认不推，卡片只在网页待处理，到点提醒照常", async () => {
    await createUser(app, { id: "ann", name: "小安" });
    const item = await make({ userId: "ann", spaceId: personalSpaceId("ann") });
    const job = (await queueDeadlineCheck(app, now))!;
    expect(job.spaceId).toBe(personalSpaceId("ann"));
    expect(await runUser(app, job.id)).toBe("ann");
    await finish(job.id);
    await offerDeadlineChecks(app, now);
    const [card] = await cards();
    expect(card.userId).toBe("ann");
    expect(await one(app.db, "select 1 from asks where id=? and json_extract(context,'$.notificationOnly')=1", card.id)).toBeTruthy();
    expect((await pendingActions(app, "ann")).some(a => a.askId === card.id)).toBe(true);
    const notice = (await listNotifications(app, "ann", 50)).find(n => n.entityId === item.id)!;
    expect(notice.quiet).toContain("只记在这里");
    // Only she may continue from it.
    await expect(answerAsk(app, card.id, { by: "owner", choice: 0 })).rejects.toThrow();
    // The owner turns her on: the next card goes out as usual.
    app.config.members.assist.people.ann = { push: true };
    const other = await make({ userId: "ann", spaceId: personalSpaceId("ann"), title: "核对项目 B 的材料" });
    await run(app.db, "update runs set status='done' where id=?", job.id);
    const second = (await queueDeadlineCheck(app, now))!;
    expect(second.input).toMatchObject({ itemId: other.id });
    await finish(second.id);
    await offerDeadlineChecks(app, now);
    const pushed = (await cards()).find(c => c.id !== card.id)!;
    expect(await one(app.db, "select 1 from asks where id=? and json_extract(context,'$.notificationOnly') is null", pushed.id)).toBeTruthy();
  });
});
