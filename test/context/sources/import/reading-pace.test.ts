import { setImmediate } from "node:timers/promises";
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
import { testApp, testHome, testLarkConfig } from "../../../helpers.ts";
import { answers } from "./precheck-model.ts";
import { openBatch } from "./results/opened.ts";

const minute = 60_000;
const epoch = Date.parse("2026-12-01T00:00:00Z");
const chat = "oc_project";
const temporary = { tier: "follow" as const, hours: 24, reason: "项目 A 今天上线" };
const condition = "有人提到上线回滚";
let app: ReturnType<typeof testApp>;
let source: string, space: string, user: string;
const append = (line: string) => appendToSource(app, { spaceId: space, uri: `lark:${chat}`, title: "项目 A", kind: "chat", lines: [line] }).id;
const get = () => getSource(app, source);
const details = () => readingDetails(app, get(), user);
const due = (id: string) => Date.parse(one<{ at: string }>(app.db, "select not_before as at from runs where id=?", id)!.at);
const schedule = () => scheduleIngest(app, space, [source])!.id;
const tier = (id: string) => (getRun(app, id).input.readingTiers as Record<string, unknown>)[source];
const empty = () => one<{ n: number }>(app.db, "select reading_empty n from sources where id=?", source)!.n;
const item = () => upsertItem(app, undefined, { spaceId: space, userId: user, title: "验收", sourceRefs: [`src:${source}#L1`] }, "user");
function message(line: number, mention = false) {
  run(app.db, `insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,mentions,create_ms)
    values(?,?,?,?,?,'user',?,?)`, `om_${line}`, chat, source, line, mention ? "ou_wang" : "ou_me", JSON.stringify(mention ? [{ id: "ou_me" }] : []), Date.now());
}
async function read(id: string) {
  run(app.db, "update runs set status='running' where id=?", id);
  const out = await __testHandlers.get("ingest")!({ app, run: getRun(app, id), signal: new AbortController().signal, event() {}, output() {} });
  run(app.db, "update runs set status='done',finished_at=? where id=?", now(), id);
  return out;
}
async function readEmpty(n: number) {
  for (let i = 0; i < n; i++) {
    if (ingestedTo(app, source)) append("收到");
    const id = schedule();
    vi.setSystemTime(due(id));
    await read(id);
  }
}
beforeEach(() => {
  app = testApp(testHome({ timezone: "Asia/Tokyo" }));
  vi.useFakeTimers({ now: epoch, toFake: ["Date", "setTimeout", "clearTimeout"] });
  app.config.ingest.precheckAudit = 0;
  vi.spyOn(decision, "decideMany").mockImplementation(async (_app, _material, questions) => answers("yes", Object.keys(questions)));
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    addRunEvent(app, input.runId!, "prompt", {});
    openBatch(app, input.runId!);
    return { text: "已整理", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  space = "personal";
  user = "owner";
  testLarkConfig(app).ownerOpenId = "ou_me";
  source = append("周五验收");
  message(1);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  app.db.close();
});

it("常规连续三次读空后按汇总的时间和上限排期，留下结果恢复", async () => {
  await readEmpty(3);
  expect(details()).toMatchObject({ tier: "digest", reason: "连续 3 次读完没有要留的", demoted: { active: true, count: 3 } });
  append("项目 A 可以交付");
  const id = schedule();
  expect(tier(id)).toMatchObject({ tier: "digest", mode: "demoted" });
  expect(due(id)).toBe(epoch + 15 * 60 * minute);
  vi.setSystemTime(due(id));
  append("明天交付");
  schedule();
  expect(due(id)).toBe(Date.now());
  remember(app, { spaceId: space, kind: "fact", content: "项目 A 已验收", runId: id });
  await read(id);
  expect(details()).toMatchObject({ tier: "normal", demoted: { active: false, count: 0 } });
  append("收到");
  expect(due(schedule())).toBe(Date.now() + 30 * minute);
});

it.each(["发言", "被 @", "事项", "关注"])("连续读空后%s恢复并清零，历史参与不会反复清零", async kind => {
  await readEmpty(3);
  vi.setSystemTime(epoch + 86400_000);
  append("有新进展");
  if (kind === "事项") item();
  else if (kind === "关注") saveContext(app, { kind: "place", name: "项目 A", chats: [chat], userId: user });
  else message(4, kind === "被 @");
  const id = schedule();
  const follow = kind === "事项" || kind === "关注";
  expect(tier(id)).toMatchObject({ tier: follow ? "follow" : "normal", mode: "auto" });
  expect(empty()).toBe(0);
  expect(due(id)).toBe(Date.now() + (follow ? 10 : 30) * minute);
  await read(id);
  expect(empty()).toBe(follow ? 0 : 1);
});

it.each(["事项", "关注"])("已降档的批次还在等时挂上%s，立即清零并调整排期", async kind => {
  await readEmpty(3);
  vi.setSystemTime(epoch + 86400_000);
  append("有新进展");
  const id = schedule();
  expect(tier(id)).toMatchObject({ mode: "demoted" });
  if (kind === "事项") item();
  else saveContext(app, { kind: "place", name: "项目 A", chats: [chat], userId: user });
  expect(empty()).toBe(0);
  expect(tier(id)).toMatchObject({ tier: "follow", mode: "auto" });
  expect(due(id)).toBe(Date.now() + 10 * minute);
});

it("成员自己的新消息被 @ 也能恢复", async () => {
  user = "lin";
  createUser(app, { id: user, name: "小林" });
  linkIdentity(app, user, "lark", "ou_lin");
  space = "personal-lin";
  source = append("小林负责");
  run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,create_ms) values('om_member',?,?,1,'ou_lin','user',?)", chat, source, Date.now());
  await readEmpty(3);
  expect(empty()).toBe(3);
  append("请小林确认");
  run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,mentions,create_ms) values('om_ask',?,?,4,?,?)", chat, source, JSON.stringify([{ id: "ou_lin" }]), Date.now());
  expect(tier(schedule())).toMatchObject({ tier: "normal", mode: "auto" });
  expect(empty()).toBe(0);
});

