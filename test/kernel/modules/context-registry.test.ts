import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { ConsumerDeclaration, ContextContribution, ContextDeclaration, Injection, InjectionInput, InjectionPort, InjectionPredicate, LegacyInjection } from "../../../src/kernel/modules/context-types.ts";
import type { ModuleManifest } from "../../../src/kernel/modules/manifest.ts";
import {
  clearContextRegistryForTests, contextConsumer, contextConsumers, contextDeclaration, contextDeclarations,
  contextInjection, contextKindsForTool, contextPredicate, registerConsumers, registerContext,
  registerContextInjection, registerContextPredicate, validateContextRegistry,
} from "../../../src/kernel/modules/context-registry.ts";

function kind(id: string, extra: Partial<ContextDeclaration> = {}): ContextDeclaration {
  return {
    id, label: id, switchable: true, scopes: ["space"], storage: { tables: ["sample_entries"] },
    read: { tools: ["sample_read"], search: true, injections: [] }, write: { tools: ["sample_write"] },
    origin: { refs: ["sample:1"], reader: "sampleReader" }, version: ["latest"],
    maintenance: [], promotion: [], ...extra,
  };
}

function consumer(id: string): ConsumerDeclaration {
  return {
    id, roles: ["sample-editor"], runs: ["sample-check"],
    reads: [{ kind: "sample.shared", required: true }],
    writes: [{ kind: "sample.shared", required: false }],
  };
}

let restore: () => void;
beforeEach(() => { restore = clearContextRegistryForTests(); });
afterEach(() => { restore(); });

describe("context 登记与查询", () => {
  it("新声明显式使用多槽类型，旧声明默认单槽类型且依赖校验行为不变", () => {
    expectTypeOf<ContextDeclaration["read"]["injections"][number]>().toEqualTypeOf<LegacyInjection>();
    const injection: Injection = {
      id: "sample.block", slots: ["task", "turn"],
      inputs: { task: "SampleTaskInput", turn: "SampleTurnInput" }, order: 10,
    };
    const declaration: ContextDeclaration<Injection> = {
      ...kind("sample.new"), read: { search: false, injections: [injection] },
    };
    registerContext("sample-core", [declaration, kind("sample.old", {
      read: { search: false, injections: [{ id: "sample.legacy", slot: "cold", order: 20 }] },
    })]);
    expect(contextDeclaration("sample.new")?.declaration.read.injections).toEqual([injection]);
    expect(contextDeclaration("sample.old")?.declaration.read.injections).toEqual([{ id: "sample.legacy", slot: "cold", order: 20 }]);
    expect(validateContextRegistry).not.toThrow();
  });

  it("登记开放种类和消费者，查询保留提供方与读写关系", () => {
    const declaration = kind("custom:entry/v1");
    const reader = consumer("sample-reader");
    registerContext("sample-core", [declaration]);
    registerConsumers("sample-loop", [reader]);
    expect(contextDeclarations()).toEqual([{ owner: "sample-core", declaration }]);
    expect(contextDeclaration(declaration.id)).toEqual({ owner: "sample-core", declaration });
    expect(contextConsumers()).toEqual([{ owner: "sample-loop", consumer: reader }]);
    expect(contextConsumer(reader.id)).toEqual({ owner: "sample-loop", consumer: reader });
    expect(contextConsumer(reader.id)?.consumer.reads).toEqual(reader.reads);
    expect(contextConsumer(reader.id)?.consumer.writes).toEqual(reader.writes);
    expect(contextDeclaration("missing")).toBeUndefined();
    expect(contextConsumer("missing")).toBeUndefined();
    expect(contextKindsForTool("missing")).toEqual([]);
  });

  it.each(["sample-core", "sample-other"])("跨批次重复种类被拒（提供方 %s）", owner => {
    registerContext("sample-core", [kind("sample.shared")]);
    expect(() => registerContext(owner, [kind("sample.new"), kind("sample.shared")])).toThrow(/sample.shared.*两次/);
    expect(contextDeclarations()).toHaveLength(1);
    expect(contextDeclaration("sample.new")).toBeUndefined();
  });

  it("同批重复种类被拒，登记表和工具索引保持原状", () => {
    expect(() => registerContext("sample-core", [kind("sample.shared"), kind("sample.shared")])).toThrow(/两次/);
    expect(contextDeclarations()).toEqual([]);
    expect(contextKindsForTool("sample_read")).toEqual([]);
  });

  it("两个提供方的消费者可以共享同一种类", () => {
    registerContext("sample-core", [kind("sample.shared")]);
    registerConsumers("sample-first", [consumer("first")]);
    registerConsumers("sample-second", [consumer("second")]);
    expect(contextConsumers().map(entry => entry.owner)).toEqual(["sample-first", "sample-second"]);
    expect(contextConsumer("first")?.consumer.reads).toEqual(contextConsumer("second")?.consumer.reads);
    expect(validateContextRegistry).not.toThrow();
  });

  it("消费者重复被拒，原读写声明保留", () => {
    registerConsumers("sample-first", [consumer("first")]);
    expect(() => registerConsumers("sample-second", [consumer("second"), consumer("first")])).toThrow(/first.*两次/);
    expect(contextConsumers()).toEqual([{ owner: "sample-first", consumer: consumer("first") }]);
    expect(() => registerConsumers("sample-second", [consumer("second"), consumer("second")])).toThrow(/second.*两次/);
    expect(contextConsumer("second")).toBeUndefined();
  });

  it("同一读工具聚合两个种类，重复工具名只保留一次", () => {
    registerContext("sample-first", [kind("sample.one", {
      read: { tools: ["sample_read", "sample_read"], search: true, injections: [] },
    })]);
    registerContext("sample-second", [kind("sample.two")]);
    expect(contextKindsForTool("sample_read")).toEqual(["sample.one", "sample.two"]);
    expect(contextKindsForTool("sample_read", "read")).toEqual(["sample.one", "sample.two"]);
    expect(contextKindsForTool("sample_read", "write")).toEqual([]);
    expect(validateContextRegistry).not.toThrow();
  });

  it("读写共用工具按访问方式查询，聚合结果去重", () => {
    registerContext("sample-core", [kind("sample.one", {
      read: { tools: ["sample_both"], search: false, injections: [] },
      write: { tools: ["sample_both"] },
    }), kind("sample.two", {
      read: { search: false, injections: [] }, write: { tools: ["sample_both"] },
    })]);
    expect(contextKindsForTool("sample_both", "read")).toEqual(["sample.one"]);
    expect(contextKindsForTool("sample_both", "write")).toEqual(["sample.one", "sample.two"]);
    expect(contextKindsForTool("sample_both")).toEqual(["sample.one", "sample.two"]);
  });

  it("模块清单接受只读贡献和旧名字接管字段", () => {
    const contribution = {
      context: [kind("sample.shared")], consumers: [consumer("first")],
    } as const satisfies ContextContribution;
    const manifest = {
      id: "sample", label: "示例模块", ...contribution,
      adopts: { roles: ["legacy-editor"], runKinds: ["legacy-check"], schedules: ["legacy-daily"] },
    } as const satisfies ModuleManifest;
    registerContext(manifest.id, manifest.context);
    registerConsumers(manifest.id, manifest.consumers);
    expect(contextDeclaration("sample.shared")?.owner).toBe("sample");
    expect(contextConsumer("first")?.owner).toBe("sample");
  });
});

