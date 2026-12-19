import { afterEach, expect, it } from "vitest";
import { configSchema, roleNames } from "../../../../src/core/config.ts";
import { enabledModules, modelTask, modules, syncModules } from "../../../../src/kernel/modules/host.ts";

afterEach(() => { syncModules({}); });

it("关闭全部模块后仍能按发送标识查到每个模块的历史任务", () => {
  const all = modules();
  const tasks = all.flatMap(m => m.modelTasks?.(roleNames) ?? []);
  syncModules({ modules: { disabled: all.map(m => m.id) } });
  expect(enabledModules()).toEqual([]);
  for (const task of tasks) expect(modelTask(task.id)).toEqual(task);
  expect(modelTask("heartbeat:heartbeat")?.onNoJudge).toBe("hold");
  expect(modelTask("unknown")).toBeUndefined();
});

it("启动时拒绝和已关闭模块重复的任务标识", () => {
  const copy = { id: "sample", label: "示例", modelTasks: () => [{ id: "triage", label: "重复分诊" }] };
  expect(() => syncModules({ modules: { disabled: ["mentions"] } }, [...modules(), copy])).toThrow(/triage.*登记了两次/);
});

it("实例设置只接受有轻判的任务和规定的处理方式", () => {
  const parse = (id: string, onNoJudge: string) =>
    configSchema.safeParse({ ai: { decision: { tasks: { [id]: { onNoJudge } } } } });
  expect(parse("heartbeat:heartbeat", "run").data?.ai.decision.tasks).toEqual({ "heartbeat:heartbeat": { onNoJudge: "run" } });
  expect(parse("triage", "skip").success).toBe(true);
  expect(parse("triage", "wait").success).toBe(false);
  expect(parse("ingest:ingest", "hold").success).toBe(false);
  expect(parse("unknown", "run").success).toBe(false);
});