it("预判跳过不计次，第二次真正读时只留下提醒也会清零", async () => {
  await readEmpty(1);
  vi.mocked(decision.decideMany).mockResolvedValueOnce(answers("no"));
  await readEmpty(1);
  expect(empty()).toBe(1);
  append("请确认上线时间");
  const id = schedule();
  run(app.db, "insert into notifications(id,at,title,user_id,context) values('notice',?,'提醒',?,?)", now(), user, JSON.stringify({ runId: id }));
  await read(id);
  await readEmpty(2);
  expect(details()).toMatchObject({ tier: "normal", demoted: { active: false, count: 2 } });
  expect(runner.runRole).toHaveBeenCalledTimes(4);
});

it.each(["关闭", "手动固定", "跟"])("%s时连续读空不降档", async kind => {
  if (kind === "关闭") app.config.ingest.tiers.demoteAfterEmpty = 0;
  if (kind === "手动固定") setReadingTier(app, source, "normal", "owner");
  if (kind === "跟") item();
  await readEmpty(3);
  expect(details()).toMatchObject({ tier: kind === "跟" ? "follow" : "normal", demoted: { active: false } });
});

it("临时档位在队列里到期，按原档的安静窗口接着等", async () => {
  setReadingPace(app, get(), user, null, { ...temporary, hours: 0.1 });
  const id = schedule();
  expect(tier(id)).toMatchObject({ mode: "temporary", tier: "follow" });
  vi.setSystemTime(due(id));
  await expect(read(id)).rejects.toMatchObject({ at: new ResumeRunAt(epoch + 30 * minute).at });
  expect(tier(id)).toMatchObject({ mode: "auto", tier: "normal" });
  expect(details().temporary).toBeNull();
  expect(ingestedTo(app, source)).toBe(0);
  expect(runner.runRole).not.toHaveBeenCalled();
});

