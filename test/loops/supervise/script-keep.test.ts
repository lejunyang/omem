import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { run } from "../../../src/core/db.ts";
import { OWNER } from "../../../src/core/users.ts";
import { localStamp } from "../../../src/core/util.ts";
import { __testHandlers, cancelRun, getRun, listRuns, ResumeRunAt, startWorker, stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { wakeScripts } from "../../../src/kernel/runs/script-watch.ts";
import { deleteProbe, saveProbe } from "../../../src/loops/rules/probes/probes.ts";
import { finishSituation, startSituation } from "../../../src/loops/situations/instances.ts";
import { saveSituation } from "../../../src/loops/situations/settings.ts";
import { pendingWakes } from "../../../src/loops/supervise/wakes.ts";
import { openHome, testApp } from "../../helpers.ts";

const MIN = 60_000;
type App = Awaited<ReturnType<typeof testApp>>;
let app: App, conversation: string, printed: unknown, runs: number;

/** What the saved script prints, without starting a program. An Error is a run that failed. */
function script() {
  runs = 0;
  const give = async () => {
    runs++;
    return printed instanceof Error ? { ok: false, output: "", error: printed.message, ms: 1 } : { ok: true, output: typeof printed === "string" ? printed : JSON.stringify(printed), ms: 1 };
  };
  vi.spyOn(wakeScripts()!, "check").mockImplementation(give);
  vi.spyOn(wakeScripts()!, "tryOnce").mockImplementation(async () => ({ ...await give(), runId: "r-try" }));
}
const contextIn = async (conversationId: string, id = "r_setter") => {
  await run(app.db, "insert into runs(id,kind,space_id,status,title,input,user_id,created_at) values(?,?,?,?,?,?,?,?)", id, "ask", "personal", "running", "t", JSON.stringify({ conversationId }), OWNER, new Date().toISOString());
  return (await toolContextForToken(app, issueToolToken({ userId: OWNER, runId: id, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
};
let ctx: Awaited<ReturnType<typeof contextIn>>;
const set = (on: Record<string, unknown> = {}, note = "错误多了就查原因") => callTool(ctx, "wake", { note, on_script: { script: "错误数", when: { field: "json.errors", op: "gte", value: "50" }, keep_watching: true, ...on } });
const idOf = (text: string) => /唤醒 (r\S+?)[：，\s]/.exec(text)![1];
const errors = (n: number, more: Record<string, unknown> = {}) => { printed = { errors: n, ...more }; };
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const at = () => localStamp(Date.now(), app.config.timezone);
const alone = () => pendingWakes(app, { conversationId: conversation });

/** The next check, at its time: what the agent was woken with, or nothing. `over`: the watch ended with it. */
async function check(id: string) {
  const due = Date.parse((await alone()).find((w) => w.id === id)!.at!);
  if (due > Date.now()) vi.setSystemTime(due);
  const before = (await threadMessages(app, conversation)).length;
  const end = await Promise.resolve(__testHandlers.get("wake")!({ app, run: await getRun(app, id), signal: new AbortController().signal } as never)).then((r) => r as { summary: string }, (e: Error) => e);
  if (end instanceof ResumeRunAt) await run(app.db, "update runs set not_before = ? where id = ?", end.at, id);
  else if (end instanceof Error) throw end;
  else await run(app.db, "update runs set status = 'done' where id = ?", id);
  const messages = await threadMessages(app, conversation);
  expect(messages.length - before).toBeLessThanOrEqual(1);
  return { woke: messages.length > before ? messages.at(-1)!.text : undefined, over: !(end instanceof Error), summary: end instanceof Error ? "" : end.summary };
}
const woke = async (id: string) => (await check(id)).woke;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(Date.now()).setSeconds(0, 0) });
  app = await testApp();
  conversation = (await createThread(app, { spaceId: "personal", channel: "web", userId: OWNER })).id;
  ctx = await contextIn(conversation);
  await saveProbe(app, { name: "错误数", description: "查一个服务的错误数", runtime: "node", code: "console.log(1)" }, OWNER);
  script();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await new Promise<void>((r) => setImmediate(r));
});

describe("叫醒以后接着盯", () => {
  it("异常叫一次，没恢复不再叫，更差再叫，恢复叫一次并带上最差的那次，再异常再叫；始终是同一条运行", async () => {
    errors(3);
    const r = await set({ keep_watching: { worse: { field: "json.errors", op: "gte", value: "200" } } });
    expect(r.text).toContain("没恢复前不再叫，除非 errors 至少 200，或者又过了 1 小时；恢复了叫一次");
    const id = idOf(r.text), before = (await listRuns(app, { kind: "wake" })).length;
    expect(await woke(id)).toBeUndefined();
    errors(60);
    const first = await woke(id), began = at();
    expect(first).toContain("满足条件：errors 至少 50");
    expect(first).toContain(`还在接着盯，到 `);
    expect(first).toContain(`用 cancel_wake 取消 ${id}`);
    errors(120);
    expect(await woke(id)).toBeUndefined();
    errors(260);
    const worse = await woke(id);
    expect(worse).toContain("还没恢复，又变差了：errors 至少 200");
    errors(400);
    const peak = localStamp(Date.now() + 5 * MIN, app.config.timezone);
    expect(await woke(id)).toBeUndefined();
    errors(240);
    expect(await woke(id)).toBeUndefined();
    expect(await alone()).toMatchObject([{ id, kind: "script", script: { wakes: 2, badSince: expect.any(String) } }]);
    expect((await alone())[0].detail).toContain("起异常，还没恢复");
    errors(1);
    const over = await woke(id);
    expect(over).toContain(`恢复了：${began} 开始的异常，${at()} 起不再满足「errors 至少 50」`);
    expect(over).toContain(`期间最差的一次（${peak}）：\n\`\`\`text\n{"errors":400}`);
    expect(await woke(id)).toBeUndefined();
    errors(70);
    expect(await woke(id)).toContain("满足条件：errors 至少 50");
    expect(await listRuns(app, { kind: "wake" })).toHaveLength(before);
    expect(await alone()).toHaveLength(1);
  });

  it("一直没恢复，过了说好的时间再叫一次，叫过以后重新算", async () => {
    errors(3);
    const id = idOf((await set({ every: "10m", at_most: "1d", keep_watching: { again_after: "30m" } })).text);
    errors(60);
    const said: boolean[] = [];
    for (let i = 0; i < 8; i++) said.push(!!await woke(id));
    expect(said).toEqual([true, false, false, true, false, false, true, false]);
    expect((await threadMessages(app, conversation))[1].text).toContain("起一直没恢复：errors 至少 50");
  });

  it("要连续几次的：短时间越线、短时间回落都不叫", async () => {
    errors(3);
    const id = idOf((await set({ times: 2 })).text);
    const seen: (string | undefined)[] = [];
    for (const n of [60, 3, 60, 60, 3, 60, 3, 3]) { errors(n); seen.push((await woke(id))?.match(/恢复了|满足条件/)?.[0]); }
    expect(seen).toEqual([undefined, undefined, undefined, "满足条件", undefined, undefined, undefined, "恢复了"]);
  });

  it("现在就越线的，设上时直接给输出，之后只在变化时叫", async () => {
    errors(80);
    const r = await set();
    expect(r.text).toContain("条件现在就满足，先按脚本刚才的输出处理");
    expect(r.text).toContain('{"errors":80}');
    const id = idOf(r.text);
    expect(await woke(id)).toBeUndefined();
    errors(0);
    expect(await woke(id)).toContain("恢复了");
  });

  it("状态类的：每换一种情况叫一次（worse 的 changed 和上次叫醒时比）", async () => {
    const changed = { field: "changed.state", op: "is", value: true };
    printed = { state: "发布中" };
    const id = idOf((await set({ when: changed, keep_watching: { worse: changed } })).text);
    const seen: (string | undefined)[] = [];
    for (const state of ["发布中", "失败", "失败", "回滚中", "回滚中", "发布中"]) {
      printed = { state, at: Date.now() };
      seen.push((await woke(id))?.match(/恢复了|变差了|满足条件/)?.[0]);
    }
    expect(seen).toEqual([undefined, "满足条件", undefined, "变差了", undefined, "恢复了"]);
  });

  it("脚本坏了叫一次，一直坏不重复叫，好过再坏算新的；坏掉不算恢复", async () => {
    errors(60);
    const id = idOf((await set({ at_most: "1d" })).text);
    printed = new Error("退出码 1：连不上");
    const seen: (string | undefined)[] = [];
    for (let i = 0; i < 5; i++) seen.push(await woke(id));
    expect(seen.map((x) => !!x)).toEqual([false, false, true, false, false]);
    expect(seen[2]).toContain("连续 3 次没给出能判断的结果：退出码 1：连不上");
    expect(seen[2]).toContain("还在接着盯");
    errors(1);
    expect(await woke(id)).toContain("恢复了");
    printed = "不是 JSON";
    expect([await woke(id), await woke(id)]).toEqual([undefined, undefined]);
    expect(await woke(id)).toContain("输出里没有条件要看的值");
  });

  it("到时间说清现在怎么样，然后停；取消、脚本删掉、跟进结束也停", async () => {
    errors(60);
    const id = idOf((await set({ every: "20m", at_most: "30m" })).text);
    expect(await check(id)).toMatchObject({ woke: undefined, over: false });
    const last = await check(id);
    expect(last).toMatchObject({ over: true, woke: expect.stringMatching(/盯到了 .*，不再接着盯：.* 开始的异常还没恢复/) });
    expect(last.woke).toContain("还要盯就再设一次 on_script");
    expect(await alone()).toHaveLength(0);

    errors(1);
    const cancelled = idOf((await set()).text);
    await cancelRun(app, cancelled);
    expect(await alone()).toHaveLength(0);

    const gone = idOf((await set()).text);
    await deleteProbe(app, "错误数", OWNER);
    expect(await check(gone)).toMatchObject({ over: true, woke: expect.stringContaining("不在预查库里") });
    await saveProbe(app, { name: "错误数", description: "查一个服务的错误数", runtime: "node", code: "console.log(1)" }, OWNER);

    const { context } = await saveSituation(app, OWNER, { name: "上线盯盘", note: "盯着上线", rule: { trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, judge: "code", conditions: { field: "message.text", op: "contains", value: "上线" } } });
    const { instance } = await startSituation(app, OWNER, context.id, "项目 A 上线");
    conversation = instance.conversationId;
    ctx = await contextIn(conversation, "r_round");
    const r = await set({ at_most: "7d" });
    expect(r.text).toContain("盯到这一次跟进的窗口结束");
    await finishSituation(app, OWNER, instance.id, "没有异常");
    const n = runs;
    expect(await check(idOf(r.text))).toMatchObject({ over: true, woke: undefined, summary: expect.stringContaining("窗口已结束") });
    expect(runs).toBe(n);
  });

  it("重启以后接着盯：断在检查中间的那次重新查，没恢复的不再叫", async () => {
    errors(3);
    const id = idOf((await set({ every: "10m" })).text);
    errors(60);
    expect(await woke(id)).toBeTruthy();
    // From here on by the real clock, which the worker goes by.
    vi.useRealTimers();
    await run(app.db, "update runs set status = 'running', not_before = ? where id = ?", new Date(Date.now() - 1000).toISOString(), id);
    const { home } = app;
    app.db.close();
    app = await openHome(home);
    try {
      await startWorker(app);
      await vi.waitFor(async () => expect(await getRun(app, id)).toMatchObject({ status: "queued", output: { script: { checks: 3, wakes: 1 } } }), { timeout: 20_000 });
      expect(await threadMessages(app, conversation)).toHaveLength(1);
      errors(2);
      await run(app.db, "update runs set not_before = ? where id = ?", new Date(Date.now() - 1000).toISOString(), id);
      await vi.waitFor(async () => expect(await threadMessages(app, conversation)).toHaveLength(2), { timeout: 20_000 });
      expect((await threadMessages(app, conversation))[1].text).toContain("恢复了");
    } finally { stopWorker(); }
  }, 60_000);
});

describe("量太小不算", () => {
  const enough = { field: "json.requests", op: "gte", value: "200" };

  it("量不够的那次不算满足、不打断连续、也不算恢复，叫醒时写明有几次", async () => {
    errors(0, { requests: 500 });
    const id = idOf((await set({ times: 2, enough })).text);
    const steps: [number, number][] = [[90, 10], [60, 300], [0, 5], [70, 400]];
    let text: string | undefined;
    for (const [n, requests] of steps) { expect(text).toBeUndefined(); errors(n, { requests }); text = await woke(id); }
    expect(text).toContain("查了 5 次");
    expect(text).toContain("其中 2 次量不够，没算（requests 至少 200 才算数）");
    expect(text).toContain("（量不够）");
    errors(0, { requests: 3 });
    expect([await woke(id), await woke(id), await woke(id)]).toEqual([undefined, undefined, undefined]);
    errors(0, { requests: 900 });
    expect(await woke(id)).toBeUndefined();
    expect(await woke(id)).toContain("恢复了");
    expect((await alone())[0].script!.recent.filter((c) => c.thin)).toHaveLength(5);
  });

  it("只等一次的也能用；看不到量算没查成", async () => {
    errors(90, { requests: 4 });
    const r = await set({ enough, keep_watching: undefined });
    expect(r.text).toContain("刚才查了一次，还不用唤醒");
    const id = idOf(r.text);
    errors(90, { requests: 300 });
    expect(await check(id)).toMatchObject({ over: true, woke: expect.stringContaining("其中 1 次量不够") });
    errors(90);
    expect(await set({ enough })).toMatchObject({ isError: true, text: expect.stringContaining("没有条件要看的值") });
  });
});

describe("中途改条件", () => {
  it("同一个脚本和参数再设一次是改原来那条：记录留着，以前的输出不重判，没写的沿用，间隔短了就早点查", async () => {
    errors(30);
    const id = idOf((await set({ every: "30m", at_most: "1d", keep_watching: { again_after: "6h" } })).text);
    const { expiresAt } = (await alone())[0];
    await check(id);
    const n = runs;
    const r = await set({ when: { field: "json.errors", op: "gte", value: "20" }, every: "2m", keep_watching: undefined }, "二十个就查");
    expect(r.text).toContain(`已改原来的唤醒 ${id}，没有另设一个`);
    expect(r.text).toContain("又过了 6 小时");
    expect(runs).toBe(n);
    expect(await threadMessages(app, conversation)).toHaveLength(0);
    expect(await alone()).toMatchObject([{ id, note: "二十个就查", expiresAt, script: { condition: "errors 至少 20", every: "每 2 分钟", checks: 2 } }]);
    const from = Date.now();
    const text = await woke(id);
    expect(Date.now() - from).toBe(2 * MIN);
    expect(text).toContain("满足条件：errors 至少 20");
    expect(text).toContain("二十个就查");
    expect(text).toContain("查了 3 次");
  });

  it("异常还没恢复时改条件，不重新叫；改了“更差”的线，越过新的线才叫", async () => {
    errors(60);
    const id = idOf((await set({ keep_watching: { worse: { field: "json.errors", op: "gte", value: "100" } } })).text);
    errors(150);
    expect(await woke(id)).toContain("errors 至少 100");
    const r = await set({ when: { field: "json.errors", op: "gte", value: "40" }, keep_watching: { worse: { field: "json.errors", op: "gte", value: "300" } } });
    expect(r.text).toContain("开始的异常还没恢复，接着算同一次");
    expect([await woke(id), await woke(id)]).toEqual([undefined, undefined]);
    errors(350);
    expect(await woke(id)).toContain("errors 至少 300");
  });

  it("脚本正在跑的时候改，这一次的结果就按新条件判", async () => {
    errors(3);
    const id = idOf((await set()).text);
    vi.mocked(wakeScripts()!.check).mockImplementationOnce(async () => {
      await set({ when: { field: "json.errors", op: "gte", value: "2" } });
      return { ok: true, output: '{"errors":3}', ms: 1 };
    });
    expect(await woke(id)).toContain("满足条件：errors 至少 2");
    expect((await getRun(app, id)).output.script).toMatchObject({ checks: 2, hits: 1 });
  });

  it("换了参数是新的一条；都只等一次的，各等各的", async () => {
    errors(3);
    const one = idOf((await set({ args: { service: "a" } })).text), two = idOf((await set({ args: { service: "b" } })).text);
    expect(two).not.toBe(one);
    expect((await alone()).map((w) => w.script!.checks)).toEqual([1, 1]);
    const once = { args: { service: "c" }, keep_watching: undefined };
    const a = idOf((await set(once)).text), b = idOf((await set({ ...once, when: { field: "json.errors", op: "lte", value: "0" } })).text);
    expect(b).not.toBe(a);
    // One that waited once is made to go on, instead of a second beside it.
    expect(idOf((await set({ ...once, keep_watching: true, when: undefined })).text)).toBe(a);
    expect(await alone()).toHaveLength(4);
  });
});