describe("context 依赖校验", () => {
  it("空表可校验，硬依赖允许晚于使用方登记", () => {
    expect(validateContextRegistry).not.toThrow();
    registerContext("sample-first", [kind("sample.dependent", { requires: ["sample.base"] })]);
    registerContext("sample-second", [kind("sample.base")]);
    expect(validateContextRegistry).not.toThrow();
    expect(validateContextRegistry).not.toThrow();
  });

  it("未知硬依赖在校验时被拒，补齐后可重新校验", () => {
    expect(() => registerContext("sample-first", [kind("sample.dependent", { requires: ["sample.base"] })])).not.toThrow();
    expect(validateContextRegistry).toThrow(/sample.dependent.*sample.base.*不存在/);
    registerContext("sample-second", [kind("sample.base")]);
    expect(validateContextRegistry).not.toThrow();
  });

  it.each([
    [kind("sample.one", { requires: ["sample.one"] })],
    [kind("sample.one", { requires: ["sample.two"] }), kind("sample.two", { requires: ["sample.three"] }), kind("sample.three", { requires: ["sample.one"] })],
  ])("自环与多种类环在校验时被拒（%#）", (...declarations) => {
    expect(() => registerContext("sample-core", declarations)).not.toThrow();
    expect(validateContextRegistry).toThrow(/依赖成环.*sample.one.*sample.one/);
  });

  it("菱形依赖的共享节点不算成环", () => {
    registerContext("sample-core", [
      kind("sample.top", { requires: ["sample.left", "sample.right"] }),
      kind("sample.left", { requires: ["sample.base"] }), kind("sample.right", { requires: ["sample.base"] }), kind("sample.base"),
    ]);
    expect(validateContextRegistry).not.toThrow();
  });
});

