import { afterEach, expect, it, vi } from "vitest";
import { callTool } from "../../../../src/agents/tools.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace, relateSpaces } from "../../../../src/core/spaces.ts";
import { getSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { scheduleIngest, foldQueuedIngest } from "../../../../src/kernel/agent/jobs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, addRunEvent, getRun, listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { openHome, testApp } from "../../../helpers.ts";
import type { App } from "../../../../src/core/app.ts";

const apps: App[] = [];
const setup = () => { const app = testApp(); apps.push(app); return app; };
afterEach(() => { vi.restoreAllMocks(); for (const app of apps.splice(0)) if (app.db.isOpen) app.db.close(); });
const fixture = (app: App, n = 1, text = "第一行\n第二行\n第三行") => upsertSource(app, {
  spaceId: "personal", kind: "doc", uri: `doc:test:${n}`, title: `测试材料 ${n}`, text,
}).id;
const enqueue = (app: App, ids: string[], note = "捕获测试材料", opts = {}) =>
  scheduleIngest(app, "personal", ids, note, opts)!.id;
function agent(app: App, opts: { stop?: string; partial?: boolean; failed?: boolean; recovered?: boolean; noQuiet?: boolean; mutate?: string } = {}) {
  return vi.spyOn(runner, "runRole").mockImplementation(async (_, req) => {
    const ids = [...req.task.matchAll(/^\- 材料 (\w+)：/gm)].map(m => m[1]);
    const ctx = { app, userId: "owner", spaceId: "personal", spaces: ["personal"], tools: null, role: "ingest", actor: "agent" as const, runId: req.runId! };
    for (const id of ids) {
      expect((await callTool(ctx, "read_source", { source: id, from: 1, to: 1 })).isError).toBe(false);
      if (!opts.partial)
        expect((await callTool(ctx, "read_source", { source: id, from: 2, to: 3 })).isError).toBe(false);
    }
    if (opts.failed) expect((await callTool(ctx, "read_source", {})).isError).toBe(true);
    if (opts.mutate) fixture(app, Number(opts.mutate), "不同正文\n即使行数一样\n不是旧版本");
    if (opts.recovered) req.onEvent?.({ type: "status", text: "后端故障后按完成返回", recoveredError: true });
    if (!opts.noQuiet) expect((await callTool(ctx, "stay_quiet", { reason: "没有新信息" })).isError).toBe(false);
    return { stopReason: opts.stop ?? "end_turn", text: "处理结束", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
  });
}
async function start(app: App, id: string, after = "done") {
  run(app.db, "update runs set status='running' where id=?", id);
  const handler = __testHandlers.get("ingest")!;
  const result = await handler({ app, run: getRun(app, id), signal: new AbortController().signal,
    event: (type: string, data: unknown) => addRunEvent(app, id, type, data), output() {} } as never);
  run(app.db, "update runs set status=?,finished_at=? where id=?", after, new Date().toISOString(), id);
  return result;
}

it("同一版本的重收批次与新材料混在一起，已全读的不会发给助手；重启后整批已覆盖则不启动", async () => {
  let app = setup();
  const old = fixture(app), fresh = fixture(app, 2);
  const first = enqueue(app, [old]);
  run(app.db, "update runs set status='running' where id=?", first);
  const queued = enqueue(app, [old, fresh]);
  const a = agent(app);
  await start(app, first);
  expect(await start(app, queued)).toMatchObject({ covered: 1 });
  expect(a).toHaveBeenCalledTimes(2);
  expect(a.mock.calls[1][1].task).toContain(fresh);
  expect(a.mock.calls[1][1].task).not.toContain(old);
  a.mockRestore();
  const home = app.home;
  app.db.close();
  app = openHome(home);
  apps.push(app);
  const next = agent(app);
  expect(await start(app, enqueue(app, [old, fresh]))).toMatchObject({ quiet: true, covered: 2 });
  expect(next).not.toHaveBeenCalled();
});

it.each([
  ["只读第一行", { partial: true }, "done"], ["停止原因截断", { stop: "max_tokens" }, "done"],
  ["任意实际工具报错", { failed: true }, "done"], ["后端故障容错", { recovered: true }, "done"],
  ["没有明确结案", { noQuiet: true }, "done"], ["未成功结束的运行", {}, "failed"],
  ["运行中改版", { mutate: "1" }, "done"],
] as const)("%s 不跳过后续批次", async (_label, opts, status) => {
  const app = setup(), id = fixture(app);
  const a = agent(app, opts);
  await start(app, enqueue(app, [id]), status);
  a.mockClear();
  await start(app, enqueue(app, [id]));
  expect(a).toHaveBeenCalledTimes(1);
});

it("没有把重启后的同一 run ID 过去工具读取算作本轮覆盖", async () => {
  const app = setup(), id = fixture(app);
  const first = enqueue(app, [id]), before = agent(app, { stop: "max_tokens" });
  await start(app, first, "queued");
  before.mockRestore();
  const retry = agent(app, { partial: true });
  await start(app, first);
  await start(app, enqueue(app, [id]));
  expect(retry).toHaveBeenCalledTimes(2);
});

it("正文改版、来历变化、读取范围扩大和主动强制均照常读", async () => {
  const app = setup(), id = fixture(app);
  const a = agent(app);
  await start(app, enqueue(app, [id]));
  const initial = getSource(app, id).hash;
  fixture(app, 1, "第一行\n第二行改了\n第三行");
  expect(getSource(app, id).hash).not.toBe(initial);
  await start(app, enqueue(app, [id]));
  await start(app, enqueue(app, [id], "新的捕获来历"));
  createSpace(app, { id: "related", name: "不同可读上下文" });
  relateSpaces(app, "personal", "related", { origin: "owner" });
  await start(app, enqueue(app, [id], "新的捕获来历"));
  await start(app, enqueue(app, [id], "新的捕获来历", { force: true }));
  expect(a).toHaveBeenCalledTimes(5);
});

it("自动重收与已排队手动重读合批，不抹掉重读要求", async () => {
  const app = setup(), id = fixture(app);
  const a = agent(app);
  await start(app, enqueue(app, [id]));
  const maybeRepeat = enqueue(app, [id]);
  run(app.db, "update runs set status='running' where id=?", maybeRepeat);
  enqueue(app, [id], "捕获测试材料", { force: true });
  run(app.db, "update runs set status='queued' where id=?", maybeRepeat);
  foldQueuedIngest(app);
  const [waiting] = listRuns(app, { kind: "ingest", status: "queued" });
  expect(waiting.input.freshOnly).toBeUndefined();
  await start(app, waiting.id);
  expect(a).toHaveBeenCalledTimes(2);
});

it("一天前的回执过期：同一版不永久排除", async () => {
  const app = setup(), id = fixture(app), a = agent(app);
  const first = enqueue(app, [id]);
  await start(app, first);
  run(app.db, "update runs set finished_at=? where id=?", new Date(Date.now() - 25 * 3600_000).toISOString(), first);
  await start(app, enqueue(app, [id]));
  expect(a).toHaveBeenCalledTimes(2);
});
