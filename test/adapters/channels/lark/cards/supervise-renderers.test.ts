import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../../helpers.ts";
import { one, run } from "../../../../../src/core/db.ts";
import { createAsk, listAsks } from "../../../../../src/kernel/asks/asks.ts";
import { createRun, setRunOutput } from "../../../../../src/kernel/agent/run/runs.ts";
import { confirmLongTaskBrief, getLongTask, startLongTask } from "../../../../../src/loops/supervise/long-tasks.ts";
import { longTaskCard, supervisorCardInput } from "../../../../../src/loops/supervise/long-task-card.ts";
import { patchSupervisorState } from "../../../../../src/loops/supervise/supervisor.ts";
import { refreshSupervisorCard } from "../../../../../src/loops/supervise/supervisor-report.ts";
import { longTaskNoticeCard, supervisorCard } from "../../../../../src/adapters/channels/lark/cards/renderers/supervise.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { syncModules } from "../../../../../src/kernel/modules/host.ts";
import { beforeLongTaskCard, beforeSupervisorCard } from "./supervise-before.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { vi.useRealTimers(); for (const app of apps.splice(0)) app.db.close(); syncModules({}); setLarkClient(null); });
async function fixture() {
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-13T11:05:00Z"));
  const app = await testApp(); apps.push(app); app.config.webUrl = "https://omem.example.com";
  app.config.agents.profiles.push({ id: "stub", transport: "acp", command: process.execPath, args: ["test/fake-acp-agent.ts"], env: {}, idleTimeoutMs: 60000 });
  const task = await startLongTask(app, { userId: "owner", spaceId: "personal", goal: "核对项目 A", ai: { profile: "stub" } });
  await confirmLongTaskBrief(app, task.id, { doneWhen: ["验收通过"] });
  return { app, task };
}

it.each(["active", "paused", "ended", "done", "stalled", "spent"])("通知卡 %s 与迁移前卡逐字段相等", async state => {
  const { app, task } = await fixture();
  await run(app.db, "update long_tasks set status=?,source_kind='study',source_id=? where id=?", ["stalled", "spent"].includes(state) ? "active" : state, task.itemId, task.id);
  if (state === "stalled") await patchSupervisorState(app, task.id, { stalled: { why: "后端暂时不可用", watch: false } });
  if (state === "spent") {
    await run(app.db, "update long_tasks set budget=json_set(budget,'$.dailyWakes',1) where id=?", task.id);
    const lead = await createRun(app, { userId: "owner", kind: "supervise", title: "核对", input: { longTaskId: task.id } });
    await setRunOutput(app, lead.id, { supervisorReport: {} });
  }
  const n = { title: "项目 A 的进度", body: "**验收进度**\n\n两个入口已核对。", link: `#/items/${task.itemId}`, entityId: task.itemId, runId: null, tone: "warning" as const };
  expect(await longTaskNoticeCard(app, n)).toEqual(await beforeLongTaskCard(app, n));
  expect(await longTaskCard(app, n)).toEqual(await beforeLongTaskCard(app, n));
});

it.each([false, true])("话题卡（自动跟进=%s）各状态及操作后卡面保持一致", async auto => {
  const { app, task } = await fixture();
  for (const status of ["active", "paused", "ended", "done"]) {
    await run(app.db, "update long_tasks set status=?,source_kind=?,source_id=? where id=?", status, auto ? "study" : null, auto ? task.itemId : null, task.id);
    const current = await getLongTask(app, task.id);
    const ask = await createAsk(app, await supervisorCardInput(app, current, "**完整记录**\n\n第一步通过。"));
    expect(await supervisorCard(app, ask, {})).toEqual(await beforeSupervisorCard(app, current, ask.ui!.body!));
    expect(ask.ui?.actions?.length).toBe(["ended", "done"].includes(status) ? 0 : auto ? 6 : 4);
    expect(await listAsks(app, { status: "pending" })).toEqual([]);
  }
});

it("飞书模块关闭，刷新只保存原通知，不建话题提问或请求飞书", async () => {
  const { app, task } = await fixture();
  app.config.modules.disabled = ["lark"]; syncModules(app.config);
  await run(app.db, "update conversations set channel='lark',external_id='oc_example#omt_example',settings=? where id=?", JSON.stringify({ lastMessageId: "om_anchor" }), task.threadId);
  const lead = await createRun(app, { userId: "owner", kind: "supervise", title: "核对", input: { longTaskId: task.id } });
  await setRunOutput(app, lead.id, { supervisorReport: { stage: "核对", status: "on-track", progress: { done: [], doing: [], next: [] }, askOwner: [], goalCheck: [], decisions: [], actions: [] } });
  await patchSupervisorState(app, task.id, { lastReport: lead.id });
  const reply = vi.fn(), patch = vi.fn(); setLarkClient({ im: { message: { reply, patch } } });
  await refreshSupervisorCard(app, task.id);
  expect(reply).not.toHaveBeenCalled(); expect(patch).not.toHaveBeenCalled();
  expect(await one(app.db, "select id from asks where conversation_id=? and json_extract(context,'$.handler')='supervisor'", task.threadId)).toBeUndefined();
});
