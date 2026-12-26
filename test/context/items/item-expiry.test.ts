import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { sendItemDigests, sweepItems } from "../../../src/kernel/agent/jobs.ts";
import { createRun, getRun, listRuns, runUser } from "../../../src/kernel/agent/run/runs.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { applyBacklog, candidatesTask, digestBody, digestFor, dueItems, expireDue, expiringForReview, expiringTask, handledCandidates, itemExpiry, keepItem, LATER_DAYS, markChecked, markExpiryReviewed } from "../../../src/context/items/changes/expiry.ts";
import { addItemEvent, getItem, itemEvents, upsertItem } from "../../../src/context/items/store.ts";
import { deliverDueReminders } from "../../../src/context/items/reminders.ts";
import { sweepCandidates } from "../../../src/context/items/work/auto.ts";
import { writeParent } from "../../../src/context/items/tree.ts";
import { chatOpenItems } from "../../../src/context/sources/profiles.ts";
import { recordFinding, retractFindingAs, reviseFinding } from "../../../src/context/sources/findings.ts";
import { markIngestRead, upsertSource } from "../../../src/context/sources/store.ts";
import { testApp } from "../../helpers.ts";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
/** Pretend the item was made, and last moved, `days` ago. */
async function age(app: Awaited<ReturnType<typeof testApp>>, id: string, days: number) {
  await run(app.db, "update items set created_at = ?, updated_at = ? where id = ?", ago(days), ago(days), id);
  await run(app.db, "update item_events set at = ? where item_id = ?", ago(days), id);
}
const line = (ms: number, who: string, text: string, id: string) => `[${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}] ${who}: ${text} (${id})`;

afterEach(() => setLarkCliForTests(null));

