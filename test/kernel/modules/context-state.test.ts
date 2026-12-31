// A0（docs/v2/restructure/context.md §2.4、§3.3）：种类开关的有效快照。模块关 ⇒ 它登记的种类关，
// context.disabled 关可关的种类，requires 往下游传，subsetOf 不传；消费者按必需 / 可选读写停或少带；
// injected() 对关着的种类返回空段。快照在 syncModules 里、各表重算之前定下，打开数据目录的入口都走它。
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../../src/core/app.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { openDatabase } from "../../../src/kernel/db/database.ts";
import { injected } from "../../../src/kernel/agent/run/context-inputs.ts";
import {
  clearContextRegistryForTests, contextConsumers, registerConsumers, registerContext,
  registerContextInjection, registerContextPredicate,
} from "../../../src/kernel/modules/context-registry.ts";
import {
  consumerActive, contextActive, contextSchema, contextState, injectionActive, resolveContextState,
} from "../../../src/kernel/modules/context-state.ts";
import type { ConsumerDeclaration, ContextDeclaration, InjectionInput } from "../../../src/kernel/modules/context-types.ts";
import { modules, setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import type { ModuleManifest } from "../../../src/kernel/modules/manifest.ts";
import { insightsModule } from "../../../src/loops/insights/module.ts";
import { testApp, testHome } from "../../helpers.ts";

function kind(id: string, extra: Partial<ContextDeclaration> = {}): ContextDeclaration {
  return {
    id, label: id, switchable: true, scopes: ["space"], storage: { tables: [`${id.replace(/\W/g, "_")}_rows`] },
    read: { tools: [`${id}_read`], search: false, injections: [] }, write: { tools: [`${id}_write`] },
    origin: { refs: ["sample:1"], reader: "sampleReader" }, version: ["latest"], maintenance: [], promotion: [], ...extra,
  };
}

function consumer(id: string, reads: ConsumerDeclaration["reads"], writes: ConsumerDeclaration["writes"] = []): ConsumerDeclaration {
  return { id, roles: [], runs: [], reads, writes };
}

const empty = { off: [], unknown: [], refused: [], stopped: [], reduced: [], toolsOff: [] };
const allOn = () => syncModules({});

let restores: (() => void)[] = [];
/** 清空登记表，结束时恢复，并按真实清单重新同步一次。 */
function isolated() {
  restores.push(clearContextRegistryForTests());
}
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  setModulesForTests();
  allOn();
  vi.restoreAllMocks();
});

describe("全开", () => {
  it("真实声明：没有种类关着，各列表为空，消费者和工具表不变", () => {
    const consumersBefore = contextConsumers();
    allOn();
    expect(contextState()).toEqual(empty);
    expect(contextConsumers()).toEqual(consumersBefore);
    for (const id of ["sources", "pages", "memory", "items", "skills", "work", "people"]) expect(contextActive(id)).toBe(true);
    for (const { consumer: c } of contextConsumers()) expect(consumerActive(c.id)).toBe(true);
    expect(injectionActive("memory.lessons")).toBe(true);
  });

  it("没声明的种类、消费者和注入都算生效", () => {
    expect(contextActive("sample.missing")).toBe(true);
    expect(consumerActive("sample.missing")).toBe(true);
    expect(injectionActive("sample.missing")).toBe(true);
  });

  it("contextSchema 缺省是空名单", () => {
    expect(contextSchema.parse(undefined)).toEqual({ disabled: [] });
    expect(contextSchema.parse({})).toEqual({ disabled: [] });
    expect(contextSchema.parse({ disabled: ["memory"] })).toEqual({ disabled: ["memory"] });
  });
});

