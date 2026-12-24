import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import { testApp } from "../../helpers.ts";
import { all, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, personalSpaceId, removeMember } from "../../../src/core/users.ts";
import { collectDue } from "../../../src/context/metrics/collect.ts";
import { defineMetric, getMetric, recordPoints } from "../../../src/context/metrics/metrics.ts";
import { __testHandlers, getRun, runUser, type Run } from "../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";

const apps: ReturnType<typeof testApp>[] = [];
const member = "editor", personal = personalSpaceId(member), space = "shop";

function setup() {
  const app = testApp();
  apps.push(app);
  createUser(app, { id: member, name: "小林" });
  createSpace(app, { id: space, name: "示例商城" });
  addMember(app, space, member, "editor");
  const add = (name: string, userId: string, spaceId?: string) => defineMetric(app, {
    name, spaceId, query: `按日报查${name}`, schedule: "daily", threshold: 0.1, baseline: 10,
  }, { by: "owner", userId });
  const model = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("模型已接到任务"));
  const invoke = (job: Run) => __testHandlers.get("agent")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  return { app, add, model, invoke };
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

it("同一空间两个人的查法各自采集，模型看不到对方的个人空间，变化只提醒采集人", async () => {
  const { app, add, model, invoke } = setup();
  const mine = add("退款笔数", member, space);
  add("订单笔数", "owner", space);
  const ids = await collectDue(app);
  expect(ids).toHaveLength(2);
  const job = getRun(app, ids.find(id => runUser(app, id) === member)!);
  expect(job.input.metricCollect).toEqual([mine.id]);
  expect(job.input.task).not.toContain("订单笔数");
  expect(job.input.spaces).toEqual([space, personal]);
  await expect(invoke(job)).rejects.toThrow("模型已接到任务");
  expect(model.mock.calls[0][1]).toMatchObject({ userId: member, spaceId: space, spaces: [space, personal], readScope: [space, personal] });
  await recordPoints(app, mine.id, [{ value: 23 }]);
  expect(all(app.db, "select user_id from notifications where title like '%退款笔数%'")).toEqual([{ user_id: member }]);
});

it("通过接口改查法只用编辑人的账号，单改阈值不换人，只读成员不能改", async () => {
  const { app, add } = setup();
  const m = add("申请笔数", "owner", space);
  const { startServer } = await import("../../../src/app/http/server.ts");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: "Bearer " + createApiToken(app, member, "测试") };
    const edit = (payload: object) => server.inject({ method: "PUT", url: `/api/metrics/${m.id}`, headers, payload });
    expect((await edit({ threshold: 0.2 })).json()).toMatchObject({ collectorUserId: "owner" });
    expect((await edit({ query: "按周报查看申请笔数" })).json()).toMatchObject({ collectorUserId: member });
    const [id] = await collectDue(app);
    expect(runUser(app, id)).toBe(member);
    addMember(app, space, member, "reader");
    expect((await edit({ query: "改查日报" })).statusCode).toBe(403);
  } finally { await server.close(); }
});

it("缺少账号的旧指标跟随个人空间，旧的本机运行不能接过成员的查法", async () => {
  const { app, add, model, invoke } = setup();
  const mine = add("待处理笔数", member);
  expect(mine.spaceId).toBe(personal);
  run(app.db, "update metrics set settings='{}' where id=?", mine.id);
  const [id] = await collectDue(app);
  const job = getRun(app, id);
  expect(runUser(app, id)).toBe(member);
  expect(job.input.spaces).toEqual([personal]);
  run(app.db, "update runs set user_id='owner' where id=?", id);
  await expect(invoke(job)).rejects.toMatchObject({ status: 403 });
  expect(model).not.toHaveBeenCalled();
});

it("收回项目写权限后不排队、不记录尝试，旧任务也不能继续或转交他人", async () => {
  const { app, add, model, invoke } = setup();
  const m = add("发货笔数", member, space);
  removeMember(app, space, member);
  expect(await collectDue(app)).toEqual([]);
  expect(getMetric(app, m.id)?.lastAttemptAt).toBeUndefined();
  addMember(app, space, member, "editor");
  const [id] = await collectDue(app);
  const job = getRun(app, id);
  removeMember(app, space, member);
  await expect(invoke(job)).rejects.toMatchObject({ status: 403 });
  addMember(app, space, member, "editor");
  defineMetric(app, { id: m.id, name: m.name, query: "改成按周报查" }, { by: "owner", userId: member });
  await expect(invoke(job)).rejects.toMatchObject({ status: 409 });
  defineMetric(app, { id: m.id, name: m.name, query: "按月报查" }, { by: "owner", userId: "owner" });
  await expect(invoke(job)).rejects.toMatchObject({ status: 403 });
  expect(model).not.toHaveBeenCalled();
});
