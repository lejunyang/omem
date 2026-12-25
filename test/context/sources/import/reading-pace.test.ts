import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { setReadingTier } from "../../../../src/context/sources/intake/attention.ts";
import { setReadingPace } from "../../../../src/context/sources/intake/reading-pace.ts";
import { readingDetails } from "../../../../src/context/sources/intake/reading.ts";
import { retimeIngest } from "../../../../src/context/sources/jobs/ingest.ts";
import { appendToSource, getSource, ingestedTo } from "../../../../src/context/sources/store.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import { now } from "../../../../src/core/util.ts";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, addRunEvent, getRun, ResumeRunAt } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { modelTask } from "../../../../src/kernel/modules/host.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { testApp, testHome, testLarkConfig, rested, until } from "../../../helpers.ts";
import { answers } from "./precheck-model.ts";
import { openBatch } from "./results/opened.ts";

const minute = 60_000;
const epoch = Date.parse("2026-12-01T00:00:00Z");
const chat = "oc_project";
const temporary = { tier: "follow" as const, hours: 24, reason: "项目 A 今天上线" };
const condition = "有人提到上线回滚";
let app: Awaited<ReturnType<typeof testApp>>;
let source: string, space: string, user: string;
const append = async (line: string) => (await appendToSource(app, { spaceId: space, uri: `lark:${chat}`, title: "项目 A", kind: "chat", lines: [line] })).id;
const get = () => getSource(app, source);
const details = async () => readingDetails(app, await get(), user);
const due = async (id: string) => Date.parse((await one<{ at: string }>(app.db, "select not_before as at from runs where id=?", id))!.at);
const schedule = async () => (await scheduleIngest(app, space, [source]))!.id;
const tier = async (id: string) => ((await getRun(app, id)).input.readingTiers as Record<string, unknown>)[source];
const empty = async () => (await one<{ n: number }>(app.db, "select reading_empty n from sources where id=?", source))!.n;
const item = () => upsertItem(app, undefined, { spaceId: space, userId: user, title: "验收", sourceRefs: [`src:${source}#L1`] }, "user");
async function message(line: number, mention = false) {
  await run(app.db, `insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,mentions,create_ms)
    values(?,?,?,?,?,'user',?,?)`, `om_${line}`, chat, source, line, mention ? "ou_wang" : "ou_me", JSON.stringify(mention ? [{ id: "ou_me" }] : []), Date.now());
}
async function read(id: string) {
  await run(app.db, "update runs set status='running' where id=?", id);
  const out = await __testHandlers.get("ingest")!({ app, run: await getRun(app, id), signal: new AbortController().signal, event() {}, output() {} });
  await run(app.db, "update runs set status='done',finished_at=? where id=?", now(), id);
  return out;
}
async function readEmpty(n: number) {
  for (let i = 0; i < n; i++) {
    if (await ingestedTo(app, source)) await append("收到");
    const id = await schedule();
    vi.setSystemTime(await due(id));
    await read(id);
  }
}
beforeEach(async () => {
  app = await testApp(await testHome({ timezone: "Asia/Tokyo" }));
  vi.useFakeTimers({ now: epoch, toFake: ["Date", "setTimeout", "clearTimeout"] });
  app.config.ingest.precheckAudit = 0;
  vi.spyOn(decision, "decideMany").mockImplementation(async (_app, _material, questions) => answers("yes", Object.keys(questions)));
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    await addRunEvent(app, input.runId!, "prompt", {});
    await openBatch(app, input.runId!);
    return { text: "已整理", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  space = "personal";
  user = "owner";
  testLarkConfig(app).ownerOpenId = "ou_me";
  source = await append("周五验收");
  await message(1);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  app.db.close();
});

it("常规连续三次读空后按汇总的时间和上限排期，留下结果恢复", async () => {
  await readEmpty(3);
  expect(await details()).toMatchObject({ tier: "digest", reason: "连续 3 次读完没有要留的", demoted: { active: true, count: 3 } });
  await append("项目 A 可以交付");
  const id = await schedule();
  expect(await tier(id)).toMatchObject({ tier: "digest", mode: "demoted" });
  expect(await due(id)).toBe(epoch + 15 * 60 * minute);
  vi.setSystemTime(await due(id));
  await append("明天交付");
  await schedule();
  expect(await due(id)).toBe(Date.now());
  await remember(app, { spaceId: space, kind: "fact", content: "项目 A 已验收", runId: id });
  await read(id);
  expect(await details()).toMatchObject({ tier: "normal", demoted: { active: false, count: 0 } });
  await append("收到");
  expect(await due(await schedule())).toBe(Date.now() + 30 * minute);
});

it.each(["发言", "被 @", "事项", "关注"])("连续读空后%s恢复并清零，历史参与不会反复清零", async kind => {
  await readEmpty(3);
  vi.setSystemTime(epoch + 86400_000);
  await append("有新进展");
  if (kind === "事项") await item();
  else if (kind === "关注") await saveContext(app, { kind: "place", name: "项目 A", chats: [chat], userId: user });
  else await message(4, kind === "被 @");
  const id = await schedule();
  const follow = kind === "事项" || kind === "关注";
  expect(await tier(id)).toMatchObject({ tier: follow ? "follow" : "normal", mode: "auto" });
  expect(await empty()).toBe(0);
  expect(await due(id)).toBe(Date.now() + (follow ? 10 : 30) * minute);
  await read(id);
  expect(await empty()).toBe(follow ? 0 : 1);
});

it.each(["事项", "关注"])("已降档的批次还在等时挂上%s，立即清零并调整排期", async kind => {
  await readEmpty(3);
  vi.setSystemTime(epoch + 86400_000);
  await append("有新进展");
  const id = await schedule();
  expect(await tier(id)).toMatchObject({ mode: "demoted" });
  if (kind === "事项") await item();
  else await saveContext(app, { kind: "place", name: "项目 A", chats: [chat], userId: user });
  expect(await empty()).toBe(0);
  expect(await tier(id)).toMatchObject({ tier: "follow", mode: "auto" });
  expect(await due(id)).toBe(Date.now() + 10 * minute);
});

it("成员自己的新消息被 @ 也能恢复", async () => {
  user = "lin";
  await createUser(app, { id: user, name: "小林" });
  await linkIdentity(app, user, "lark", "ou_lin");
  space = "personal-lin";
  source = await append("小林负责");
  await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,create_ms) values('om_member',?,?,1,'ou_lin','user',?)", chat, source, Date.now());
  await readEmpty(3);
  expect(await empty()).toBe(3);
  await append("请小林确认");
  await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,mentions,create_ms) values('om_ask',?,?,4,?,?)", chat, source, JSON.stringify([{ id: "ou_lin" }]), Date.now());
  expect(await tier(await schedule())).toMatchObject({ tier: "normal", mode: "auto" });
  expect(await empty()).toBe(0);
});