describe("模块关 ⇒ 种类关", () => {
  const sample: ModuleManifest = {
    id: "sample", label: "示例模块",
    consumers: [consumer("sample.writer", [], [{ kind: "sample.base", required: true }])],
  };

  function setup() {
    isolated();
    setModulesForTests([sample]);
    registerContext("sample", [kind("sample.base")]);
    registerContext("sample-core", [kind("sample.down", { requires: ["sample.base"] })]);
    registerConsumers("sample-loop", [
      consumer("sample.reader", [{ kind: "sample.down", required: true }]),
      consumer("sample.glance", [{ kind: "sample.base", required: false }]),
    ]);
  }

  it("关模块：它登记的种类原因记 module，下游记 requires；再开恢复", () => {
    setup();
    syncModules({ modules: { disabled: ["sample"] } });
    expect(contextState().off).toEqual([
      { id: "sample.base", owner: "sample", reason: "module" },
      { id: "sample.down", owner: "sample-core", reason: "requires sample.base" },
    ]);
    expect(contextActive("sample.base")).toBe(false);
    expect(contextActive("sample.down")).toBe(false);
    expect(contextState().stopped).toEqual([
      { id: "sample.reader", owner: "sample-loop", reasons: ["reads sample.down"] },
      { id: "sample.writer", owner: "sample", reasons: ["module"] },
    ]);
    expect(contextState().reduced).toEqual([{ id: "sample.glance", owner: "sample-loop", reads: ["sample.base"], writes: [] }]);
    expect(consumerActive("sample.writer")).toBe(false);
    expect(consumerActive("sample.glance")).toBe(true);
    expect(contextState().toolsOff).toEqual(["sample.base_read", "sample.base_write", "sample.down_read", "sample.down_write"]);

    syncModules({});
    expect(contextState()).toEqual(empty);
    expect(contextActive("sample.base")).toBe(true);
    expect(consumerActive("sample.writer")).toBe(true);
  });

  it("连着同步几次结果相同，不重复登记", () => {
    setup();
    syncModules({ modules: { disabled: ["sample"] } });
    const first = contextState();
    const consumers = contextConsumers();
    syncModules({ modules: { disabled: ["sample"] } });
    syncModules({ modules: { disabled: ["sample"] } });
    expect(contextState()).toEqual(first);
    // 关着的模块的消费者不进 contextConsumers()（和以前一样），快照里照样列为停掉。
    expect(contextConsumers()).toEqual(consumers);
    expect(contextConsumers().map(c => c.consumer.id)).toEqual(["sample.reader", "sample.glance"]);
    syncModules({});
    syncModules({});
    expect(contextConsumers().map(c => c.consumer.id)).toEqual(["sample.reader", "sample.glance", "sample.writer"]);
  });

  it("owner 不是模块 id 的种类不随模块开关", () => {
    setup();
    registerContext("elsewhere", [kind("sample.free")]);
    syncModules({ modules: { disabled: ["sample"] } });
    expect(contextActive("sample.free")).toBe(true);
  });

  it("登记表在同步之后变了：按登记表版本重算", () => {
    setup();
    syncModules({ modules: { disabled: ["sample"] } });
    expect(contextActive("sample.late")).toBe(true);
    registerContext("sample", [kind("sample.late")]);
    expect(contextActive("sample.late")).toBe(false);
    expect(contextState().off.map(o => o.id)).toContain("sample.late");
    // 再清空一次：快照跟着空了。
    isolated();
    expect(contextState().off).toEqual([]);
    expect(contextState().stopped).toEqual([{ id: "sample.writer", owner: "sample", reasons: ["module"] }]);
  });
});

describe("context.disabled（真实声明）", () => {
  it("关一个可关的种类，原因记 config", () => {
    syncModules({ context: { disabled: ["metrics"] } });
    expect(contextState().off).toEqual([{ id: "metrics", owner: "metrics", reason: "config" }]);
    expect(contextActive("metrics")).toBe(false);
    expect(contextActive("definitions")).toBe(true);
  });

  it("未知 id 记进 unknown 忽略；sources / search / asks 不可关，记进 refused", () => {
    syncModules({ context: { disabled: ["sample.unknown", "sources", "search", "asks"] } });
    const state = contextState();
    expect(state.off).toEqual([]);
    expect(state.unknown).toEqual(["sample.unknown"]);
    expect(state.refused).toEqual([
      { id: "sources", reason: "config" }, { id: "search", reason: "config" }, { id: "asks", reason: "config" },
    ]);
    for (const id of ["sources", "search", "asks"]) expect(contextActive(id)).toBe(true);
  });

  it("requires 传递：关 pages ⇒ work 关；people 的 subsetOf pages 不跟着关", () => {
    syncModules({ context: { disabled: ["pages"] } });
    expect(contextState().off).toEqual([
      { id: "pages", owner: "wiki", reason: "config" },
      { id: "work", owner: "work", reason: "requires pages" },
    ]);
    expect(contextActive("people")).toBe(true);
    expect(injectionActive("work.summary")).toBe(false);
    expect(injectionActive("people.context")).toBe(true);
  });

  it("requires 传递：关 items ⇒ lines 关", () => {
    syncModules({ context: { disabled: ["items"] } });
    const off = contextState().off;
    expect(off).toContainEqual({ id: "items", owner: "items", reason: "config" });
    expect(off).toContainEqual({ id: "lines", owner: "lines", reason: "requires items" });
    expect(contextActive("lines")).toBe(false);
  });

  it("关 memory：工具只算不撤，记忆专用的进 toolsOff", () => {
    syncModules({ context: { disabled: ["memory"] } });
    expect(contextState().toolsOff).toEqual(expect.arrayContaining(["remember", "supersede", "forget"]));
    expect(contextState().toolsOff).not.toContain("search");
    expect(contextState().toolsOff).not.toContain("read_source");
    expect(injectionActive("memory.lessons")).toBe(false);
    expect(injectionActive("memory.passive")).toBe(false);
    expect(injectionActive("skills.index")).toBe(true);
  });
});

