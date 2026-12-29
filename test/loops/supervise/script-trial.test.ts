import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { one, run } from "../../../src/core/db.ts";
import { OWNER } from "../../../src/core/users.ts";
import { __testHandlers, cancelRun, getRun, ResumeRunAt } from "../../../src/kernel/agent/run/runs.ts";
import { createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { RUN_DATA_DAYS } from "../../../src/kernel/base/retention.ts";
import { wakeScripts } from "../../../src/kernel/runs/script-watch.ts";
import { saveProbe } from "../../../src/loops/rules/probes/probes.ts";
import { keepCheck, pruneScriptChecks, seriesChecks } from "../../../src/loops/supervise/script-checks.ts";
import { replay, type OnScript, type Trial } from "../../../src/loops/supervise/script-judge.ts";
import { pendingWakes } from "../../../src/loops/supervise/wakes.ts";
import { testApp } from "../../helpers.ts";

const MIN = 60_000;
type App = Awaited<ReturnType<typeof testApp>>;
let app: App, conversation: string, printed: unknown, ctx: NonNullable<Awaited<ReturnType<typeof toolContextForToken>>>;

/** What the saved script prints, without starting a program. An Error is a run that failed. */
const give = async () => printed instanceof Error ? { ok: false, output: "", error: printed.message, ms: 1 } : { ok: true, output: JSON.stringify(printed), ms: 1 };
const errors = (n: number, more: Record<string, unknown> = {}) => { printed = { errors: n, ...more }; };
const over = (n: number) => ({ field: "json.errors", op: "gte", value: String(n) });
const set = (on: Record<string, unknown> = {}) => callTool(ctx, "wake", { note: "错误多了就查原因", on_script: { script: "错误数", when: over(50), keep_watching: true, ...on } });
const idOf = (text: string) => /唤醒 (r\S+?)[：，\s]/.exec(text)![1];
const alone = () => pendingWakes(app, { conversationId: conversation });
const onScript = async (id: string) => (await getRun(app, id)).input.onScript as OnScript;
const kept = async (script = "错误数") => seriesChecks(app, { userId: OWNER, script, args: {}, version: (await wakeScripts()!.version(app, script))! });

/** The next check, `late` after its time: what the agent was woken with, or nothing. */
async function check(id: string, late = 0) {
  vi.setSystemTime(Math.max(Date.parse((await alone()).find((w) => w.id === id)!.at!), Date.now()) + late);
  const before = (await threadMessages(app, conversation)).length;
  const end = await Promise.resolve(__testHandlers.get("wake")!({ app, run: await getRun(app, id), signal: new AbortController().signal } as never)).then(() => null, (e: Error) => e);
  if (end instanceof ResumeRunAt) await run(app.db, "update runs set not_before = ? where id = ?", end.at, id);
  else if (end) throw end;
  else await run(app.db, "update runs set status = 'done' where id = ?", id);
  return (await threadMessages(app, conversation)).slice(before).map((m) => m.text)[0];
}
const KINDS: [RegExp, Trial["wakes"][number]["kind"]][] = [[/又变差了/, "worse"], [/一直没恢复/, "again"], [/恢复了：/, "over"], [/没给出能判断的结果/, "broken"], [/数据停了/, "still"], [/的输出满足条件/, "met"]];
const kindOf = (text: string) => KINDS.find(([re]) => re.test(text))![1];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(Date.now()).setSeconds(0, 0) });
  app = await testApp();
  conversation = (await createThread(app, { spaceId: "personal", channel: "web", userId: OWNER })).id;
  await run(app.db, "insert into runs(id,kind,space_id,status,title,input,user_id,created_at) values(?,?,?,?,?,?,?,?)", "r_setter", "ask", "personal", "running", "t", JSON.stringify({ conversationId: conversation }), OWNER, new Date().toISOString());
  ctx = (await toolContextForToken(app, issueToolToken({ userId: OWNER, runId: "r_setter", spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
  await saveProbe(app, { name: "错误数", description: "查一个服务的错误数", runtime: "node", code: "console.log(1)" }, OWNER);
  vi.spyOn(wakeScripts()!, "check").mockImplementation(give);
  vi.spyOn(wakeScripts()!, "tryOnce").mockImplementation(async () => ({ ...await give(), runId: "r-try" }));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await new Promise<void>((r) => setImmediate(r));
});

/** What a service printed over a while, the minutes a check came late, and the time its data is from. */
const DAY: { n: number | Error; requests?: number; data?: number; late?: number }[] = [
  { n: 3, data: 0 }, { n: 60, data: 1 }, { n: 61, data: 1 }, { n: 62, data: 2 }, { n: 10, data: 1 }, { n: 90, data: 3, requests: 5 }, { n: 80, data: 4 }, { n: 260, data: 5 },
  { n: 270, data: 6 }, { n: 280, data: 7 }, { n: 60, data: 8 }, { n: 55, data: 9 }, { n: new Error("连不上") }, { n: new Error("连不上") }, { n: new Error("连不上") }, { n: 58, data: 10 },
  { n: 57, data: 11, late: 45 }, { n: 1, data: 12 }, { n: 2, data: 13, late: 60 }, { n: 3, data: 14 }, { n: 70, data: 15 }, { n: 71, data: 16, late: 30 }, { n: 72, data: 17 }, { n: 0, data: 18 }, { n: 0, data: 19 },
  ...Array.from({ length: 9 }, () => ({ n: 0, data: 19 })), { n: 75, data: 20 }, { n: 76, data: 21 },
];
const step = (x: (typeof DAY)[number]) => { if (x.n instanceof Error) printed = x.n; else errors(x.n, { requests: x.requests ?? 500, as_of: x.data === undefined ? undefined : 1_700_000_000 + x.data * 300 }); };

describe("临时观测", () => {
  const temporary = { name: "错误数", runtime: "node", code: "console.log(1)" };
  const watch = (options: Record<string, unknown> = {}) =>
    callTool(ctx, "wake", { note: "只在达到条件后查原因", on_script: { temporary, when: over(10), ...options } });

  it("和同名预查分开，原地调条件，数据少、重复和中断都不叫醒，连续命中才继续", async () => {
    errors(1);
    const saved = idOf((await set()).text);
    const r = await watch({ times: 2, enough: { field: "json.requests", op: "gte", value: 100 }, data_time: "json.as_of", preview: true });
    expect(r.text).toContain("只试算");
    expect(wakeScripts()!.tryOnce).toHaveBeenCalledTimes(1);
    step({ n: 11, data: 1, requests: 20 });
    const start = await watch({ times: 2, enough: { field: "json.requests", op: "gte", value: 100 }, data_time: "json.as_of" });
    expect(start.text).toContain("不入预查库");
    const id = idOf(start.text);
    expect(id).not.toBe(saved);
    expect((await alone()).find(w => w.id === id)?.script).toMatchObject({ temporary: true, thin: 1 });
    expect(JSON.stringify(await alone())).not.toContain(temporary.code);
    expect((await watch({ temporary: { name: temporary.name }, every: "10m" })).text).toContain("已改原来的唤醒");
    expect((await watch({ temporary: { ...temporary, code: "console.log(2)" } })).isError).toBe(true);
    expect(await alone()).toHaveLength(2);
    expect((await onScript(saved)).temporary).toBeUndefined();
    for (const row of [{ n: new Error("暂无数据") }, { n: new Error("暂无数据") }, { n: new Error("暂无数据") },
      { n: 10, data: 2 }, { n: 11, data: 2 }, { n: 11, data: 2 }, { n: 11, data: 2 }]) {
      step(row);
      expect(await check(id)).toBeUndefined();
    }
    expect((await watch({ temporary: { name: temporary.name }, preview: true })).text).toContain("一次都不会叫醒你");
    step({ n: 20, data: 3 });
    expect(await check(id)).toContain("输出满足条件");
    expect(await alone()).toMatchObject([{ id: saved }]);
    expect(await kept()).toHaveLength(1);
  });

  it("到期静默收起，不再执行脚本，也不转交或从其他身份启动", async () => {
    errors(0);
    for (const args of [{ temporary, script: "错误数" }, { temporary: { name: "缺代码" } },
      { temporary: { ...temporary, code: " " } }, { temporary: { ...temporary, timeout_sec: 121 } }])
      expect((await watch(args)).isError).toBe(true);
    for (const other of [{ commandHomeUser: null }, { via: "cloud-http" as const }, { userId: "member" }, { actor: "user" as const }])
      expect((await callTool({ ...ctx, ...other }, "wake", { note: "观测", on_script: { temporary, when: over(1) } })).isError).toBe(true);
    expect(wakeScripts()!.tryOnce).not.toHaveBeenCalled();
    const id = idOf((await watch({ at_most: "2m", keep_watching: true })).text);
    expect(await check(id)).toBeUndefined();
    expect(wakeScripts()!.check).not.toHaveBeenCalled();
    expect(await alone()).toEqual([]);
    expect(await threadMessages(app, conversation)).toEqual([]);
  });
});

describe("换个条件先试算", () => {
  it.each([
    ["只看条件", {}],
    ["连续两次、更差、隔一阵再叫", { times: 2, keep_watching: { worse: over(200), again_after: "30m" } }],
    ["量不够不算，数据有时间", { times: 2, enough: { field: "json.requests", op: "gte", value: "200" }, data_time: "json.as_of", keep_watching: { worse: over(200) } }],
    ["只等一次", { when: over(75), keep_watching: undefined, data_time: "json.as_of" }],
  ])("和真的从头盯一遍一样，叫醒的次数、时间和原因都一样：%s", async (_, on) => {
    step(DAY[0]);
    const id = idOf((await set({ at_most: "7d", ...on })).text), real: Trial["wakes"] = [];
    for (const x of DAY.slice(1)) {
      step(x);
      const text = await check(id, (x.late ?? 0) * MIN);
      if (text) real.push({ at: new Date().toISOString(), kind: kindOf(text) });
      if (!(await alone()).length) break;
    }
    expect(real.length).toBeGreaterThan(0);
    const t = replay(app.config.timezone, await onScript(id), await kept());
    expect(t.wakes).toEqual(real);
    expect(t.s).toMatchObject(Object.fromEntries(await seqMap(["checks", "thin", "repeats", "lates", "gaps"], async (k) => [k, ((await getRun(app, id)).output.script as Record<string, number>)[k]])));
  });

  it("改条件的回答里带上新旧各会叫几次，照样当场生效；preview 只看不改；盯完以后重设也拿得到", async () => {
    errors(3);
    const first = await set({ at_most: "7d" });
    expect(first.text).not.toContain("试算");
    const id = idOf(first.text);
    for (const n of [30, 60, 30, 3, 30, 3]) { errors(n); await check(id); }
    const before = JSON.stringify([(await getRun(app, id)).input, (await getRun(app, id)).output]);
    const look = await set({ when: over(20), preview: true });
    expect(look.text).toMatch(/^试算：拿留下的 7 次检查（.*）从头走一遍，新条件会叫醒你 4 次：.*满足条件、.*恢复、.*满足条件、.*恢复；原来的条件是 2 次。/);
    expect(look.text).toContain("没有设也没有改");
    expect(JSON.stringify([(await getRun(app, id)).input, (await getRun(app, id)).output])).toBe(before);

    const changed = await set({ when: over(500) });
    expect(changed.text).toContain(`已改原来的唤醒 ${id}`);
    expect(changed.text).toContain("新条件一次都不会叫醒你；原来的条件是 2 次");
    expect(changed.text).toContain("条件太严，或者看错了位置");
    expect((await onScript(id)).when).toEqual(over(500));
    // Another note is not another condition.
    expect((await set({ when: over(500) })).text).not.toContain("试算");

    await cancelRun(app, id);
    const again = await set({ when: over(20) });
    expect(idOf(again.text)).not.toBe(id);
    expect(again.text).toContain("这个条件会叫醒你 4 次");
    // Other arguments are another thing to watch, and other code prints something else.
    expect((await set({ args: { service: "b" }, preview: true })).text).toContain("没法试算");
    vi.setSystemTime(Date.now() + MIN);
    await saveProbe(app, { name: "错误数", description: "查一个服务的错误数", runtime: "node", code: "console.log(2)" }, OWNER);
    expect((await set({ when: over(20), preview: true })).text).toContain("没法试算");
  });

  it("只等一次的说清在哪一次会叫醒；太频繁的直说", async () => {
    errors(3);
    const id = idOf((await set({ at_most: "7d", when: over(999) })).text);
    for (let i = 0; i < 16; i++) { errors(i % 2 ? 60 : 3); await check(id); }
    await cancelRun(app, id);
    const once = await callTool(ctx, "wake", { note: "看看", on_script: { script: "错误数", args: {}, when: over(50), preview: true } });
    expect(once.text).toMatch(/这个条件在 \d\d-\d\d \d\d:\d\d 满足条件，叫醒你就结束。/);
    expect((await set({ when: over(50), preview: true })).text).toMatch(/会叫醒你 \d+ 次：.*……、.*太频繁了，平均 \d+ 分钟一次/);
  });

  it("两个唤醒查同一个脚本，记录混在一起，试算按自己的间隔走，不把两边的凑成连续", async () => {
    errors(3);
    const a = idOf((await set({ at_most: "7d", keep_watching: undefined, when: over(900) })).text);
    vi.setSystemTime(Date.now() + MIN);
    const b = idOf((await set({ at_most: "7d", keep_watching: undefined, when: over(800) })).text);
    for (const n of [60, 3, 60, 3]) { errors(n); await check(a); await check(b); }
    expect(await kept()).toHaveLength(10);
    const t = replay(app.config.timezone, { ...await onScript(a), when: over(50) as never, times: 2, keep: { againMs: 60 * MIN } }, await kept());
    expect(t.s.checks).toBe(5);
    expect(t.wakes).toEqual([]);
  });

  it("每组只留最近的，太久的清掉；详情能看到比以前多", async () => {
    errors(3);
    const id = idOf((await set({ at_most: "7d", every: "1m" })).text);
    for (let i = 0; i < 20; i++) await check(id);
    const [w] = await alone();
    expect(w.script!.recent).toHaveLength(21);
    expect(w.script!.recent[0]).toEqual({ at: new Date().toISOString(), ok: true, met: false, text: '{"errors":3}' });
    const c = { userId: OWNER, script: "错误数", args: {}, version: (await wakeScripts()!.version(app, "错误数"))!, everyMs: MIN, ok: true, output: "{}", judged: "unmet" as const, runId: "r-many" };
    for (let i = 1; i <= 500; i++) await keepCheck(app, { ...c, at: new Date(Date.now() + i * MIN).toISOString() });
    expect(await kept()).toHaveLength(500);
    expect((await alone())[0].script!.recent).toEqual([]);
    await pruneScriptChecks(app, Date.now() + (RUN_DATA_DAYS * 24 * 60 + 100) * MIN);
    expect(await kept()).toHaveLength(401);
  });
});

describe("数据是几点的", () => {
  const at = (minutes: number) => ({ as_of: new Date(Date.UTC(2026, 0, 5, 10, minutes)).toISOString() });

  it("上游没更新，同一份数据凑不满连续两次；迟到的也不算；叫醒时写明各有几次", async () => {
    errors(3, at(0));
    const id = idOf((await set({ times: 2, data_time: "json.as_of" })).text);
    errors(60, at(5));
    expect([await check(id), await check(id), await check(id)]).toEqual([undefined, undefined, undefined]);
    errors(0, at(2));
    expect(await check(id)).toBeUndefined();
    errors(70, at(10));
    const text = await check(id);
    expect(text).toContain("满足条件：errors 至少 50（连续 2 次）");
    expect(text).toContain("其中 2 次重复，没算（数据和上一次是同一份）；1 次迟到，没算");
    expect(text).toContain("（重复）");
    expect((await alone())[0].script).toMatchObject({ dataAt: "as_of", repeats: 2, lates: 1, gaps: 0 });
    expect((await alone())[0].script!.recent.map((c) => c.old)).toEqual([undefined, "late", "repeat", "repeat", undefined, undefined]);
    // Nor does it end by the same data seen again.
    errors(1, at(15));
    expect([await check(id), await check(id)]).toEqual([undefined, undefined]);
    errors(1, at(20));
    expect(await check(id)).toContain("恢复了");
  });

  it("数据一直不更新告诉一次，更新过再停算新的；没有数据时间算没查成", async () => {
    errors(3, at(0));
    const id = idOf((await set({ data_time: "json.as_of", at_most: "1d" })).text), seen: (string | undefined)[] = [];
    for (let i = 0; i < 10; i++) seen.push(await check(id));
    expect(seen.map(Boolean)).toEqual([false, false, false, false, false, true, false, false, false, false]);
    expect(seen[5]).toContain("给的数据停了");
    expect(seen[5]).toContain("把 every 改得和它差不多");
    expect(seen[5]).toContain("还在接着盯");
    errors(3, at(30));
    seen.length = 0;
    for (let i = 0; i < 7; i++) seen.push(await check(id));
    expect(seen.map(Boolean)).toEqual([false, false, false, false, false, false, true]);
    errors(3);
    expect([await check(id), await check(id)]).toEqual([undefined, undefined]);
    expect(await check(id)).toContain("输出里没有数据时间 as_of");
    expect(await set({ args: { s: "c" }, data_time: "json.as_of" })).toMatchObject({ isError: true, text: expect.stringContaining("没有数据时间") });
    expect(await set({ data_time: "as_of" })).toMatchObject({ isError: true });
  });

  it("中间断了很久，连续次数重新数；没恢复的异常不因此结束，也不重复叫", async () => {
    errors(3);
    const id = idOf((await set({ times: 2, at_most: "1d", keep_watching: { again_after: "1d" } })).text);
    errors(60);
    expect(await check(id)).toBeUndefined();
    expect(await check(id, 40 * MIN)).toBeUndefined();
    expect(await check(id)).toContain("断过 1 次");
    const { badSince } = (await alone())[0].script!;
    errors(1);
    expect(await check(id)).toBeUndefined();
    expect(await check(id, 40 * MIN)).toBeUndefined();
    errors(60);
    expect(await check(id)).toBeUndefined();
    expect((await alone())[0].script).toMatchObject({ badSince, gaps: 2 });
    errors(1);
    expect(await check(id)).toBeUndefined();
    expect(await check(id)).toContain("恢复了");
    // A longer interval set midway is no break: the next check comes when the old one was due.
    await set({ every: "1m" });
    expect(await check(id)).toBeUndefined();
    expect((await alone())[0].script!.gaps).toBe(2);
  });
});

it("设的时候查的那一次也留下，只有同一个人拿得到", async () => {
  errors(3);
  await set();
  expect(await one(app.db, "select user_id, script, args, judged, ok from script_checks")).toEqual({ user_id: OWNER, script: "错误数", args: "{}", judged: "unmet", ok: 1 });
  expect(await seriesChecks(app, { userId: "reader", script: "错误数", args: {}, version: (await wakeScripts()!.version(app, "错误数"))! })).toEqual([]);
});