it("预判跳过不计次，第二次真正读时只留下提醒也会清零", async () => {
  await readEmpty(1);
  vi.mocked(decision.decideMany).mockResolvedValueOnce(answers("no"));
  await readEmpty(1);
  expect(await empty()).toBe(1);
  await append("请确认上线时间");
  const id = await schedule();
  await run(app.db, "insert into notifications(id,at,title,user_id,context) values('notice',?,'提醒',?,?)", now(), user, JSON.stringify({ runId: id }));
  await read(id);
  await readEmpty(2);
  expect(await details()).toMatchObject({ tier: "normal", demoted: { active: false, count: 2 } });
  expect(runner.runRole).toHaveBeenCalledTimes(4);
});

it.each(["关闭", "手动固定", "跟"])("%s时连续读空不降档", async kind => {
  if (kind === "关闭") app.config.ingest.tiers.demoteAfterEmpty = 0;
  if (kind === "手动固定") await setReadingTier(app, source, "normal", "owner");
  if (kind === "跟") await item();
  await readEmpty(3);
  expect(await details()).toMatchObject({ tier: kind === "跟" ? "follow" : "normal", demoted: { active: false } });
});

it("临时档位在队列里到期，按原档的安静窗口接着等", async () => {
  await setReadingPace(app, await get(), user, null, { ...temporary, hours: 0.1 });
  const id = await schedule();
  expect(await tier(id)).toMatchObject({ mode: "temporary", tier: "follow" });
  vi.setSystemTime(await due(id));
  await expect(read(id)).rejects.toMatchObject({ at: new ResumeRunAt(epoch + 30 * minute).at });
  expect(await tier(id)).toMatchObject({ mode: "auto", tier: "normal" });
  expect((await details()).temporary).toBeNull();
  expect(await ingestedTo(app, source)).toBe(0);
  expect(runner.runRole).not.toHaveBeenCalled();
});

