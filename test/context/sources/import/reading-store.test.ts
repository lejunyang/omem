import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { fixedReadingTier, setAttention, setReadingTier } from "../../../../src/context/sources/intake/attention.ts";
import { setReadingPace } from "../../../../src/context/sources/intake/reading-pace.ts";
import { proposeReadingStore, type ReadingStoreChange } from "../../../../src/context/sources/intake/reading-store.ts";
import { readingDetails, recordReading } from "../../../../src/context/sources/intake/reading.ts";
import { scheduleIngest } from "../../../../src/context/sources/jobs/ingest.ts";
import { appendToSource, getSource, ingestedTo, markIngestedTo } from "../../../../src/context/sources/store.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createApiToken, createUser, linkIdentity, personalSpaceId } from "../../../../src/core/users.ts";
import { now } from "../../../../src/core/util.ts";
import { createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { listNotifications } from "../../../../src/kernel/asks/notify.ts";
import { decideProposal, listVisibleProposals, readProposalDetail, sweepProposals } from "../../../../src/kernel/proposals/service.ts";
import type { Proposal } from "../../../../src/kernel/proposals/types.ts";
import { defaultSchedule } from "../../../../src/kernel/runs/scheduler.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { openBatch } from "./results/opened.ts";

const day = 86400_000;
const owner = { userId: "owner", runId: null };
const member = { userId: "lin", runId: null };
const kind = "reading-store";
let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp();
  testLarkConfig(app).ownerOpenId = "ou_me";
  vi.useFakeTimers({ now: Date.parse("2026-12-20T03:00:00Z"), toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  app.db.close();
});

async function chat(name: string, empty: number, spaceId: string, chatKind = "group") {
  const { id } = await appendToSource(app, { kind: "chat", uri: `lark:oc_${name}`, spaceId, title: `项目 A ${name}`, meta: { chatKind }, lines: ["已收到"] });
  await run(app.db, "update sources set reading_empty=? where id=?", empty, id);
  return id;
}
async function append(id: string) {
  const { uri, spaceId, title } = await getSource(app, id);
  return (await appendToSource(app, { kind: "chat", uri, spaceId, title, lines: ["又来一条消息"] })).appendedFrom;
}
async function message(id: string, line: number, days: number, sender: string, mention?: string) {
  const chatId = (await getSource(app, id)).uri.slice(5);
  await run(app.db, `insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,mentions,create_ms)
    values(?,?,?,?,?,'user',?,?)`, `om_${chatId}_${line}`, chatId, id, line, sender,
    JSON.stringify(mention ? [{ id: mention }] : []), Date.now() - days * day);
}
async function item(id: string) {
  await upsertItem(app, undefined, { spaceId: "personal", userId: owner.userId, title: "验收", sourceRefs: [`src:${id}#L1`] }, "user");
}
const pending = async (caller: typeof owner) => (await listVisibleProposals(app, caller, { kind, state: "pending", limit: 50 })).entries;
const chats = (p: Proposal) => (p.change as ReadingStoreChange).chats;
const details = async (id: string) => readingDetails(app, await getSource(app, id), owner.userId);
const decide = (p: Proposal, action: "adopt" | "undo", caller: typeof owner) =>
  decideProposal(app, caller, p.ref, { action, version: p.version });

it.each(["发过言", "被 @", "未结事项", "关注", "规则", "人固定汇总", "单聊", "读空次数不够", "关闭提议", "临时常规", "仅检索"])(
  "%s的会话不提议", async example => {
    const id = await chat("check", example === "读空次数不够" ? 9 : 10, "personal", example === "单聊" ? "p2p" : "group");
    if (example === "发过言") await message(id, 1, 20, "ou_me");
    if (example === "被 @") await message(id, 1, 20, "ou_other", "ou_me");
    if (example === "未结事项") await item(id);
    if (example === "关注") await saveContext(app, { kind: "place", name: "项目 A", chats: ["oc_check"], userId: owner.userId });
    // 关联本身会清零。让次数仍达标，单独验证周任务也会看关联。
    if (example === "未结事项" || example === "关注") await run(app.db, "update sources set reading_empty=10 where id=?", id);
    if (example === "规则") await saveRule(app, { name: "验收提醒", description: "项目 A 验收", enabled: true,
      conditions: { field: "chat.name", op: "contains", value: "项目 A check" }, judge: "code", actions: [{ type: "notify", urgent: false }] });
    if (example === "人固定汇总") await setReadingTier(app, id, "digest", "owner");
    if (example === "关闭提议") app.config.ingest.tiers.storeAfterEmpty = 0;
    if (example === "临时常规") await setReadingPace(app, await getSource(app, id), owner.userId, null, { tier: "normal", reason: "跟进", hours: 1 });
    if (example === "仅检索") await setAttention(app, [id], "reference", "owner");
    await proposeReadingStore(app);
    expect(await pending(owner)).toHaveLength(0);
  });

it("采集游标标为单聊时跳过，只有群聊游标时也能识别群聊", async () => {
  const group = await chat("project", 10, "personal", "");
  await chat("direct", 11, "personal", "");
  for (const [name, mode] of [["project", "group"], ["direct", "p2p"]])
    await run(app.db, "insert into lark_cursors(chat_id,name,chat_mode,last_time,last_ids,updated_at) values(?,?,?,?,'[]',?)",
      `oc_${name}`, name, mode, Date.now(), now());
  await proposeReadingStore(app);
  expect(chats((await pending(owner))[0]).map(c => c.sourceId)).toEqual([group]);
});

it("原本就在汇总档也计读空。发言后恢复常规，之前的汇总次数不用于降档", async () => {
  const id = await chat("empty", 0, "personal");
  const source = await getSource(app, id);
  for (let i = 0; i < 10; i++) await recordReading(app, source, owner.userId, 1, { tier: "digest", mode: "auto", reason: "通知群" }, false);
  expect((await fixedReadingTier(app, id)).empty).toBe(10);
  await proposeReadingStore(app);
  expect(chats((await pending(owner))[0])[0].sourceId).toBe(id);
  await message(id, 1, 1, "ou_me");
  await markIngestedTo(app, id);
  expect(await details(id)).toMatchObject({ tier: "normal", demoted: { active: false } });
  await message(id, await append(id), 0, "ou_me");
  await scheduleIngest(app, "personal", [id]);
  expect(await fixedReadingTier(app, id)).toMatchObject({ empty: 0, digestEmpty: 0 });
});

it("每周按人和空间各取读空最多的 20 个，已有待决定提议就跳过这一批", async () => {
  await createSpace(app, { id: "project", name: "项目 A" });
  const ids = await seqMap(Array.from({ length: 22 }), (_, i) => chat(`a${i}`, i + 10, "personal"));
  const other = await chat("b", 10, "project");
  const schedule = defaultSchedule(kind)!;
  expect(schedule).toMatchObject({ enabled: true, cron: "15 9 * * 1" });
  await proposeReadingStore(app);
  const entries = await pending(owner);
  expect(entries).toHaveLength(2);
  const batch = entries.find(p => p.from.level === "personal")!;
  expect(chats(batch).map(c => c.sourceId)).toEqual(ids.reverse().slice(0, 20));
  expect(chats(entries.find(p => p.from.level === "space")!).map(c => c.sourceId)).toEqual([other]);
  await chat("later", 50, "personal");
  await proposeReadingStore(app);
  expect(await pending(owner)).toEqual(entries);
  expect(await one(app.db, "select id from runs where kind='ingest'")).toBeUndefined();
});

it("提议带上最近一次有结果的批次时间、近 30 天新增行数和没有结果的会话", async () => {
  const id = await chat("a", 11, "personal");
  const b = await chat("b", 10, "personal");
  await message(id, 1, 31, "ou_me");
  await message(id, await append(id), 20, "ou_other");
  await message(id, await append(id), 1, "ou_other");
  await markIngestedTo(app, id);
  const at = now();
  const job = await createRun(app, { kind: "ingest", userId: owner.userId, spaceId: "personal", title: "整理", input: { sourceIds: [id, b], readingTiers: { [id]: { tier: "digest" } } } });
  await openBatch(app, job.id);
  await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 验收通过", sourceRefs: [`src:${id}#L1`], runId: job.id });
  await run(app.db, "update runs set status='done',finished_at=? where id=?", at, job.id);
  await proposeReadingStore(app);
  const [p] = await pending(owner);
  expect(chats(p)).toEqual([
    { sourceId: id, title: "项目 A a", empty: 11, lastKeptAt: at, newLines: 2 },
    { sourceId: b, title: "项目 A b", empty: 10, lastKeptAt: null, newLines: 0 },
  ]);
  const detail = await readProposalDetail(app, owner, p.ref);
  expect(detail.diff[0].after).toContain("最近一次读出结果：没有");
  expect(detail.diff[0].after).toContain(at);
  expect(detail.actions).toContain("adopt");
});

it("采纳才固定并移出等待批次，撤销恢复自动和清零，30 天内不再提", async () => {
  const ids = [await chat("a", 12, "personal"), await chat("b", 10, "personal")];
  const queued = (await scheduleIngest(app, "personal", ids))!;
  await proposeReadingStore(app);
  const [p] = await pending(owner);
  expect(await details(ids[0])).toMatchObject({ tier: "digest", fixed: false });
  const applied = await decide(p, "adopt", owner);
  expect((await getRun(app, queued.id)).status).toBe("cancelled");
  for (const id of ids) {
    expect(await details(id)).toMatchObject({ tier: "store", by: "proposal", fixed: true });
    await append(id);
  }
  expect(await scheduleIngest(app, "personal", ids)).toBeNull();
  expect(await ingestedTo(app, ids[0])).toBe(2);
  vi.setSystemTime(Date.now() + 2 * day);
  await decide(applied, "undo", owner);
  for (const id of ids) {
    expect(await details(id)).toMatchObject({ tier: "digest", fixed: false, demoted: { count: 0 } });
    await run(app.db, "update sources set reading_empty=10 where id=?", id);
  }
  vi.setSystemTime(Date.now() + 29 * day);
  await proposeReadingStore(app);
  expect(await pending(owner)).toHaveLength(0);
  vi.setSystemTime(Date.now() + 2 * day);
  await proposeReadingStore(app);
  expect(chats((await pending(owner))[0])).toHaveLength(2);
});

it("放到过期没人决定的会话，30 天内不再提；别的会话照提", async () => {
  await chat("a", 12, "personal");
  await proposeReadingStore(app);
  const start = Date.now();
  await sweepProposals(app, start + 13 * day);
  vi.setSystemTime(start + 16 * day);
  expect(await sweepProposals(app)).toMatchObject({ expired: 1 });
  const other = await chat("b", 10, "personal");
  await proposeReadingStore(app);
  expect(chats((await pending(owner))[0]).map(c => c.sourceId)).toEqual([other]);
  await run(app.db, "update proposals set state='withdrawn' where state='pending'");
  vi.setSystemTime(start + 47 * day);
  await proposeReadingStore(app);
  expect(chats((await pending(owner))[0])).toHaveLength(2);
});

it("采纳时随手写的一句备注不当成排除清单，整批采纳", async () => {
  const ids = [await chat("a", 12, "personal"), await chat("b", 10, "personal")];
  await proposeReadingStore(app);
  const [p] = await pending(owner);
  const applied = await decideProposal(app, owner, p.ref, { action: "adopt", version: p.version, note: "好的，这几个群都不用读了" });
  expect(applied.resultRefs).toEqual(ids.map(id => `src:${id}`));
  for (const id of ids) expect(await details(id)).toMatchObject({ tier: "store", by: "proposal" });
});

it("成员用决定接口排除一个会话，撤销只影响采纳的会话，个人提议和结果只有成员能读", async () => {
  await createUser(app, { id: member.userId, name: "小林" });
  await linkIdentity(app, member.userId, "lark", "ou_lin");
  const space = personalSpaceId(member.userId);
  const a = await chat("a", 12, space), b = await chat("b", 11, space), c = await chat("c", 10, space);
  await message(c, 1, 18, "ou_other", "ou_lin");
  await message(a, 1, 1, "ou_me");
  await proposeReadingStore(app);
  const [p] = await pending(member);
  expect(chats(p).map(chat => chat.sourceId)).toEqual([a, b]);
  expect(p.decision).toEqual({ action: "resource.decide", ownerId: member.userId });
  const { review } = await readProposalDetail(app, member, p.ref);
  expect(await listNotifications(app, member.userId)).toContainEqual(expect.objectContaining({ askId: review!.askId }));
  expect(await listNotifications(app, owner.userId)).toEqual([]);
  expect(await pending(owner)).toEqual([]);
  await expect(readProposalDetail(app, owner, p.ref)).rejects.toMatchObject({ status: 404 });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: `Bearer ${await createApiToken(app, member.userId, "test")}` };
    const response = await server.inject({ method: "POST", url: `/api/proposals/${kind}/${p.ref.id}/decide`, headers,
      payload: { action: "adopt", version: p.version, note: JSON.stringify({ exclude: [b] }) } });
    expect(response.statusCode, response.body).toBe(200);
    const applied = response.json();
    expect(applied.resultRefs).toEqual([`src:${a}`]);
    expect(await fixedReadingTier(app, b)).toMatchObject({ tier: null, empty: 11 });
    await expect(readProposalDetail(app, owner, p.ref)).rejects.toMatchObject({ status: 404 });
    expect((await listVisibleProposals(app, owner, { kind, limit: 10 })).entries).toEqual([]);
    await message(a, await append(a), 0, "ou_lin");
    await message(a, await append(a), 0, "ou_other", "ou_lin");
    expect(await scheduleIngest(app, space, [a])).toBeNull();
    const result = await server.inject({ url: `/api/sources/${a}`, headers });
    expect(result.json().readingTier).toMatchObject({ tier: "store", fixed: true, by: "proposal", reason: "这个会话已改为只入库，最近有人 @ 你" });
    expect(await listNotifications(app, member.userId)).toHaveLength(1);
    expect((await details(a)).reason).not.toContain("@ 你");
    await decide(applied, "undo", member);
    expect(await fixedReadingTier(app, a)).toMatchObject({ tier: null, empty: 0, hint: null });
    await proposeReadingStore(app);
    expect(chats((await pending(member))[0]).map(chat => chat.sourceId)).toEqual([b]);
  } finally {
    await server.close();
  }
});

it.each(["发言", "未结事项"])("固定后%s，在下一次追加时记提示，保持只入库", async example => {
  const id = await chat("keep", 10, "personal");
  await proposeReadingStore(app);
  await decide((await pending(owner))[0], "adopt", owner);
  if (example === "未结事项") await item(id);
  expect((await details(id)).reason).toBe("采纳提议后固定");
  await message(id, await append(id), 0, example === "发言" ? "ou_me" : "ou_other");
  expect(await scheduleIngest(app, "personal", [id])).toBeNull();
  expect(await details(id)).toMatchObject({ tier: "store", fixed: true, reason: expect.stringContaining(example === "发言" ? "发过言" : "未结事项") });
});
