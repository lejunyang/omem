import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { ConsumerDeclaration, ContextContribution, ContextDeclaration, Injection, InjectionInput, InjectionPort, InjectionPredicate, Slot } from "../../../src/kernel/modules/context-types.ts";
import type { ModuleManifest } from "../../../src/kernel/modules/manifest.ts";
import {
  clearContextRegistryForTests, contextConsumer, contextConsumers, contextDeclaration, contextDeclarations,
  contextInjection, contextKindsForTool, contextPredicate, registerConsumers, registerContext,
  registerContextInjection, registerContextPredicate, registerObjectReader, sealContextBindings, validateContextRegistry,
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
  it("声明只使用按槽注入类型，依赖校验行为不变", () => {
    expectTypeOf<ContextDeclaration["read"]["injections"][number]>().toEqualTypeOf<Injection>();
    const injection: Injection = {
      id: "sample.block", slots: ["task", "turn"],
      inputs: { task: "SampleTaskInput", turn: "SampleTurnInput" }, order: 10,
    };
    const declaration: ContextDeclaration = {
      ...kind("sample.new"), read: { search: false, injections: [injection] },
    };
    registerContext("sample-core", [declaration]);
    expect(contextDeclaration("sample.new")?.declaration.read.injections).toEqual([injection]);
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

describe("context 模块消费者同步（独立进程）", () => {
  function native(code: string): string {
    return execFileSync(process.execPath, ["--input-type=module", "-e", code], {
      encoding: "utf8", windowsHide: true, timeout: 30000,
    }).trim();
  }

  const core = consumer("sample.core");
  const modules: readonly ModuleManifest[] = [
    { id: "sample-design", label: "示例设计", consumers: [consumer("sample.design")] },
    { id: "sample-mock", label: "示例 Mock", consumers: [consumer("sample.mock")] },
  ];
  const setup = `
    import assert from 'node:assert/strict';
    const sync = await import('./src/kernel/modules/sync.ts');
    const modules = ${JSON.stringify(modules)};
    const core = ${JSON.stringify(core)};
  `;

  it.each([false, true])("登记表在宿主就绪之前/之后加载都立即同步（先就绪 %s）", readyFirst => {
    const injection: Injection = {
      id: "sample.block", slots: ["environment"], inputs: { environment: "SampleInput" },
      condition: { predicate: "sample.condition" }, order: 10,
    };
    const declaration = kind("sample.shared", { read: { search: false, injections: [injection] } });
    expect(native(`${setup}
      ${readyFirst ? "sync.hostReady(modules, () => modules);" : ""}
      const registry = await import('./src/kernel/modules/context-registry.ts');
      ${readyFirst ? "" : "sync.hostReady(modules, () => modules);"}
      const contributed = modules.map(module => ({ owner: module.id, consumer: module.consumers[0] }));
      assert.deepEqual(registry.contextConsumers(), contributed);
      registry.registerConsumers('sample-core', [core]);
      registry.registerContext('sample-core', [${JSON.stringify(declaration)}]);
      registry.registerContextInjection('sample-core', 'sample.block', 'environment', 'SampleInput', {
        mode: 'sync', render: () => '示例内容',
      });
      registry.registerContextPredicate('sample-core', 'sample.condition', 'environment', 'SampleInput', () => true);
      const declarations = registry.contextDeclarations();
      const renderer = registry.contextInjection('sample.block', 'environment');
      const predicate = registry.contextPredicate('sample.condition', 'environment');
      const resident = { owner: 'sample-core', consumer: core };
      for (let i = 0; i < 2; i++) {
        for (const enabled of [modules, [modules[1]], [], modules]) {
          sync.runModuleSync(modules, enabled);
          const expected = [resident, ...contributed.filter(entry => enabled.some(module => module.id === entry.owner))];
          assert.deepEqual(registry.contextConsumers(), expected);
          for (const entry of [resident, ...contributed]) {
            assert.deepEqual(registry.contextConsumer(entry.consumer.id), expected.find(value => value.consumer.id === entry.consumer.id));
          }
          assert.deepEqual(registry.contextDeclarations(), declarations);
          assert.strictEqual(registry.contextInjection('sample.block', 'environment'), renderer);
          assert.strictEqual(registry.contextPredicate('sample.condition', 'environment'), predicate);
          registry.sealContextBindings();
        }
      }
      console.log('loaded');
    `)).toBe("loaded");
  });

  it.each([
    ["与常驻消费者重复", [{ ...modules[0], consumers: [consumer("sample.new"), core] }]],
    ["同模块内重复", [{ ...modules[0], consumers: [consumer("sample.new"), consumer("sample.new")] }]],
    ["模块间重复", modules.map(module => ({ ...module, consumers: [consumer("sample.new")] }))],
  ] as const)("%s 拒绝整批同步并保留上次消费者", (_label, conflicting) => {
    expect(native(`${setup}
      const registry = await import('./src/kernel/modules/context-registry.ts');
      registry.registerConsumers('sample-core', [core]);
      sync.runModuleSync(modules, modules);
      const previous = registry.contextConsumers();
      const conflicting = ${JSON.stringify(conflicting)};
      assert.throws(() => sync.runModuleSync(conflicting, conflicting), /context 消费者.*两次.*提供方/);
      assert.deepEqual(registry.contextConsumers(), previous);
      assert.equal(registry.contextConsumer('sample.new'), undefined);
      sync.runModuleSync(modules, modules);
      assert.deepEqual(registry.contextConsumers(), previous);
      console.log('loaded');
    `)).toBe("loaded");
  });

  it("常驻登记晚于模块同步时仍拒绝重复消费者且整批不写入", () => {
    expect(native(`${setup}
      const registry = await import('./src/kernel/modules/context-registry.ts');
      sync.hostReady(modules, () => modules);
      const previous = registry.contextConsumers();
      assert.throws(() => registry.registerConsumers('sample-core', [core, modules[0].consumers[0]]), /sample.design.*两次/);
      assert.deepEqual(registry.contextConsumers(), previous);
      assert.equal(registry.contextConsumer(core.id), undefined);
      registry.registerConsumers('sample-core', [core]);
      assert.deepEqual(registry.contextConsumer(core.id), { owner: 'sample-core', consumer: core });
      console.log('loaded');
    `)).toBe("loaded");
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
    expectTypeOf<InjectionPort<InjectionInput<"cold">>["mode"]>().toEqualTypeOf<"sync">();
    expectTypeOf<InjectionPort<InjectionInput<"task">>["mode"]>().toEqualTypeOf<"sync" | "async">();
    expectTypeOf<InjectionPort<InjectionInput<"turn">>["render"]>().returns.toEqualTypeOf<string | Promise<string>>();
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

describe("context 绑定 seal", () => {
  function block(extra: Partial<Injection> = {}): Injection {
    return {
      id: "sample.block", slots: ["task", "turn"],
      inputs: { task: "SampleTaskInput", turn: "SampleTurnInput" }, order: 10,
      ...extra,
    };
  }

  function declare(injections: readonly Injection[], id = "sample.kind"): void {
    const declaration: ContextDeclaration = {
      ...kind(id), read: { search: false, injections },
    };
    registerContext("sample-core", [declaration]);
  }

  function bindRenderer(injection: Injection, slot: Slot, inputName = injection.inputs[slot]!): void {
    registerContextInjection("sample-core", injection.id, slot, inputName, { mode: "sync", render: () => "示例内容" });
  }

  it("空表与未纳入 read.injections 的旧段不参与 seal", () => {
    expect(sealContextBindings).not.toThrow();
    registerContext("sample-core", [kind("sample.kind", { origin: { refs: ["sample.old"], reader: "sampleOldReader" } })]);
    registerContextPredicate("sample-core", "sample.unused", "task", "SampleTaskInput", vi.fn(() => true));
    expect(sealContextBindings).not.toThrow();
  });

  it("声明先登记，逐槽补齐 renderer 和 predicate 后 seal 通过且不调用实现", () => {
    const injection = block({ condition: { predicate: "sample.condition" } });
    declare([injection]);
    const task = { mode: "async" as const, render: vi.fn(async () => "任务内容") };
    const turn = { mode: "sync" as const, render: vi.fn(() => "续轮内容") };
    const taskPredicate = vi.fn(() => true);
    const turnPredicate = vi.fn(() => false);
    expect(sealContextBindings).toThrow(/sample.kind.*sample.block.*task.*renderer.*未绑定/);
    registerContextInjection("sample-core", injection.id, "task", "SampleTaskInput", task);
    expect(sealContextBindings).toThrow(/sample.kind.*sample.block.*task.*predicate.*sample.condition.*未绑定/);
    registerContextPredicate("sample-core", "sample.condition", "task", "SampleTaskInput", taskPredicate);
    expect(sealContextBindings).toThrow(/sample.kind.*sample.block.*turn.*renderer.*未绑定/);
    registerContextInjection("sample-core", injection.id, "turn", "SampleTurnInput", turn);
    expect(sealContextBindings).toThrow(/sample.kind.*sample.block.*turn.*predicate.*sample.condition.*未绑定/);
    registerContextPredicate("sample-core", "sample.condition", "turn", "SampleTurnInput", turnPredicate);
    expect(sealContextBindings).not.toThrow();
    expect(sealContextBindings).not.toThrow();
    expect(contextDeclaration("sample.kind")?.declaration.read.injections).toEqual([injection]);
    for (const fn of [task.render, turn.render, taskPredicate, turnPredicate]) expect(fn).not.toHaveBeenCalled();
  });

  it.each([
    { slots: [], inputs: {}, error: /槽 \[\].*slots.*不能为空/ },
    { slots: ["task", "task"], inputs: { task: "SampleTaskInput" }, error: /槽 task.*slots.*重复/ },
  ] satisfies { slots: Slot[]; inputs: Injection["inputs"]; error: RegExp }[])("slots 非空且不重复（%#）", ({ slots, inputs, error }) => {
    declare([block({ slots, inputs })]);
    expect(sealContextBindings).toThrow(/sample.kind.*sample.block/);
    expect(sealContextBindings).toThrow(error);
  });

  it.each([
    { inputs: { task: "SampleTaskInput" }, error: /槽 turn.*inputs.*缺失/ },
    { inputs: { turn: "SampleTurnInput" }, error: /槽 task.*inputs.*缺失/ },
    { inputs: { task: "SampleTaskInput", turn: "SampleTurnInput", cold: "SampleColdInput" }, error: /槽 cold.*inputs.*超出/ },
    { inputs: { task: "SampleTaskInput", cold: "SampleColdInput" }, error: /槽 turn.*inputs.*缺失/ },
  ] satisfies { inputs: Injection["inputs"]; error: RegExp }[])("inputs 精确覆盖声明槽（%#）", ({ inputs, error }) => {
    declare([block({ inputs })]);
    expect(sealContextBindings).toThrow(/sample.kind.*sample.block/);
    expect(sealContextBindings).toThrow(error);
  });

  it.each([false, true])("逻辑注入 ID 重复失败（跨种类 %s）", crossKind => {
    const first = block({ slots: ["task"], inputs: { task: "SampleTaskInput" } });
    const second = block({ slots: ["turn"], inputs: { turn: "SampleTurnInput" } });
    if (crossKind) {
      declare([first]);
      declare([second], "sample.other");
    } else declare([first, second]);
    expect(sealContextBindings).toThrow(/sample\.(kind|other).*sample.block.*槽.*turn.*逻辑 ID.*两次.*sample.kind/);
  });

  it.each(["environment", "task", "cold", "turn"] as const)("已声明 %s 槽缺 renderer 必失败，即使另一槽已绑定", slot => {
    const injection = block({ slots: [slot], inputs: { [slot]: "SampleInput" } });
    declare([injection]);
    bindRenderer(injection, slot === "turn" ? "task" : "turn", "OtherInput");
    expect(sealContextBindings).toThrow(new RegExp(`sample.kind.*sample.block.*槽 ${slot}.*renderer.*未绑定`));
  });

  it.each(["environment", "task", "cold", "turn"] as const)("已声明 %s 槽缺所引用 predicate 必失败，即使另一槽已绑定", slot => {
    const injection = block({ slots: [slot], inputs: { [slot]: "SampleInput" }, condition: { predicate: "sample.condition" } });
    declare([injection]);
    bindRenderer(injection, slot);
    registerContextPredicate("sample-core", "sample.condition", slot === "turn" ? "task" : "turn", "OtherInput", () => true);
    expect(sealContextBindings).toThrow(new RegExp(`sample.kind.*sample.block.*槽 ${slot}.*predicate.*sample.condition.*未绑定`));
  });

  it("没有 predicate 的四槽声明只需 renderer，条件与预算保持原值", () => {
    const injection = block({
      slots: ["environment", "task", "cold", "turn"],
      inputs: { environment: "SampleEnvironmentInput", task: "SampleTaskInput", cold: "SampleColdInput", turn: "SampleTurnInput" },
      condition: { when: [["!guest"]], tools: [["sample_read"]], needs: "tools" },
      budgets: [{ unit: "chars", max: 100 }], group: "sample-group",
    });
    declare([injection]);
    for (const slot of injection.slots) bindRenderer(injection, slot);
    expect(sealContextBindings).not.toThrow();
    expect(contextDeclaration("sample.kind")?.declaration.read.injections).toEqual([injection]);
  });

  it.each(["renderer", "predicate"] as const)("声明与 %s 的 inputName 不一致失败", mismatch => {
    const injection = block({ condition: { predicate: "sample.condition" } });
    declare([injection]);
    for (const slot of injection.slots) {
      bindRenderer(injection, slot, mismatch === "renderer" && slot === "turn" ? "WrongInput" : injection.inputs[slot]);
      registerContextPredicate("sample-core", "sample.condition", slot, mismatch === "predicate" && slot === "turn" ? "WrongInput" : injection.inputs[slot]!, () => true);
    }
    expect(sealContextBindings).toThrow(new RegExp(`sample.kind.*sample.block.*turn.*${mismatch}.*inputName.*WrongInput.*SampleTurnInput.*不一致`));
  });

  it("renderer 与 predicate 彼此一致但都偏离声明的 inputName 也失败", () => {
    const injection = block({ slots: ["task"], inputs: { task: "DeclaredInput" }, condition: { predicate: "sample.condition" } });
    declare([injection]);
    bindRenderer(injection, "task", "OtherInput");
    registerContextPredicate("sample-core", "sample.condition", "task", "OtherInput", () => true);
    expect(sealContextBindings).toThrow(/sample.kind.*sample.block.*task.*renderer.*OtherInput.*DeclaredInput.*不一致/);
  });

  it.each([false, true])("共享 predicate 键要求各声明 inputName 相同（不同 %s）", mismatch => {
    const first = block({ condition: { predicate: "sample.condition" } });
    const second = block({ id: "sample.second", condition: { predicate: "sample.condition" },
      inputs: { task: mismatch ? "OtherTaskInput" : "SampleTaskInput", turn: "SampleTurnInput" },
    });
    declare([first]);
    declare([second], "sample.other");
    for (const injection of [first, second]) for (const slot of injection.slots) bindRenderer(injection, slot);
    for (const slot of first.slots) registerContextPredicate("sample-core", "sample.condition", slot, first.inputs[slot]!, () => true);
    if (mismatch) expect(sealContextBindings).toThrow(/sample.other.*sample.second.*task.*共享 predicate.*sample.condition.*OtherTaskInput.*sample.kind.*sample.block.*SampleTaskInput.*不一致/);
    else expect(sealContextBindings).not.toThrow();
  });

  it.each(["未声明 ID", "未声明槽"])("%s 的孤儿 renderer 失败，声明槽集合与绑定槽集合相等", orphan => {
    const injection = block();
    declare([injection]);
    for (const slot of injection.slots) bindRenderer(injection, slot);
    const orphanId = orphan === "未声明 ID" ? "sample.orphan" : injection.id;
    registerContextInjection("sample-other", orphanId, "cold", "SampleColdInput", { mode: "sync", render: () => "孤儿内容" });
    expect(sealContextBindings).toThrow(new RegExp(`context 种类 ${orphan === "未声明 ID" ? "未声明" : "sample.kind"}.*${orphanId}.*槽 cold.*renderer.*未声明.*孤儿`));
  });

  it.each(["environment", "cold"] as const)("seal 再次拒绝 %s 槽变为 async 的绑定", slot => {
    const injection = block({ slots: [slot], inputs: { [slot]: "SampleInput" } });
    declare([injection]);
    const port: InjectionPort<InjectionInput<typeof slot>> = { mode: "sync", render: () => "示例内容" };
    registerContextInjection("sample-core", injection.id, slot, "SampleInput", port);
    expect(sealContextBindings).not.toThrow();
    // @ts-expect-error 模拟非类型化提供方在登记后篡改端口。
    port.mode = "async";
    expect(sealContextBindings).toThrow(new RegExp(`sample.kind.*sample.block.*槽 ${slot}.*同步.*async`));
  });
});

it.each(["context-types.ts", "context-registry.ts"])("%s 能作为原生 Node 独立入口加载", file => {
  expect(execFileSync(process.execPath, ["--input-type=module", "-e", `await import('./src/kernel/modules/${file}'); console.log('loaded')`], {
    encoding: "utf8", windowsHide: true,
  }).trim()).toBe("loaded");
});

describe("对象能力校验", () => {
  const field = { id: "name", label: "名称", type: "text" as const, change: "read" as const };
  const spec = { ref: "sample", tool: "sample_read", history: false, changes: "revision" as const, fields: [field] };
  const port = { read: async () => ({ status: "unavailable" as const, records: [] }) };
  it("要求字段编号唯一", () => {
    registerContext("sample", [kind("test", { object: { ...spec, fields: [field, field] } })]);
    expect(validateContextRegistry).toThrow(/test.*重复字段.*name/);
  });
  it("拒绝未知关系目标", () => {
    registerContext("sample", [kind("test", { object: { ...spec, fields: [{ ...field, type: "reference", target: "other" }] } })]);
    expect(validateContextRegistry).toThrow(/test.*关系目标.*other/);
  });
  it("每个声明只绑定一份实现，不能假称可读历史", () => {
    registerContext("sample", [kind("test", { object: spec })]);
    expect(validateContextRegistry).not.toThrow();
    expect(sealContextBindings).toThrow(/缺少.*对象读取/);
    registerObjectReader("sample", "test", port);
    expect(sealContextBindings).not.toThrow();
    expect(() => registerObjectReader("sample", "test", port)).toThrow(/两次/);
  });
  it("历史能力需要对应的读取实现", () => {
    registerContext("sample", [kind("test", { object: { ...spec, history: true } })]);
    registerObjectReader("sample", "test", port);
    expect(sealContextBindings).toThrow(/历史读取/);
  });
  it("其他模块不能替已有声明登记实现", () => {
    registerContext("sample", [kind("test", { object: spec })]);
    registerObjectReader("unknown", "test", port);
    expect(sealContextBindings).toThrow(/缺少提供方 sample/);
  });
});
