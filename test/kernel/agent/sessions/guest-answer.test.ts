import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { saveAgentSpec, requireGuestSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { createRun, getRun, type RunContext } from "../../../../src/kernel/agent/run/runs.ts";
import type { AgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { answerGuest, factsOf } from "../../../../src/kernel/agent/session/guest-answer.ts";
import { takeSteering } from "../../../../src/loops/chat/steer.ts";
import { testApp, until } from "../../../helpers.ts";

type Call = runner.RoleRunInput & { spec: AgentSpec; end: (text: string, more?: object) => void; fail: (message: string) => void };
let app: App, calls: Call[], ctx: RunContext, events: { type: string; data: any }[], stop: AbortController;
const MINUTE = 60_000;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: new Date("2026-12-01T02:00:00Z") });
  app = await testApp();
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  calls = [];
  events = [];
  stop = new AbortController();
  vi.spyOn(runner, "runRole").mockImplementation((_app, input) => new Promise((resolve, reject) => {
    input.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    calls.push({ ...input as Call, fail: (message) => reject(new Error(message)),
      end: (text, more) => resolve({ text, stopReason: "end_turn", agent: "fake", sessionId: `s-${input.hostSlot ?? "main"}`, profileId: "fake", ai: { profile: "fake" }, ...more } as never) });
  }));
});
afterEach(async () => { stop.abort(); vi.restoreAllMocks(); vi.useRealTimers(); app.db.close(); await new Promise<void>(r => setImmediate(r)); });

const flush = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); };
async function ask(lookup?: object, onFacts = vi.fn()) {
  saveAgentSpec(app, { name: "duty", description: "答疑助手", prompt: "回答值班问题。", tools: ["search", "run_protected_command"], space: "team",
    guest: { minutes: 10, ...(lookup ? { lookup } : {}) } as never }, "user");
  const { id } = await createRun(app, { kind: "guest", userId: "owner", spaceId: "team", title: "问题", input: {} });
  ctx = { app, run: await getRun(app, id), signal: stop.signal, event: (type, data) => void events.push({ type, data }), output: () => {} };
  const spec = requireGuestSpec(app, "duty");
  const done = answerGuest(ctx, { role: "guest", spec, spaceId: "team", runId: id, task: "导出失败，编号 1001", persistSession: true, onEvent: (e) => void events.push({ type: e.type, data: e }) }, onFacts);
  done.catch((e) => { events.push({ type: "failed", data: { text: String(e?.stack ?? e) } }); });
  return { id, done, onFacts };
}
const status = () => events.filter(e => e.type === "status").map(e => e.data.text).join("\n");

it("只发列成条的数据；没查到时解释的话不发出去", () => {
  expect(factsOf("没有查到。")).toBe("");
  expect(factsOf("消息里没有新的编号，只是在追问流程。回一行即可。\n\n没有查到")).toBe("");
  expect(factsOf("- 编号 1001：配额 0\n- 最近 7 天没有导出记录\n")).toBe("- 编号 1001：配额 0\n- 最近 7 天没有导出记录");
  expect(factsOf("查到的情况如下：\n\n- 编号 1001：配额 0\n  - 12 月 1 日用完\n\n要往下查得先有主体名。")).toBe("- 编号 1001：配额 0\n  - 12 月 1 日用完");
  expect(factsOf("无需更新。\n\n这条新消息没有新的编号，归值班的人答复。")).toBe("");
  expect(factsOf("没有查到：消息里没有编号。\n\n对照以前的案例，多半是配额用完了。")).toBe("");
  expect(factsOf("没有查到编号 1001 的导出记录，配额是 0")).toBe("没有查到编号 1001 的导出记录，配额是 0");
});