describe("不可关的种类被牵连（假声明）", () => {
  it("下游不可关时不关，记进 refused 写明谁牵连的；它的下游也不跟着关", () => {
    const state = resolveContextState({
      contexts: [
        { owner: "a", declaration: kind("sample.base") },
        { owner: "a", declaration: kind("sample.core", { switchable: false, requires: ["sample.base"] }) },
        { owner: "a", declaration: kind("sample.after", { requires: ["sample.core"] }) },
      ],
      modules: [], modulesOff: new Set(), disabled: ["sample.base"], consumers: [],
    });
    expect(state.off).toEqual([{ id: "sample.base", owner: "a", reason: "config" }]);
    expect(state.refused).toEqual([{ id: "sample.core", reason: "requires sample.base" }]);
  });

  it("模块关着时它登记的不可关种类也关（实现不在了）", () => {
    const state = resolveContextState({
      contexts: [{ owner: "sample", declaration: kind("sample.core", { switchable: false }) }],
      modules: ["sample"], modulesOff: new Set(["sample"]), disabled: [], consumers: [],
    });
    expect(state.off).toEqual([{ id: "sample.core", owner: "sample", reason: "module" }]);
  });

  it("共用的工具：映射到的种类都关着才进 toolsOff", () => {
    const state = resolveContextState({
      contexts: [
        { owner: "a", declaration: kind("sample.one", { read: { tools: ["shared_read"], search: false, injections: [] } }) },
        { owner: "a", declaration: kind("sample.two", { read: { tools: ["shared_read"], search: false, injections: [] } }) },
      ],
      modules: [], modulesOff: new Set(), disabled: ["sample.one"], consumers: [],
    });
    expect(state.toolsOff).toEqual(["sample.one_write"]);
    expect(resolveContextState({
      contexts: [
        { owner: "a", declaration: kind("sample.one", { read: { tools: ["shared_read"], search: false, injections: [] } }) },
        { owner: "a", declaration: kind("sample.two", { read: { tools: ["shared_read"], search: false, injections: [] } }) },
      ],
      modules: [], modulesOff: new Set(), disabled: ["sample.one", "sample.two"], consumers: [],
    }).toolsOff).toEqual(["shared_read", "sample.one_write", "sample.two_write"]);
  });
});

describe("消费者", () => {
  function setup() {
    isolated();
    registerContext("sample-core", [kind("sample.read"), kind("sample.write"), kind("sample.extra")]);
    registerConsumers("sample-loop", [
      consumer("sample.needs-read", [{ kind: "sample.read", required: true }], [{ kind: "sample.extra", required: false }]),
      consumer("sample.needs-write", [{ kind: "sample.extra", required: false }], [{ kind: "sample.write", required: true }]),
      consumer("sample.optional", [{ kind: "sample.read", required: false }, { kind: "sample.extra", required: false }],
        [{ kind: "sample.write", required: false }]),
    ]);
  }

  it("必需的读目标关了：消费者停，原因写种类和方向", () => {
    setup();
    syncModules({ context: { disabled: ["sample.read"] } });
    expect(consumerActive("sample.needs-read")).toBe(false);
    expect(consumerActive("sample.needs-write")).toBe(true);
    expect(contextState().stopped).toEqual([{ id: "sample.needs-read", owner: "sample-loop", reasons: ["reads sample.read"] }]);
    expect(contextState().reduced).toEqual([{ id: "sample.optional", owner: "sample-loop", reads: ["sample.read"], writes: [] }]);
  });

  it("必需的写目标关了：消费者停", () => {
    setup();
    syncModules({ context: { disabled: ["sample.write"] } });
    expect(consumerActive("sample.needs-write")).toBe(false);
    expect(contextState().stopped).toEqual([{ id: "sample.needs-write", owner: "sample-loop", reasons: ["writes sample.write"] }]);
    expect(contextState().reduced).toEqual([{ id: "sample.optional", owner: "sample-loop", reads: [], writes: ["sample.write"] }]);
  });

  it("只关可选的：照常，读写分开记下少了哪些", () => {
    setup();
    syncModules({ context: { disabled: ["sample.extra"] } });
    for (const id of ["sample.needs-read", "sample.needs-write", "sample.optional"]) expect(consumerActive(id)).toBe(true);
    expect(contextState().stopped).toEqual([]);
    expect(contextState().reduced).toEqual([
      { id: "sample.needs-read", owner: "sample-loop", reads: [], writes: ["sample.extra"] },
      { id: "sample.needs-write", owner: "sample-loop", reads: ["sample.extra"], writes: [] },
      { id: "sample.optional", owner: "sample-loop", reads: ["sample.extra"], writes: [] },
    ]);
  });

  it("contextConsumers() 不因种类关闭而变", () => {
    setup();
    allOn();
    const before = contextConsumers();
    syncModules({ context: { disabled: ["sample.read", "sample.write"] } });
    expect(contextConsumers()).toEqual(before);
  });
});