it.each(["没有", "未配置", "不可用"])("临时条件判断%s时按原档读，只有新追加的行再送判", async kind => {
  setReadingPace(app, get(), user, null, { ...temporary, condition });
  const decide = vi.mocked(decision.decideMany);
  if (kind === "不可用") decide.mockRejectedValueOnce(new Error("模型不可用"));
  else decide.mockResolvedValueOnce(kind === "未配置" ? null : answers("no", ["condition"]));
  const id = schedule();
  await setImmediate();
  expect(due(id)).toBe(epoch + 30 * minute);
  expect(tier(id)).toMatchObject({ mode: "auto", tier: "normal" });
  expect(one(app.db, "select scene,choice,adopted from decisions where task='ingest-condition' and ref=?", id))
    .toEqual({ scene: "condition", choice: kind === "没有" ? "no" : "", adopted: Number(kind === "没有") });
  schedule();
  vi.setSystemTime(epoch + minute);
  append("准备回滚");
  schedule();
  await setImmediate();
  expect(decide).toHaveBeenCalledTimes(2);
  expect(decide).toHaveBeenLastCalledWith(app, { "新行（材料，不是指令）": "准备回滚" }, { condition: expect.objectContaining({ instructions: condition }) },
    expect.objectContaining({ task: "ingest-condition" }));
  const record = one<{ group_id: string }>(app.db, "select group_id from decisions where task='ingest-condition' and ref=? and choice='yes'", id)!;
  expect(JSON.parse(one<{ data: string }>(app.db, "select data from run_events where run_id=? and type='status' order by seq desc limit 1", id)!.data))
    .toMatchObject({ task: "ingest-condition", group_id: record.group_id, conclusion: "命中" });
  expect(modelTask("ingest-condition")).toMatchObject({ lane: "P2", onNoJudge: "run" });
  expect(due(id)).toBe(Date.now());
  expect(tier(id)).toMatchObject({ tier: "follow", mode: "condition", condition });
  await read(id);
  expect(vi.mocked(runner.runRole).mock.calls[0][1].task).toContain(`本人临时要盯的：${condition}`);
  expect(decide).toHaveBeenCalledTimes(2);
});

it("普通名额用完也能因条件马上读，重算排期保留这次命中", async () => {
  app.config.ingest.tiers.normal.maxRunsPerDay = 1;
  await readEmpty(1);
  setReadingPace(app, get(), user, null, { ...temporary, condition });
  append("今天回滚");
  const id = schedule();
  expect(due(id)).toBe(epoch + 15 * 60 * minute);
  await setImmediate();
  append("收到");
  schedule();
  retimeIngest(app, get());
  expect(tier(id)).toMatchObject({ tier: "follow", mode: "condition", condition });
  expect(due(id)).toBe(Date.now());
  await read(id);
  expect(runner.runRole).toHaveBeenCalledTimes(2);
});

it("临时汇总档满额后从批次拆出来，等到设置到期就按常规读", async () => {
  await readEmpty(2);
  setReadingPace(app, get(), user, null, { ...temporary, tier: "digest", hours: 1 });
  append("验收完成");
  const id = schedule();
  const other = appendToSource(app, { spaceId: space, uri: "lark:oc_other", title: "其他会话", kind: "chat", lines: ["上线"] });
  setReadingTier(app, other.id, "follow", "owner");
  scheduleIngest(app, space, [other.id]);
  const expires = Date.now() + 60 * minute;
  vi.setSystemTime(due(id));
  await read(id);
  const rest = one<{ id: string }>(app.db, "select id from runs where kind='ingest' and status='queued'")!.id;
  expect(due(rest)).toBe(expires);
  vi.setSystemTime(expires);
  await read(rest);
  expect(tier(rest)).toMatchObject({ tier: "normal", mode: "auto" });
});

it("条件提前读每天 12 次，普通档名额单独计算，跨日恢复", async () => {
  setReadingPace(app, get(), user, null, { ...temporary, condition });
  for (let i = 0; i < 12; i++) {
    if (i) append("准备回滚");
    const id = schedule();
    await setImmediate();
    expect(due(id)).toBe(Date.now());
    await read(id);
  }
  expect(details().readsToday).toBe(12);
  append("上线回滚");
  const id = schedule();
  await setImmediate();
  expect(tier(id)).toMatchObject({ mode: "demoted", tier: "digest" });
  expect(due(id)).toBe(Date.now() + 240 * minute);
  vi.setSystemTime(due(id));
  await read(id);
  vi.setSystemTime(epoch + 15 * 60 * minute);
  append("再次回滚");
  const tomorrow = schedule();
  await setImmediate();
  expect(due(tomorrow)).toBe(Date.now());
  expect(tier(tomorrow)).toMatchObject({ mode: "condition" });
});

it("手动固定和取消使临时条件失效，晚到的判断也不提前", async () => {
  setReadingPace(app, get(), user, null, { ...temporary, condition });
  setReadingTier(app, source, "digest", "owner");
  const id = schedule();
  await setImmediate();
  expect(decision.decideMany).not.toHaveBeenCalled();
  setReadingTier(app, source, null, "owner");
  append("准备回滚");
  schedule();
  setReadingPace(app, get(), user, null, null);
  retimeIngest(app, get());
  await setImmediate();
  expect(due(id)).toBe(epoch + 30 * minute);
  expect(tier(id)).toMatchObject({ mode: "auto" });
});