it("查数的和主的同时开始：查到的先交出去，再递给正在排查的那个，最后只发一条答复", async () => {
  const { id, done, onFacts } = await ask({ task: "按编号查配额和最近一次导出", minutes: 3 });
  await flush();
  expect(events.filter(e => e.type === "failed")).toEqual([]);
  expect(calls).toHaveLength(2);
  const [side, main] = [calls.find(c => c.aside)!, calls.find(c => !c.aside)!];
  expect(side.spec).toMatchObject({ name: "duty", tools: ["run_protected_command"], skills: [] });
  expect(side.spec.prompt).toContain("按编号查配额和最近一次导出");
  expect(side.task).toBe("导出失败，编号 1001");
  expect(main.task).toContain("这些你不用再查");
  side.onEvent!({ type: "status", text: "在查" });
  expect(events.at(-1)!.data).toMatchObject({ text: "在查", phase: "lookup" });
  side.end("编号 1001：配额 0，12 月 1 日 9:58 导出失败");
  await flush();
  expect(onFacts).toHaveBeenCalledExactlyOnceWith("编号 1001：配额 0，12 月 1 日 9:58 导出失败");
  expect(await takeSteering(app, id)).toContain("配额 0");
  main.end("配额用完了，找小王加。");
  expect(await done).toMatchObject({ answer: "配额用完了，找小王加。", facts: expect.stringContaining("配额 0") });
  expect(events.filter(e => e.type === "failed")).toEqual([]);
  expect(calls).toHaveLength(2);
});

it("答复先写好时，查到的数在同一个会话里对一遍：不影响就不改，有出入就用新的", async () => {
  for (const [next, answer] of [["不用改。", "可能是网络问题。"], ["配额用完了。", "配额用完了。"]]) {
    calls = [];
    const { done, onFacts } = await ask({ task: "查配额" });
    await flush();
    calls.find(c => !c.aside)!.end("可能是网络问题。");
    await flush();
    calls.find(c => c.aside)!.end("配额 0");
    await flush();
    expect(calls[2]).toMatchObject({ resumeSessionId: "s-main", profileId: "fake" });
    expect(calls[2].task).toContain("配额 0");
    calls[2].end(next);
    expect((await done).answer).toBe(answer);
    expect(onFacts).not.toHaveBeenCalled();
  }
});

it("答复写好了，查数的再等一分钟就不等了", async () => {
  const { done } = await ask({ task: "查配额" });
  await flush();
  calls.find(c => !c.aside)!.end("配额用完了。");
  await flush(MINUTE + 10);
  expect((await done).answer).toBe("配额用完了。");
  expect(status()).not.toContain("没有查成");
});

it("快到时间先提醒，到点就停下，在同一个会话里按已经查到的写", async () => {
  const { id, done } = await ask({ task: "查配额" });
  await flush();
  calls.find(c => c.aside)!.end("配额 0");
  const main = calls.find(c => !c.aside)!;
  main.onEvent!({ type: "session", sessionId: "s-9", resumed: false });
  await flush(8 * MINUTE + 10);
  expect(await takeSteering(app, id)).toMatch(/配额 0[\s\S]*两分钟/);
  await flush(2 * MINUTE);
  expect(main.signal!.aborted).toBe(true);
  await until(() => calls[2]);
  expect(calls[2]).toMatchObject({ resumeSessionId: "s-9" });
  expect(calls[2].task).toMatch(/时间到了[\s\S]*编号 1001[\s\S]*配额 0/);
  calls[2].end("配额是 0，原因还没查清，找小王看。");
  expect((await done).answer).toBe("配额是 0，原因还没查清，找小王看。");
});

it("查数的没查到或没查成都不发东西，主的照常答；主的失败时它也停", async () => {
  const nothing = await ask({ task: "查配额" });
  await flush();
  calls.find(c => c.aside)!.end("没有查到。");
  await flush();
  expect(await takeSteering(app, nothing.id)).toContain("自己查");
  calls.find(c => !c.aside)!.end("要补编号。");
  expect(await nothing.done).toEqual(expect.not.objectContaining({ facts: expect.anything() }));
  expect(nothing.onFacts).not.toHaveBeenCalled();
  calls = [];
  const broken = await ask({ task: "查配额" });
  await flush();
  calls.find(c => c.aside)!.fail("没有额度");
  await flush();
  expect(status()).toContain("查数的助手没有查成：没有额度");
  calls.find(c => !c.aside)!.end("要补编号。");
  expect((await broken.done).answer).toBe("要补编号。");
  calls = [];
  const failed = await ask({ task: "查配额" });
  await flush();
  calls.find(c => !c.aside)!.fail("后端坏了");
  await expect(failed.done).rejects.toThrow("后端坏了");
  expect(calls.find(c => c.aside)!.signal!.aborted).toBe(true);
});

it("没设小助手的档案只有主的一个", async () => {
  const { done } = await ask();
  await flush();
  expect(calls).toHaveLength(1);
  expect(calls[0].task).toBe("导出失败，编号 1001");
  calls[0].end("配额用完了。");
  expect((await done).answer).toBe("配额用完了。");
});