describe("injected()", () => {
  type SampleInput = InjectionInput<"turn"> & { localTools: boolean; text: string };

  async function setup() {
    const app = await testApp();
    restores.push(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); });
    const input = (): SampleInput => ({
      slot: "turn", app, runId: null, beneficiary: "owner", spaceId: "space-a", readable: null,
      tools: new Set(), scene: [], localTools: false, text: "配送验收",
    });
    isolated();
    registerContext("sample-core", [kind("sample.notes", {
      read: { search: false, injections: [{ id: "sample.block", slots: ["turn"], inputs: { turn: "SampleInput" }, order: 10, condition: { predicate: "sample.when" } }] },
    })]);
    const render = vi.fn((i: SampleInput) => `【示例】${i.text}`);
    const predicate = vi.fn((_: SampleInput) => true);
    registerContextInjection<"turn", SampleInput>("sample-core", "sample.block", "turn", "SampleInput", { mode: "sync", render });
    registerContextPredicate<"turn", SampleInput>("sample-core", "sample.when", "turn", "SampleInput", predicate);
    return { input, render, predicate };
  }

  it("种类开着：输出和以前相同", async () => {
    const { input, render, predicate } = await setup();
    allOn();
    expect(await injected<"turn", SampleInput>("sample.block", input())).toBe("【示例】配送验收");
    expect(render).toHaveBeenCalledTimes(1);
    expect(predicate).toHaveBeenCalledTimes(1);
  });

  it("种类关着：返回空串，predicate 和 renderer 都不调", async () => {
    const { input, render, predicate } = await setup();
    syncModules({ context: { disabled: ["sample.notes"] } });
    expect(injectionActive("sample.block")).toBe(false);
    expect(await injected<"turn", SampleInput>("sample.block", input())).toBe("");
    expect(render).not.toHaveBeenCalled();
    expect(predicate).not.toHaveBeenCalled();
    allOn();
    expect(await injected<"turn", SampleInput>("sample.block", input())).toBe("【示例】配送验收");
  });
});

describe("打开数据目录", () => {
  const open = async (home: string, extra: Record<string, unknown>) => {
    const config = { ...loadConfig(home), ...extra } as ReturnType<typeof loadConfig>;
    return new App(home, config, await openDatabase(home, config, "app"));
  };

  it("App 构造时按配置定下快照；同一目录开两次（命令行、MCP 的入口）结果一致", async () => {
    const home = await testHome();
    const extra = { context: { disabled: ["pages", "sample.unknown"] }, modules: { disabled: ["insights"] } };
    const first = await open(home, extra);
    const state = contextState();
    try {
      expect(state.off.map(o => o.id)).toEqual(["pages", "work"]);
      expect(state.unknown).toEqual(["sample.unknown"]);
      for (const c of insightsModule.consumers ?? []) {
        expect(state.stopped).toContainEqual({ id: c.id, owner: "insights", reasons: ["module"] });
        expect(consumerActive(c.id)).toBe(false);
      }
      const second = await open(home, extra);
      try {
        expect(contextState()).toEqual(state);
      } finally { second.db.close(); }
    } finally { first.db.close(); }
    expect(modules().length).toBeGreaterThan(0);
  });
});

it("新文件能单独原生加载", () => {
  const out = execFileSync(process.execPath, ["--input-type=module", "-e",
    "const m = await import('./src/kernel/modules/context-state.ts'); console.log(typeof m.contextActive, m.contextActive('sample.any'));"],
  { encoding: "utf8", windowsHide: true, timeout: 30000 }).trim();
  expect(out).toBe("function true");
});