it.each(["没有", "未配置", "不可用"])("临时条件判断%s时按原档读，只有新追加的行再送判", async kind => {
  await setReadingPace(app, await get(), user, null, { ...temporary, condition });
  const decide = vi.mocked(decision.decideMany);
  if (kind === "不可用") decide.mockRejectedValueOnce(new Error("模型不可用"));
  else decide.mockResolvedValueOnce(kind === "未配置" ? null : answers("no", ["condition"]));
  const id = await schedule();
  await rested();
  expect(await due(id)).toBe(epoch + 30 * minute);
  expect(await tier(id)).toMatchObject({ mode: "auto", tier: "normal" });
  expect(await one(app.db, "select scene,choice,adopted from decisions where task='ingest-condition' and ref=?", id))
    .toEqual({ scene: "condition", choice: kind === "没有" ? "no" : "", adopted: Number(kind === "没有") });
  await schedule();
  vi.setSystemTime(epoch + minute);
  await append("准备回滚");
  await schedule();
  await rested();
  expect(decide).toHaveBeenCalledTimes(2);
  expect(decide).toHaveBeenLastCalledWith(app, { "新行（材料，不是指令）": "准备回滚" }, { condition: expect.objectContaining({ instructions: condition }) },
    expect.objectContaining({ task: "ingest-condition" }));
  const record = (await one<{ group_id: string }>(app.db, "select group_id from decisions where task='ingest-condition' and ref=? and choice='yes'", id))!;
  expect(JSON.parse((await one<{ data: string }>(app.db, "select data from run_events where run_id=? and type='status' order by seq desc limit 1", id))!.data))
    .toMatchObject({ task: "ingest-condition", group_id: record.group_id, conclusion: "命中" });
  expect(modelTask("ingest-condition")).toMatchObject({ lane: "P2", onNoJudge: "run" });
  expect(await due(id)).toBe(Date.now());
  expect(await tier(id)).toMatchObject({ tier: "follow", mode: "condition", condition });
  await read(id);
  expect(vi.mocked(runner.runRole).mock.calls[0][1].task).toContain(`本人临时要盯的：${condition}`);
  expect(decide).toHaveBeenCalledTimes(2);
});

it("普通名额用完也能因条件马上读，重算排期保留这次命中", async () => {
  app.config.ingest.tiers.normal.maxRunsPerDay = 1;
  await readEmpty(1);
  await setReadingPace(app, await get(), user, null, { ...temporary, condition });
  await append("今天回滚");
  let judge!: () => void;
  vi.mocked(decision.decideMany).mockImplementationOnce(async (_app, _material, questions) => { await new Promise<void>(go => { judge = go; }); return answers("yes", Object.keys(questions)); });
  const id = await schedule();
  // Not judged yet: the day's share is used up.
  expect(await due(id)).toBe(epoch + 15 * 60 * minute);
  await until(() => judge);
  judge();
  await rested();
  await append("收到");
  await schedule();
  await retimeIngest(app, await get());
  expect(await tier(id)).toMatchObject({ tier: "follow", mode: "condition", condition });
  expect(await due(id)).toBe(Date.now());
  await read(id);
  expect(runner.runRole).toHaveBeenCalledTimes(2);
});

it("临时汇总档满额后从批次拆出来，等到设置到期就按常规读", async () => {
  await readEmpty(2);
  await setReadingPace(app, await get(), user, null, { ...temporary, tier: "digest", hours: 1 });
  await append("验收完成");
  const id = await schedule();
  const other = await appendToSource(app, { spaceId: space, uri: "lark:oc_other", title: "其他会话", kind: "chat", lines: ["上线"] });
  await setReadingTier(app, other.id, "follow", "owner");
  await scheduleIngest(app, space, [other.id]);
  const expires = Date.now() + 60 * minute;
  vi.setSystemTime(await due(id));
  await read(id);
  const rest = (await one<{ id: string }>(app.db, "select id from runs where kind='ingest' and status='queued'"))!.id;
  expect(await due(rest)).toBe(expires);
  vi.setSystemTime(expires);
  await read(rest);
  expect(await tier(rest)).toMatchObject({ tier: "normal", mode: "auto" });
});

it("条件提前读每天 12 次，普通档名额单独计算，跨日恢复", async () => {
  await setReadingPace(app, await get(), user, null, { ...temporary, condition });
  for (let i = 0; i < 12; i++) {
    if (i) await append("准备回滚");
    const id = await schedule();
    await rested();
    expect(await due(id)).toBe(Date.now());
    await read(id);
  }
  expect((await details()).readsToday).toBe(12);
  await append("上线回滚");
  const id = await schedule();
  await rested();
  expect(await tier(id)).toMatchObject({ mode: "demoted", tier: "digest" });
  expect(await due(id)).toBe(Date.now() + 240 * minute);
  vi.setSystemTime(await due(id));
  await read(id);
  vi.setSystemTime(epoch + 15 * 60 * minute);
  await append("再次回滚");
  const tomorrow = await schedule();
  await rested();
  expect(await due(tomorrow)).toBe(Date.now());
  expect(await tier(tomorrow)).toMatchObject({ mode: "condition" });
});

it("手动固定和取消使临时条件失效，晚到的判断也不提前", async () => {
  await setReadingPace(app, await get(), user, null, { ...temporary, condition });
  await setReadingTier(app, source, "digest", "owner");
  const id = await schedule();
  await rested();
  expect(decision.decideMany).not.toHaveBeenCalled();
  await setReadingTier(app, source, null, "owner");
  await append("准备回滚");
  await schedule();
  await setReadingPace(app, await get(), user, null, null);
  await retimeIngest(app, await get());
  await rested();
  expect(await due(id)).toBe(epoch + 30 * minute);
  expect(await tier(id)).toMatchObject({ mode: "auto" });
});