describe("items close themselves", () => {
  it("expires by kind from the last real progress; a time still ahead holds it, a reminder goes a day after", async () => {
    const app = await testApp();
    const todo = await upsertItem(app, undefined, { title: "补齐报销单" });
    expect((await itemExpiry(app, todo))!.text).toMatch(/14 天没有新进展/);
    const later = await upsertItem(app, undefined, { title: "月底交审计材料", dueAt: new Date(Date.now() + 30 * DAY).toISOString() });
    expect((await itemExpiry(app, later))!.text).toMatch(/截止时间过后 1 天/);
    const meeting = await upsertItem(app, undefined, { title: "参加周会", kind: "reminder", remindAt: ago(2) });
    expect(Date.parse((await itemExpiry(app, meeting))!.at)).toBeLessThan(Date.now());

    await age(app, todo.id, 20);
    // An agent note without evidence is not progress; the owner's note is.
    await addItemEvent(app, todo.id, "note", "仍在等待", "agent");
    expect((await dueItems(app)).map((d) => d.item.id)).toContain(todo.id);
    await addItemEvent(app, todo.id, "note", "我周五交", "user");
    expect((await dueItems(app)).map((d) => d.item.id)).not.toContain(todo.id);
  });

  it("截止和提醒取较晚的时间，保留或恢复的提醒不在下一轮立即过期", async () => {
    const app = await testApp();
    onTestFinished(() => app.db.close());
    const future = ago(-3);
    const todo = await upsertItem(app, undefined, { title: "交完材料再确认", dueAt: ago(5), remindAt: future });
    await age(app, todo.id, 25);
    const candidate = await upsertItem(app, undefined, { title: "继续留意", status: "candidate", dueAt: ago(5), remindAt: future });
    await age(app, candidate.id, 25);
    expect(await sweepCandidates(app)).toEqual([]);
    const early = await upsertItem(app, undefined, { title: "提前准备", kind: "reminder", remindAt: ago(5), dueAt: future });
    const kept = await upsertItem(app, undefined, { title: "保留旧提醒", kind: "reminder", remindAt: ago(4) });
    const closed = await upsertItem(app, undefined, { title: "之后恢复", kind: "reminder", dueAt: ago(4) });
    const parent = await upsertItem(app, undefined, { title: "整组核对", kind: "reminder", remindAt: ago(5) });
    const child = await upsertItem(app, undefined, { title: "核对清单" });
    await writeParent(app, child.id, parent.id);
    const after = new Date(Date.parse(future) + DAY).toISOString();
    expect((await itemExpiry(app, await getItem(app, todo.id)))?.at).toBe(after);
    expect((await itemExpiry(app, early))?.at).toBe(after);
    expect(await itemExpiry(app, parent)).toBeNull();
    expect(await applyBacklog(app, "owner", [kept.id])).toEqual([closed.id]);
    await keepItem(app, closed.id);
    expect(await expireDue(app)).toEqual([]);
    for (const id of [kept.id, closed.id]) {
      const touched = (await itemEvents(app, id)).findLast(e => e.actor === "user")!;
      expect((await itemExpiry(app, await getItem(app, id)))?.at).toBe(new Date(Date.parse(touched.at) + DAY).toISOString());
    }
  });

  it("旧待办的提醒送达后，仍保留到次日", async () => {
    const app = await testApp();
    onTestFinished(() => app.db.close());
    await applyBacklog(app, "owner");
    const todo = await upsertItem(app, undefined, { title: "核对入账", dueAt: ago(5), remindAt: ago(0) });
    await age(app, todo.id, 25);
    expect(await expireDue(app)).toEqual([]);
    expect((await deliverDueReminders(app)).map(i => i.id)).toEqual([todo.id]);
    const after = await getItem(app, todo.id);
    expect(after.remindAt).toBeNull();
    const sent = (await itemEvents(app, todo.id)).find(e => e.kind === "reminded")!;
    const tomorrow = new Date(Date.parse(sent.at) + DAY);
    expect(await itemExpiry(app, after)).toEqual({ at: tomorrow.toISOString(), text: "提醒时间过后 1 天" });
    expect(await expireDue(app)).toEqual([]);
    expect(await expireDue(app, tomorrow)).toEqual([todo.id]);
  });

  it("旧提醒里无法识别的日期不阻断整批收尾", async () => {
    const app = await testApp();
    onTestFinished(() => app.db.close());
    const reminder = await upsertItem(app, undefined, { title: "等确认日期", kind: "reminder", remindAt: "待定", dueAt: ago(-4) });
    const other = await upsertItem(app, undefined, { title: "清理旧清单" });
    await age(app, other.id, 20);
    expect((await dueItems(app)).map(d => d.item.id)).toEqual([other.id]);
    expect((await itemExpiry(app, reminder))?.at).toBe(new Date(Date.parse(reminder.dueAt!) + DAY).toISOString());
  });

  it("leaves the backlog for the owner, expires the rest, and reopens on keep or new evidence", async () => {
    const app = await testApp();
    const old = await upsertItem(app, undefined, { title: "旧事项", kind: "decision" });
    const kept = await upsertItem(app, undefined, { title: "要留下的", kind: "decision" });
    await age(app, old.id, 30);
    await age(app, kept.id, 30);
    // Expiry started now: these were overdue before it, so the hourly sweep leaves them.
    expect(await expireDue(app)).toEqual([]);
    expect((await dueItems(app)).every((d) => d.backlog)).toBe(true);
    expect(await applyBacklog(app, "owner", [kept.id])).toEqual([old.id]);
    expect((await getItem(app, old.id)).status).toBe("expired");
    expect((await getItem(app, kept.id)).status).toBe("open");
    expect((await itemEvents(app, old.id)).at(-1)!.text).toMatch(/^本人收尾积压：7 天没有新进展/);
    // Closed by the owner's own review: not news for the next digest.
    expect((await digestFor(app, "owner"))?.closed ?? []).toEqual([]);

    // After the backlog, the sweep handles newly overdue items.
    const fresh = await upsertItem(app, undefined, { title: "新关注", kind: "watch" });
    await age(app, fresh.id, 8);
    expect(await expireDue(app)).toEqual([fresh.id]);

    // New evidence reopens an expired item; so does "keep".
    const src = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "note:x", title: "x", text: "进展" });
    await upsertItem(app, old.id, { sourceRefs: [`src:${src.id}#L1`], note: "有新消息" }, "agent");
    expect((await getItem(app, old.id)).status).toBe("open");
    await keepItem(app, fresh.id);
    expect((await getItem(app, fresh.id)).status).toBe("open");
    expect((await getItem(app, fresh.id)).closedAt).toBeNull();
  });

  it("finds items the owner acted on in the source chat, judges each piece once, and closes on DONE", async () => {
    const app = await testApp();
    let reactions: Record<string, string[]> = {};
    setLarkCliForTests(async (args) => {
      if (args.includes("auth")) return { data: { identities: { user: { openId: "ou_me" } } } };
      const id = args[args.indexOf("--message-ids") + 1];
      // The shape lark-cli's +messages-mget really returns (checked against the CLI).
      const mine = reactions[id] ?? [];
      return { data: { messages: [{ message_id: id, ...(mine.length ? { reactions: { counts: mine.map((t) => ({ count: "1", reaction_type: t })), details: mine.map((t) => ({ action_time: "1793267838", emoji_type: t, operator: { operator_id: "ou_me", operator_type: "user" } })) } } : {}) }], total: 1 } };
    });
    const t = Date.now() - 3 * 3600_000;
    const chat = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_x", title: "项目 A 群", text: [line(t, "小王", "@本人 员工号要加白", "om_1"), line(t + 60_000, "本人（本人）", "已经加白了", "om_2")].join("\n") });
    const item = await upsertItem(app, undefined, { title: "给员工号加白", sourceRefs: [`src:${chat.id}#L1`] });
    await run(app.db, "update items set created_at = ? where id = ?", ago(0.1), item.id);
    // A work line from the same chat is not closed by a reply there: its lifecycle ends it.
    const lineItem = await upsertItem(app, undefined, { kind: "line", title: "项目 A 上线", sourceRefs: [`src:${chat.id}#L1`] });
    await run(app.db, "update items set created_at = ? where id = ?", ago(0.1), lineItem.id);
    await applyBacklog(app, "owner");

    let cs = await handledCandidates(app);
    expect(cs.map((c) => c.item.id)).toEqual([item.id]);
    expect(cs[0].lines[0].text).toMatch(/已经加白了/);
    await markChecked(app, cs[0]);
    expect(await handledCandidates(app)).toEqual([]);

    // The sweep hands fresh evidence to the item-keeper once, with the lines cited.
    await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_x", title: "项目 A 群", text: [line(t, "小王", "@本人 员工号要加白", "om_1"), line(t + 60_000, "本人（本人）", "已经加白了", "om_2"), line(t + 120_000, "本人（本人）", "回归也过了", "om_3")].join("\n") });
    const r = await sweepItems(app);
    expect(r.settle).toBeTruthy();
    const settle = (await listRuns(app, { kind: "item-settle" }))[0];
    expect(await one(app.db, "select user_id from runs where id=?", settle.id)).toEqual({ user_id: "owner" });
    expect(settle.input.task).toMatch(/回归也过了.*src:/s);

    // A DONE reaction closes another item without a model.
    const other = await upsertItem(app, undefined, { title: "确认上线时间", sourceRefs: [`src:${chat.id}#L1`] });
    await run(app.db, "update items set created_at = ? where id = ?", ago(0.1), other.id);
    await run(app.db, "update item_checks set evidence_ms = ? where item_id = ?", Date.now(), item.id);
    reactions = { om_1: ["DONE"] };
    await handledCandidates(app);
    expect((await getItem(app, other.id)).status).toBe("done");
    expect((await itemEvents(app, other.id)).at(-1)!.text).toMatch(/推断已处理：本人对来源消息回了 DONE/);
  });

  it("settles through the tool and reports it in the daily digest", async () => {
    const app = await testApp();
    const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: "r_t", spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "item-follow" })))!;
    const a = await upsertItem(app, undefined, { title: "回复小李的排期" });
    const b = await upsertItem(app, undefined, { title: "看一下预览图问题" });
    const soon = await upsertItem(app, undefined, { title: "关注报警复发", kind: "watch" });
    await age(app, soon.id, 6.5);
    const r = await callTool(ctx, "settle_items", { verdicts: [{ item_id: a.id, verdict: "done", reason: "本人在群里答复了排期" }, { item_id: b.id, verdict: "keep", reason: "只说了“我看看”" }] });
    expect(r.text).toMatch(new RegExp(`${a.id} → done`));
    expect((await getItem(app, b.id)).status).toBe("open");

    // What closed is a record; what expires tomorrow is not announced.
    const d = (await digestFor(app, "owner"))!;
    expect(d.closed.map((c) => c.id)).toEqual([a.id]);
    expect(digestBody(app, d)).toMatch(/看起来已经处理了（1）[\s\S]*本人在群里答复了排期[\s\S]*不用你做什么/);
    expect(digestBody(app, d)).not.toContain("明天");
    const sent = await sendItemDigests(app);
    expect(sent[0].title).toBe("事项清点：1 件看起来已办");
    expect(sent[0].digest).toEqual({ closed: [a.id], soon: [] });
    // Nothing new since: no second card.
    expect(await sendItemDigests(app)).toEqual([]);
  });

  it("looks at what expires tomorrow once, without asking: let go, put aside for later, or kept with evidence", async () => {
    const app = await testApp();
    const drop = await upsertItem(app, undefined, { title: "看一下旧的预览图问题" });
    const later = await upsertItem(app, undefined, { title: "把导出脚本整理成工具" });
    const alive = await upsertItem(app, undefined, { title: "等小王给测试账号" });
    const fresh = await upsertItem(app, undefined, { title: "刚建的事" });
    for (const i of [drop, later, alive]) await age(app, i.id, 13.5);
    const due = await expiringForReview(app, { userId: "owner" });
    expect(due.map((d) => d.item.id).sort()).toEqual([drop.id, later.id, alive.id].sort());
    expect(await expiringTask(app, due)).toContain("把导出脚本整理成工具");
    // The sweep hands them to the item-keeper in one run; nothing is sent to the owner.
    const r = await sweepItems(app);
    const settle = (await listRuns(app, { kind: "item-settle" })).find((x) => x.id === r.settle)!;
    expect(await one(app.db, "select user_id from runs where id=?", settle.id)).toEqual({ user_id: "owner" });
    expect(settle.input.expiring).toEqual(expect.arrayContaining([drop.id, later.id, alive.id]));
    expect(await all(app.db, "select 1 from notifications")).toHaveLength(0);
    expect(await all(app.db, "select 1 from asks")).toHaveLength(0);

    const chat = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_y", title: "项目 A 群", text: "[2026-11-20 10:00] 小王 (id:om_9): 测试账号周四给" });
    const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: settle.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "item-follow" })))!;
    const said = await callTool(ctx, "settle_items", { verdicts: [
      { item_id: drop.id, verdict: "keep", reason: "没有下文" },
      { item_id: later.id, verdict: "later", reason: "该做但现在没人推" },
      { item_id: alive.id, verdict: "keep", reason: "小王说周四给测试账号", evidence: [`src:${chat.id}#L1`] },
    ] });
    expect(said.text).toContain(`${later.id} → 先放着`);
    for (const id of [drop.id, later.id, alive.id]) await markExpiryReviewed(app, id, settle.id);
    // Put aside: snoozed with a much longer period, said so on its timeline. Kept with evidence: its period starts again.
    expect((await getItem(app, later.id)).status).toBe("snoozed");
    expect((await itemEvents(app, later.id)).some((e) => e.text.startsWith("先放着以后再说"))).toBe(true);
    expect(Date.parse((await itemExpiry(app, await getItem(app, later.id)))!.at) - Date.now()).toBeGreaterThan((LATER_DAYS - 15) * 86_400_000);
    expect(Date.parse((await itemExpiry(app, await getItem(app, alive.id)))!.at) - Date.now()).toBeGreaterThan(13 * 86_400_000);
    // Looked at once: not handed over again while nothing moves.
    expect(await expiringForReview(app, { userId: "owner" })).toEqual([]);
    // The one let go expires on schedule, quietly.
    expect(await expireDue(app, new Date(Date.now() + DAY))).toEqual([drop.id]);
    expect((await getItem(app, drop.id)).status).toBe("expired");
    expect((await getItem(app, fresh.id)).status).toBe("open");
    expect(await all(app.db, "select 1 from asks")).toHaveLength(0);
  });

  it("a member's items are wrapped up in a run of their own, from their own copy of the chat; reactions stay the owner's", async () => {
    const app = await testApp();
    await createUser(app, { id: "ann", name: "小安" });
    let cliCalls = 0;
    setLarkCliForTests(async () => { cliCalls++; return { data: { messages: [] } }; });
    const t = Date.now() - 3 * 3600_000;
    // The same group captured by the owner and by ann: each copy marks its own capturer “（本人）”.
    const mine = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_z", title: "项目 A 群", text: [line(t, "小王", "@小安 帮忙看下退款单", "om_1"), line(t + 60_000, "小安", "已经处理好了", "om_2")].join("\n") });
    const hers = await upsertSource(app, { spaceId: personalSpaceId("ann"), kind: "chat", uri: "lark:oc_z", title: "项目 A 群", text: [line(t, "小王", "@小安（本人） 帮忙看下退款单", "om_1"), line(t + 60_000, "小安（本人）", "已经处理好了", "om_2")].join("\n") });
    expect(mine.id).not.toBe(hers.id);
    const item = await upsertItem(app, undefined, { title: "看退款单", userId: "ann", spaceId: personalSpaceId("ann"), sourceRefs: [`src:${hers.id}#L1`] });
    await run(app.db, "update items set created_at = ? where id = ?", ago(0.1), item.id);
    await applyBacklog(app, "owner");
    // Someone else's ingest neither marks these lines read nor makes this member wait.
    await markIngestRead(app, hers.id, 1, 2, "owner");
    const cs = await handledCandidates(app, { userId: "ann" });
    expect(cs.map((c) => c.item.id)).toEqual([item.id]);
    expect(cs[0].lines[0].ref).toContain(hers.id);
    await createRun(app, { userId: "owner", kind: "ingest", spaceId: personalSpaceId("ann"), title: "整理聊天", input: { sourceIds: [hers.id] } });
    expect(await handledCandidates(app, { userId: "ann" })).toHaveLength(1);
    expect(cliCalls).toBe(0);
    // The owner's own sweep has nothing of hers; hers runs for her, in her space.
    expect(await handledCandidates(app, { userId: "owner" })).toEqual([]);
    const r = await sweepItems(app);
    expect(r.settle).toBeNull();
    const settle = await getRun(app, r.members!.ann);
    expect(settle).toMatchObject({ kind: "item-settle", spaceId: personalSpaceId("ann") });
    expect(await runUser(app, settle.id)).toBe("ann");
    // One at a time per person.
    expect((await sweepItems(app)).members).toBeUndefined();
    await markIngestRead(app, hers.id, 1, 2, "ann");
    expect(await handledCandidates(app, { userId: "ann" })).toEqual([]);
  });
});

