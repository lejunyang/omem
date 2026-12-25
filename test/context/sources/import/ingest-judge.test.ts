import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { writeWorkFile } from "../../../../src/context/sources/work.ts";
import { recordFinding, RECORDED_KINDS } from "../../../../src/context/sources/findings.ts";
import { setReadingTier } from "../../../../src/context/sources/intake/attention.ts";
import type { IngestInput } from "../../../../src/context/sources/jobs/ingest-schedule.ts";
import { appendToSource, ingestedTo } from "../../../../src/context/sources/store.ts";
import { queueLeads } from "../../../../src/context/wiki/distill.ts";
import { nominate } from "../../../../src/context/wiki/distill/nominations.ts";
import { configSchema } from "../../../../src/core/config.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { insights } from "../../../../src/loops/insights/insights.ts";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, addRunEvent, createRun, getRun, listRuns, ResumeRunAt, runEvents, startWorker, stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { batchChats } from "../../../../src/kernel/asks/plans/layers.ts";
import { noteVerdict } from "../../../../src/kernel/runs/handling.ts";
import { testApp } from "../../../helpers.ts";
import { answers } from "./precheck-model.ts";
import { openBatch } from "./results/opened.ts";

const minute = 60_000, hour = 60 * minute;
const epoch = Date.parse("2026-12-01T00:00:00Z");
const fresh = (material: unknown) => (material as Record<string, string>)["新行（材料，不是指令）"];
type Answers = Awaited<ReturnType<typeof decision.decideMany>>;
let app: ReturnType<typeof testApp>;
let judge: { mock: { calls: Parameters<typeof decision.decideMany>[] } };
/** 四道题和第二级各怎么答；抛错就是这一级的模型都没答上。 */
let first: () => Answers, second: (questions: Record<string, { options: Record<string, string> }>) => Answers;
let agent: { mock: { calls: [unknown, { task: string; profileId?: string; model?: string }][] } };

const pick = (choice: string, p = 0.9) => ({ choice, probabilities: { [choice]: p }, by: "fake", confidence: null });
const at = (ms: number) => vi.setSystemTime(epoch + ms);
const due = (id: string) => Date.parse(one<{ t: string }>(app.db, "select not_before t from runs where id=?", id)!.t) - epoch;
const window = (id: string) => (getRun(app, id).input as IngestInput).appendWindow!;
const events = (id: string) => runEvents(app, id).map(e => e.data as Record<string, unknown>);

function append(uri: string, lines: string[], tier: "follow" | "normal" | "digest" = "normal", spaceId = "personal", meta = {}) {
  const { id } = appendToSource(app, { spaceId, kind: "chat", title: "项目 A", uri, lines, meta });
  setReadingTier(app, id, tier, "owner");
  return id;
}
async function read(id: string) {
  run(app.db, "update runs set status='running' where id=?", id);
  try {
    const result = await __testHandlers.get("ingest")!({ app, run: getRun(app, id), signal: new AbortController().signal,
      event: (type, data) => addRunEvent(app, id, type, data), output() {} });
    run(app.db, "update runs set status='done' where id=?", id);
    return result;
  } catch (e) {
    if (!(e instanceof ResumeRunAt)) throw e;
    run(app.db, "update runs set status='queued', not_before=? where id=?", e.at, id);
    return "等着";
  }
}