describe("context 绑定与测试隔离", () => {
  it("同 ID 不同槽分别绑定 renderer 和 predicate，专有 payload 类型各自保留", () => {
    type TaskInput = InjectionInput<"task"> & { title: string };
    type TurnInput = InjectionInput<"turn"> & { seen: ReadonlySet<string> };
    const task: InjectionPort<TaskInput> = { mode: "async", render: vi.fn(async input => input.title) };
    const turn: InjectionPort<TurnInput> = { mode: "sync", render: vi.fn(input => String(input.seen.size)) };
    const taskPredicate: InjectionPredicate<TaskInput> = vi.fn(input => !!input.title);
    const turnPredicate: InjectionPredicate<TurnInput> = vi.fn(input => !input.seen.size);
    registerContextInjection("sample-first", "sample.block", "task", "SampleTaskInput", task);
    registerContextInjection("sample-second", "sample.block", "turn", "SampleTurnInput", turn);
    registerContextPredicate("sample-first", "sample.condition", "task", "SampleTaskInput", taskPredicate);
    registerContextPredicate("sample-second", "sample.condition", "turn", "SampleTurnInput", turnPredicate);
    expect(contextInjection("sample.block", "task")).toEqual({ owner: "sample-first", inputName: "SampleTaskInput", value: task });
    expect(contextInjection("sample.block", "turn")).toEqual({ owner: "sample-second", inputName: "SampleTurnInput", value: turn });
    expect(contextPredicate("sample.condition", "task")?.value).toBe(taskPredicate);
    expect(contextPredicate("sample.condition", "turn")?.value).toBe(turnPredicate);
    expect(contextInjection("sample.block", "cold")).toBeUndefined();
    expect(contextPredicate("sample.condition", "cold")).toBeUndefined();
    expectTypeOf(contextInjection<"task", TaskInput>("sample.block", "task")!.value.render).parameter(0).toEqualTypeOf<TaskInput>();
    expectTypeOf(contextPredicate<"turn", TurnInput>("sample.condition", "turn")!.value).parameter(0).toEqualTypeOf<TurnInput>();
    for (const fn of [task.render, turn.render, taskPredicate, turnPredicate]) expect(fn).not.toHaveBeenCalled();
  });

  it.each(["environment", "cold"] as const)("%s 槽在类型和登记时拒绝 async 端口", slot => {
    const async: InjectionPort<InjectionInput<"task">> = { mode: "async", render: async () => "示例内容" };
    // @ts-expect-error 同步槽不接受异步端口；同时模拟非类型化调用验证登记边界。
    expect(() => registerContextInjection("sample-core", "sample.block", slot, "SampleInput", async)).toThrow(new RegExp(`sample.block.*${slot}.*同步.*async`));
    expect(contextInjection("sample.block", slot)).toBeUndefined();
    registerContextInjection("sample-core", "sample.block", slot, "SampleInput", { mode: "sync", render: () => "示例内容" });
    expect(contextInjection("sample.block", slot)?.value.mode).toBe("sync");
  });

  it("同步和异步端口分别声明，只登记不调用端口或 predicate", () => {
    expectTypeOf<InjectionPort<InjectionInput<"environment">>["mode"]>().toEqualTypeOf<"sync">();
    expectTypeOf<InjectionPort<InjectionInput<"cold">>["render"]>().returns.toEqualTypeOf<string>();
    expectTypeOf<InjectionPort<InjectionInput<"task">>["mode"]>().toEqualTypeOf<"sync" | "async">();
    expectTypeOf<InjectionPort<InjectionInput<"turn">>["render"]>().returns.toEqualTypeOf<string | Promise<string>>();
    expectTypeOf<() => Promise<string>>().not.toMatchTypeOf<InjectionPort<InjectionInput<"environment">>["render"]>();
    expectTypeOf<() => Promise<string>>().not.toMatchTypeOf<InjectionPort<InjectionInput<"cold">>["render"]>();
    type SampleInput = InjectionInput<"task"> & { title: string };
    expectTypeOf<InjectionPort<SampleInput>["render"]>().parameter(0).toEqualTypeOf<SampleInput>();
    expectTypeOf<InjectionPredicate<SampleInput>>().parameter(0).toEqualTypeOf<SampleInput>();
    const sync: InjectionPort<InjectionInput<"environment">> = { mode: "sync", render: vi.fn(() => "示例同步内容") };
    const async: InjectionPort<InjectionInput<"task">> = { mode: "async", render: vi.fn(async () => "示例异步内容") };
    const predicate = vi.fn(() => false);
    registerContextInjection("sample-core", "sample.sync", "environment", "SampleEnvironmentInput", sync);
    registerContextInjection("sample-core", "sample.async", "task", "SampleTaskInput", async);
    registerContextPredicate("sample-core", "sample.condition", "task", "SampleTaskInput", predicate);
    expect(contextInjection("sample.sync", "environment")).toEqual({ owner: "sample-core", inputName: "SampleEnvironmentInput", value: sync });
    expect(contextInjection("sample.async", "task")).toEqual({ owner: "sample-core", inputName: "SampleTaskInput", value: async });
    expect(contextPredicate("sample.condition", "task")).toEqual({ owner: "sample-core", inputName: "SampleTaskInput", value: predicate });
    expect(contextInjection("missing", "task")).toBeUndefined();
    expect(contextPredicate("missing", "task")).toBeUndefined();
    validateContextRegistry();
    expect(sync.render).not.toHaveBeenCalled();
    expect(async.render).not.toHaveBeenCalled();
    expect(predicate).not.toHaveBeenCalled();
  });

  it.each(["sample-core", "sample-other"])("重复端口和 predicate 绑定被拒（提供方 %s）", owner => {
    const port = { mode: "sync" as const, render: () => "示例内容" };
    const predicate = () => true;
    registerContextInjection("sample-core", "sample.shared", "task", "SampleTaskInput", port);
    registerContextPredicate("sample-core", "sample.shared", "task", "SampleTaskInput", predicate);
    expect(() => registerContextInjection(owner, "sample.shared", "task", "SampleTaskInput", { mode: "async", render: async () => "其他内容" })).toThrow(/sample.shared.*两次/);
    expect(() => registerContextPredicate(owner, "sample.shared", "task", "SampleTaskInput", () => false)).toThrow(/sample.shared.*两次/);
    expect(contextInjection("sample.shared", "task")).toEqual({ owner: "sample-core", inputName: "SampleTaskInput", value: port });
    expect(contextPredicate("sample.shared", "task")).toEqual({ owner: "sample-core", inputName: "SampleTaskInput", value: predicate });
  });

  it("清空全部登记后重登结果一致，恢复口找回原表", () => {
    const port = { mode: "sync" as const, render: vi.fn(() => "示例内容") };
    const predicate = vi.fn(() => true);
    const register = () => {
      registerContext("sample-core", [kind("sample.shared")]);
      registerConsumers("sample-loop", [consumer("first")]);
      registerContextInjection("sample-core", "sample.block", "task", "SampleTaskInput", port);
      registerContextPredicate("sample-core", "sample.condition", "task", "SampleTaskInput", predicate);
    };
    register();
    const previous = contextDeclarations();
    const previousConsumers = contextConsumers();
    const restorePrevious = clearContextRegistryForTests();
    try {
      expect(contextDeclarations()).toEqual([]);
      expect(contextConsumers()).toEqual([]);
      expect(contextKindsForTool("sample_read")).toEqual([]);
      expect(contextKindsForTool("sample_write")).toEqual([]);
      expect(contextInjection("sample.block", "task")).toBeUndefined();
      expect(contextPredicate("sample.condition", "task")).toBeUndefined();
      register();
      expect(contextDeclarations()).toEqual(previous);
      expect(contextConsumers()).toEqual(previousConsumers);
      expect(contextKindsForTool("sample_read")).toEqual(["sample.shared"]);
      expect(contextInjection("sample.block", "task")?.value).toBe(port);
      expect(contextPredicate("sample.condition", "task")?.value).toBe(predicate);
      expect(validateContextRegistry).not.toThrow();
      registerContext("sample-core", [kind("sample.temporary")]);
    } finally { restorePrevious(); }
    expect(contextDeclarations()).toEqual(previous);
    expect(contextConsumers()).toEqual(previousConsumers);
    expect(contextKindsForTool("sample_read")).toEqual(["sample.shared"]);
    expect(contextInjection("sample.block", "task")?.value).toBe(port);
    expect(contextPredicate("sample.condition", "task")?.value).toBe(predicate);
  });
});

it.each(["context-types.ts", "context-registry.ts"])("%s 能作为原生 Node 独立入口加载", file => {
  expect(execFileSync(process.execPath, ["--input-type=module", "-e", `await import('./src/kernel/modules/${file}'); console.log('loaded')`], {
    encoding: "utf8", windowsHide: true,
  }).trim()).toBe("loaded");
});