describe("事项收尾 goes by what 整理 found", () => {
  const t = Date.now() - 3 * 3600_000;
  const ingest = { userId: "owner", runId: null, by: "ingest" };
  /** A chat where 小王 asks and the owner answers, an item from the ask, and 整理 having read both lines. */
  async function setup() {
    const app = await testApp();
    setLarkCliForTests(async (args) => (args.includes("auth") ? { data: { identities: { user: { openId: "ou_me" } } } } : { data: { messages: [] } }));
    const text = [line(t, "小王", "@本人 员工号要加白", "om_1"), line(t + 60_000, "本人（本人）", "已经加白了，你再试试", "om_2")];
    const chat = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_refund", title: "退款改造群", text: text.join("\n") });
    const item = await upsertItem(app, undefined, { title: "给员工号加白", sourceRefs: [`src:${chat.id}#L1`] });
    await run(app.db, "update items set created_at = ? where id = ?", ago(0.1), item.id);
    await applyBacklog(app, "owner");
    return { app, chat, item, text };
  }

  it("hands the item-keeper the owner_reply finding and its lines, not the owner's words, and judges it once", async () => {
    const { app, chat, item } = await setup();
    await markIngestRead(app, chat.id, 1, 2, "owner");
    const ask = await recordFinding(app, { kind: "ask", summary: "小王请本人给员工号加白", refs: [`src:${chat.id}#L1`], itemId: item.id }, ingest);
    const reply = await recordFinding(app, { kind: "owner_reply", summary: "本人回复员工号的加白办好了", refs: [`src:${chat.id}#L2`], itemId: item.id }, ingest);
    const cs = await handledCandidates(app);
    expect(cs.map((c) => c.item.id)).toEqual([item.id]);
    // The ask that started the item is not evidence of it being done; the owner's lines 整理 read are not repeated.
    expect(cs[0].findings.map((f) => f.id)).toEqual([reply]);
    expect(cs[0].lines).toEqual([]);
    const task = await candidatesTask(app, cs);
    expect(task).toContain(`${reply} [owner_reply 本人回复 / 办了] 本人回复员工号的加白办好了 src:${chat.id}#L2-L2`);
    expect(task).not.toContain("已经加白了，你再试试");
    expect(task).not.toContain("本人之后在同一会话里说的话");
    expect(task).not.toContain(ask);

    const r = await sweepItems(app);
    const settle = (await listRuns(app, { kind: "item-settle" })).find((x) => x.id === r.settle)!;
    expect(settle.input.checks).toEqual([{ id: item.id, latestMs: 0, findings: [reply] }]);
    expect(settle.input.task).toContain(`src:${chat.id}#L2-L2`);
    await markChecked(app, cs[0]);
    expect(await handledCandidates(app)).toEqual([]);
  });

  it("drops a finding marked wrong, and gives the corrected one in place of the old", async () => {
    const { app, chat, item } = await setup();
    await markIngestRead(app, chat.id, 1, 2, "owner");
    const wrong = await recordFinding(app, { kind: "result", summary: "加白已上线", refs: [`src:${chat.id}#L2`], itemId: item.id }, ingest);
    expect((await handledCandidates(app))[0].findings.map((f) => f.id)).toEqual([wrong]);
    await retractFindingAs(app, wrong, "owner", "本人只是让他再试，还没确认");
    expect(await handledCandidates(app)).toEqual([]);

    const said = await recordFinding(app, { kind: "owner_reply", summary: "本人说加白好了", refs: [`src:${chat.id}#L2`], itemId: item.id }, ingest);
    const cs = await handledCandidates(app);
    await markChecked(app, cs[0]);
    const fixed = await reviseFinding(app, said, { patch: { summary: "本人说加白好了，让小王再试" }, reason: "原话还让对方再试" }, ingest);
    const again = await handledCandidates(app);
    expect(again[0].findings.map((f) => f.id)).toEqual([fixed]);
    expect(await candidatesTask(app, again)).not.toContain(said);
  });

  it("takes an owner_reply 整理 tied to no item when it cites the owner's later lines in the item's chat", async () => {
    const { app, chat, item } = await setup();
    // 整理 is told about the item the chat's lines started, so it can tie the owner's reply to it.
    expect((await chatOpenItems(app, "oc_refund", "owner")).map((i) => i.id)).toEqual([item.id]);
    await markIngestRead(app, chat.id, 1, 2, "owner");
    const loose = await recordFinding(app, { kind: "owner_reply", summary: "本人回复已加白", refs: [`src:${chat.id}#L2`] }, ingest);
    const elsewhere = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_other", title: "茶水间", text: line(t, "本人（本人）", "好了", "om_9") });
    await recordFinding(app, { kind: "owner_reply", summary: "本人说好了", refs: [`src:${elsewhere.id}#L1`] }, ingest);
    const cs = await handledCandidates(app);
    expect(cs[0].findings.map((f) => f.id)).toEqual([loose]);
    expect(await candidatesTask(app, cs)).toContain("整理没关联事项");
  });

  it("reads the owner's lines as they are where 整理 did not: skipped, failed, still waiting", async () => {
    const { app, chat, item, text } = await setup();
    // Never sent to 整理 (a chat only kept searchable): the lines, as before.
    let cs = await handledCandidates(app);
    expect(cs[0].findings).toEqual([]);
    expect(cs[0].lines.map((l) => l.text)).toEqual([expect.stringContaining("已经加白了")]);
    await markChecked(app, cs[0]);
    expect(await handledCandidates(app)).toEqual([]);

    // A new reply waits while a 整理 batch that reads it is queued…
    await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_refund", title: "退款改造群", text: [...text, line(t + 120_000, "本人（本人）", "回归也过了", "om_3")].join("\n") });
    const batch = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "整理新材料（1）", input: { sourceIds: [chat.id], sourceStarts: { [chat.id]: 3 } } });
    expect(await handledCandidates(app)).toEqual([]);
    // …and is read as it is when that batch failed.
    await run(app.db, "update runs set status = 'failed' where id = ?", batch.id);
    cs = await handledCandidates(app);
    expect(cs[0].lines.map((l) => l.text)).toEqual([expect.stringContaining("回归也过了")]);
    expect(await candidatesTask(app, cs)).toContain("这几行没有经过整理");

    // Read by a batch that finished and found nothing about the item: nothing to judge.
    await markIngestRead(app, chat.id, 3, 3, "owner");
    expect(await handledCandidates(app)).toEqual([]);
    expect(item.id).toBeTruthy();
  });

  it("shows what 整理 found lately on an item about to expire", async () => {
    const { app, chat, item } = await setup();
    const progress = await recordFinding(app, { kind: "progress", summary: "小王说周四再测一次", refs: [`src:${chat.id}#L2`] }, ingest);
    await age(app, item.id, 13.5);
    const due = await expiringForReview(app, { userId: "owner" });
    expect(due.map((d) => d.item.id)).toEqual([item.id]);
    const task = await expiringTask(app, due);
    expect(task).toContain("来源会话在最后一次进展之后的整理结果");
    expect(task).toContain(`${progress} [progress 进展] 小王说周四再测一次 src:${chat.id}#L2-L2`);
  });
});