beforeEach(() => {
  app = testApp();
  vi.useFakeTimers({ now: epoch, toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  app.config.ingest.precheckAudit = 0;
  agent = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    openBatch(app, input.runId!);
    return { text: "整理完了", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  }) as unknown as typeof agent;
  first = () => answers("yes");
  second = () => null;
  judge = vi.spyOn(decision, "decideMany").mockImplementation((async (_app: unknown, _material: unknown, questions: Record<string, never>) =>
    "ingest-kind" in questions ? second(questions) : first()) as unknown as typeof decision.decideMany) as unknown as typeof judge;
  // 没有候选事项时第二级只有一道题，走单题的接口。
  vi.spyOn(decision, "decide").mockImplementation((async (_app: unknown, _material: unknown, question: { options: Record<string, string> }) =>
    second({ "ingest-kind": question })?.["ingest-kind"] ?? null) as unknown as typeof decision.decide);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  app.db.close();
  await setImmediate();
});

describe("决策模型用不了时先等着", () => {
  it("常规档不起精读，已读位置不动，新行并进同一批，恢复后一起补判", async () => {
    const until = epoch + 3 * hour;
    first = () => { throw new decision.DecisionCooling(until); };
    const tick = async (ms: number) => { vi.setSystemTime(epoch + ms - 2000); await vi.advanceTimersByTimeAsync(2000); };
    try {
      startWorker(app);
      const source = append("chat:a", ["周五上线"]);
      const { id } = scheduleIngest(app, "personal", [source])!;
      await tick(30 * minute);
      await vi.waitFor(() => expect(getRun(app, id)).toMatchObject({ status: "queued", startedAt: null }));
      expect(due(id)).toBe(3 * hour);
      expect(ingestedTo(app, source)).toBe(0);
      expect(events(id)).toContainEqual(expect.objectContaining({ text: expect.stringContaining("1 份先不读") }));
      await tick(60 * minute);
      append("chat:a", ["改到周六"]);
      expect(scheduleIngest(app, "personal", [source])!.id).toBe(id);
      // 安静时间早过了，也要等到模型恢复。
      expect(due(id)).toBe(3 * hour);
      const held = insights(app, "owner").sections.find(s => s.id === "yield")!.metrics.find(m => m.key === "yield:ingest:held");
      expect(held).toMatchObject({ value: 1, note: expect.stringMatching(/等了 (29|30) 分钟/) });
      await tick(2 * hour);
      expect(agent.mock.calls).toEqual([]);
      first = () => answers("yes");
      await tick(3 * hour + minute);
      await vi.waitFor(() => expect(getRun(app, id).status).toBe("done"));
      expect(fresh(judge.mock.calls.at(-1)![1])).toBe("周五上线\n改到周六");
      expect(agent.mock.calls).toHaveLength(1);
      expect(agent.mock.calls[0][1].task).toContain("新内容从第 1 行开始");
      expect(ingestedTo(app, source)).toBe(2);
      expect(listRuns(app, { kind: "ingest" })).toHaveLength(1);
    } finally {
      stopWorker();
    }
  });

  it("超时每半小时再判一次，从第一次没判成算起满一天照常读", async () => {
    first = () => { throw new Error("timeout"); };
    const { id } = scheduleIngest(app, "personal", [append("chat:a", ["周五上线"])])!;
    at(30 * minute);
    expect(await read(id)).toBe("等着");
    expect(due(id)).toBe(hour);
    at(24.25 * hour);
    expect(await read(id)).toBe("等着");
    expect(due(id)).toBe(24.5 * hour);
    expect(agent.mock.calls).toEqual([]);
    at(24.5 * hour);
    expect(await read(id)).toMatchObject({ summary: "整理完了" });
    expect(agent.mock.calls).toHaveLength(1);
  });

  it("“跟”档不等，同一批里不急的放回去，群里分给这次读的行也让出来", async () => {
    first = () => { throw new decision.DecisionCooling(epoch + 5 * hour); };
    createUser(app, { id: "lin", name: "小林" });
    const lines = ["小王：收到 (om_1)", "小王：周五上线 (om_2)"], meta = { chatId: "oc_a", chatMode: "group" };
    append("lark:oc_a", lines, "normal", personalSpaceId("lin"), meta);
    const slow = append("lark:oc_a", lines, "normal", "personal", meta), quick = append("chat:b", ["今天发布"], "follow");
    const { id } = scheduleIngest(app, "personal", [slow, quick])!;
    at(30 * minute);
    expect(await read(id)).toMatchObject({ summary: "整理完了" });
    expect(agent.mock.calls[0][1].task).toContain(quick);
    expect(agent.mock.calls[0][1].task).not.toContain(slow);
    expect(getRun(app, id).input.sourceIds).toEqual([quick]);
    const [rest] = listRuns(app, { kind: "ingest", status: "queued" });
    expect(rest.input.sourceIds).toEqual([slow]);
    expect(due(rest.id)).toBe(5 * hour);
    expect(ingestedTo(app, slow)).toBe(0);
    first = () => answers("yes");
    at(5 * hour);
    await read(rest.id);
    expect(fresh(judge.mock.calls.at(-1)![1])).toBe(lines.join("\n"));
    expect(agent.mock.calls).toHaveLength(2);
  });

  it("判断期间来了新行，整批并进新排的那一批", async () => {
    const source = append("chat:a", ["周五上线"]);
    const { id } = scheduleIngest(app, "personal", [source])!;
    first = () => {
      scheduleIngest(app, "personal", [append("chat:a", ["改到周六"])]);
      throw new decision.DecisionCooling(epoch + 5 * hour);
    };
    at(30 * minute);
    expect(await read(id)).toMatchObject({ quiet: true });
    const [rest] = listRuns(app, { kind: "ingest", status: "queued" });
    expect(rest.input).toMatchObject({ sourceIds: [source], sourceStarts: { [source]: 1 } });
    expect(window(rest.id)).toMatchObject({ ends: { [source]: 2 }, held: { [source]: { since: epoch + 30 * minute } } });
    expect(ingestedTo(app, source)).toBe(0);
  });

  it("等着的时候手动读，马上照常读", async () => {
    first = () => { throw new decision.DecisionCooling(epoch + 5 * hour); };
    const source = append("chat:a", ["周五上线"]);
    const { id } = scheduleIngest(app, "personal", [source])!;
    at(30 * minute);
    await read(id);
    expect(scheduleIngest(app, "personal", [source], "", { soon: true })!.id).toBe(id);
    expect(due(id)).toBe(30.5 * minute);
    at(30.5 * minute);
    await read(id);
    expect(agent.mock.calls).toHaveLength(1);
    expect(judge.mock.calls).toHaveLength(1);
  });

  it("设成照常做就不等，不收跳过", async () => {
    first = () => { throw new decision.DecisionCooling(epoch + 5 * hour); };
    app.config.ai.decision.tasks = { "ingest-precheck": { onNoJudge: "run" } };
    await read(scheduleIngest(app, "personal", [append("chat:a", ["周五上线"])])!.id);
    expect(agent.mock.calls).toHaveLength(1);
    const parse = (onNoJudge: string) => configSchema.safeParse({ ai: { decision: { tasks: { "ingest-precheck": { onNoJudge } } } } });
    expect(parse("skip").error?.issues).toContainEqual(expect.objectContaining({ message: expect.stringContaining("漏读") }));
    expect(parse("hold").success).toBe(true);
  });
});

describe("第二级：主要说什么、在说哪件事项", () => {
  const line = "退款页改版的接口文档已经定稿";
  const batch = () => scheduleIngest(app, "personal", [append("lark:oc_a", [line], "normal", "personal", { chatId: "oc_a" })])!.id;
  const item = () => upsertItem(app, undefined, { title: "退款页改版接口文档定稿", userId: "owner", spaceId: "personal", kind: "todo" }, "user").id;

  it("只是闲聊或已知的，推进已读位置，不起精读", async () => {
    second = () => ({ "ingest-kind": pick("chat") });
    const id = batch();
    expect(await read(id)).toMatchObject({ quiet: true, summary: "新增 1 行，只是闲聊或已知的", ingestOutcome: "skipped" });
    expect(agent.mock.calls).toEqual([]);
    const [source] = getRun(app, id).input.sourceIds as string[];
    expect(ingestedTo(app, source)).toBe(1);
    expect(events(id)).toContainEqual(expect.objectContaining({ task: "ingest-kind", conclusion: "只是闲聊或已知的", audit: false }));
    // 记录里留着来源，按会话加的题和回放都找得回这个群。
    expect(batchChats(app, "ingest-kind", "{}", id)).toEqual(["oc_a"]);
  });

  it("抽查照读，漏看记在这一级自己的记录上", async () => {
    app.config.ingest.precheckAudit = 1;
    second = () => ({ "ingest-kind": pick("chat") });
    const id = batch();
    vi.mocked(runner.runRole).mockImplementationOnce(async () => {
      openBatch(app, id);
      const [source] = getRun(app, id).input.sourceIds as string[];
      await recordFinding(app, { kind: "decision", summary: line, refs: [`src:${source}#L1`] }, { userId: "owner", runId: id, by: "ingest" });
      return { text: "整理完了", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    await read(id);
    expect(all(app.db, "select task,label from decisions where ref=? and label is not null", id)).toEqual([{ task: "ingest-kind", label: "needed" }]);
  });

  it("类别和对上的事项写进任务，按“跟”档的 AI 读", async () => {
    app.config.ingest.tiers.follow.ai = { profile: "strong", model: "big" };
    app.config.ingest.tiers.normal.ai = { profile: "cheap" };
    const target = item();
    second = questions => {
      expect(questions.item.options).toMatchObject({ none: "都不是", [target]: expect.stringContaining("退款页改版") });
      return { "ingest-kind": pick("decision"), item: pick(target) };
    };
    await read(batch());
    const [, input] = agent.mock.calls[0];
    expect(input.task).toContain(`主要是「决定或进展」，在说事项 ${target}`);
    expect(input).toMatchObject({ profileId: "strong", model: "big" });
  });

  it("对不上事项的按本档的 AI 读", async () => {
    app.config.ingest.tiers.follow.ai = { profile: "strong" };
    app.config.ingest.tiers.normal.ai = { profile: "cheap" };
    item();
    second = () => ({ "ingest-kind": pick("fact"), item: pick("none") });
    await read(batch());
    expect(agent.mock.calls[0][1].task).toContain("主要是「新的事实」。先核对");
    expect(agent.mock.calls[0][1]).toMatchObject({ profileId: "cheap" });
  });

  it.each(["把握不够", "出错"])("判不出来（%s）照常读，不带提示", async why => {
    item();
    second = () => {
      if (why === "出错") throw new Error("timeout");
      return { "ingest-kind": pick("chat", 0.5), item: pick("none", 0.4) };
    };
    await read(batch());
    expect(agent.mock.calls).toHaveLength(1);
    expect(agent.mock.calls[0][1].task).not.toContain("粗看过一遍");
  });

  it("“跟”档不问第二级", async () => {
    second = () => { throw new Error("不该问"); };
    const id = scheduleIngest(app, "personal", [append("chat:a", [line], "follow")])!.id;
    await read(id);
    expect(events(id).some(e => String(e.text).includes("没判出"))).toBe(false);
    expect(agent.mock.calls).toHaveLength(1);
  });
});

describe("按档选 AI", () => {
  it("几档的 AI 不一样就分开读，不急的照自己的时间", async () => {
    app.config.ingest.tiers.digest.ai = { profile: "cheap", model: "small" };
    const slow = append("chat:a", ["大家周末好"], "digest"), quick = append("chat:b", ["今天发布"], "follow");
    const { id } = scheduleIngest(app, "personal", [slow, quick])!;
    at(10 * minute);
    await read(id);
    expect(agent.mock.calls[0][1].profileId).toBeUndefined();
    expect(getRun(app, id).input.sourceIds).toEqual([quick]);
    const [rest] = listRuns(app, { kind: "ingest", status: "queued" });
    expect(due(rest.id)).toBe(app.config.ingest.tiers.digest.quietMinutes * minute);
    await read(rest.id);
    expect(agent.mock.calls[1][1]).toMatchObject({ profileId: "cheap", model: "small" });
  });

  it("都没填就一起读，选的组没有能用的照原来的读", async () => {
    const sources = [append("chat:a", ["大家周末好"], "digest"), append("chat:b", ["今天发布"], "follow")];
    const { id } = scheduleIngest(app, "personal", sources)!;
    await read(id);
    expect(getRun(app, id).input.sourceIds).toEqual(sources);
    app.config.ingest.tiers.digest.ai = "none-here";
    const next = scheduleIngest(app, "personal", [append("chat:a", ["明天见"], "digest")])!;
    await read(next.id);
    expect(agent.mock.calls[1][1].profileId).toBeUndefined();
    expect(events(next.id)).toContainEqual(expect.objectContaining({ text: expect.stringContaining("没有能用的") }));
  });
});

it("别的入口看过的行，把结论附在材料后面，只取替这个人下的", async () => {
  createUser(app, { id: "lin", name: "小林" });
  const source = append("lark:oc_a", ["收到 (om_1)", "好 (om_2)", "周五上线吗 (om_3)", "文档在这 (om_4)"]);
  ["om_1", "om_2", "om_3", "om_4"].forEach((id, i) =>
    run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_kind,content,create_ms) values(?,'oc_a',?,?,'user','x',?)", id, source, i + 1, epoch));
  const mine = createRun(app, { kind: "ask", spaceId: "personal", userId: "owner", title: "关注", input: {} }).id;
  const theirs = createRun(app, { kind: "ask", spaceId: personalSpaceId("lin"), userId: "lin", title: "关注", input: {} }).id;
  for (const event of ["om_1", "om_2", "om_3"]) noteVerdict(app, { event, actor: "watch", stage: "triage", verdict: "quiet", runId: mine });
  noteVerdict(app, { event: "om_3", actor: "mention", stage: "handle", verdict: "notify", runId: mine });
  noteVerdict(app, { event: "om_3", actor: "mention", stage: "triage", verdict: "escalate", runId: mine });
  noteVerdict(app, { event: "om_4", actor: "watch", stage: "triage", verdict: "answered", runId: theirs });
  await read(scheduleIngest(app, "personal", [source])!.id);
  expect(agent.mock.calls[0][1].task).toContain("照记）：L1–L2 不用管；L3 已提醒本人\n");
});

it("读到的口径当场提名，不进线索队列，任务里列出已有的条目", async () => {
  const entry = writeWorkFile(app, { spaceId: "personal", path: "数据/口径/埋点/refund_apply.md", text: "# refund_apply\n\n- 系统：埋点\n- 种类：事件\n" });
  writeWorkFile(app, { spaceId: "personal", path: "数据/口径/埋点/pay_done.md", text: "# pay_done\n\n- 系统：埋点\n- 种类：事件\n" });
  const source = append("chat:a", ["refund_apply 点申请退款时上报"]);
  const { id } = scheduleIngest(app, "personal", [source])!;
  await read(id);
  const { task } = agent.mock.calls[0][1];
  expect(task).toContain(`src:${entry.id} 数据/口径/埋点/refund_apply.md`);
  expect(task).not.toContain("pay_done");
  const say = (kind: "data" | "knowledge", object: string, target?: string) => nominate(app, { kind, object, target, conclusion: `${object} 的说明`, detail: "点申请退款时上报，按 user_id 去重",
    refs: [`src:${source}#L1`], origin: "run", runId: id, userId: "owner" });
  expect(() => say("data", "refund_apply")).toThrow(`target 填 src:${entry.id}`);
  say("data", "refund_apply", `src:${entry.id}`);
  // 一份文档讲清好几个对象时每个都能提，也不占别的提名的名额。
  for (let i = 0; i < 6; i++) say("data", `event_${i}`);
  say("knowledge", "退款流程");
  expect(one(app.db, "select count(*) n from distill_nominations where status='pending' and run_id=?", id)).toEqual({ n: 8 });
  expect(RECORDED_KINDS).not.toContain("definition");
  run(app.db, `insert into source_findings(id,source_id,kind,summary,refs,"by",created_at,updated_at) values('sf1',?,'definition','旧的',?,'ingest',?,?)`,
    source, JSON.stringify([`src:${source}#L1-L1`]), new Date().toISOString(), new Date().toISOString());
  queueLeads(app);
  expect(all(app.db, "select id from distill_leads where kind='finding'")).toEqual([]);
});
