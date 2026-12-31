import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, expect, it } from "vitest";
import { bindAgentInjections } from "../../../src/kernel/agent/prompt/injection.ts";
import type { AgentsIndexEnvironmentInput } from "../../../src/kernel/agent/prompt/injection.ts";
import { contextDeclarations as agents } from "../../../src/kernel/agent/prompt/context.ts";
import { agentIndex, listAgentSpecs, saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { bindSkillInjections } from "../../../src/context/skills/injection.ts";
import { contextDeclarations as skills } from "../../../src/context/skills/context.ts";
import { contextDeclarations as memory } from "../../../src/context/memory/context.ts";
import { contextDeclarations as sources } from "../../../src/context/sources/context.ts";
import { contextDeclarations as metrics } from "../../../src/context/metrics/context.ts";
import { contextDeclarations as wiki } from "../../../src/context/wiki/context.ts";
import { contextDeclarations as search } from "../../../src/context/search/context.ts";
import { contextDeclarations as work } from "../../../src/context/work/context.ts";
import { contextDeclarations as items } from "../../../src/context/items/context.ts";
import { contextDeclarations as cases } from "../../../src/loops/intake/context.ts";
import {
  clearContextRegistryForTests, contextInjection, contextPredicate, registerContext,
  registerContextInjection, registerContextPredicate, registerObjectReader, sealContextBindings,
} from "../../../src/kernel/modules/context-registry.ts";
import { testApp } from "../../helpers.ts";

let restore: () => void;
let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  restore = clearContextRegistryForTests();
  registerContext("skills", skills);
  registerContext("agents", agents);
  bindSkillInjections();
  bindAgentInjections();
  app = await testApp();
});
afterEach(() => { app.db.close(); restore(); });

const input = (): AgentsIndexEnvironmentInput => ({
  slot: "environment", app, runId: null, beneficiary: "owner", spaceId: "personal", readable: null,
  tools: new Set(["run_agent"]), scene: [], roleName: "assistant", spec: undefined,
  agentUse: "可用 run_agent 交给它们", agents: listAgentSpecs(app),
});
async function render(payload: AgentsIndexEnvironmentInput): Promise<string> {
  const condition = agents[0].read.injections[0].condition!;
  if (condition.tools!.some(row => !row.some(t => payload.tools.has(t)))) return "";
  if (!await contextPredicate<"environment", AgentsIndexEnvironmentInput>(condition.predicate!, "environment")!.value(payload)) return "";
  return await contextInjection<"environment", AgentsIndexEnvironmentInput>("agents.index", "environment")!.value.render(payload);
}
const bytes = (actual: string, expected: string) => expect(Buffer.from(actual, "utf8")).toEqual(Buffer.from(expected, "utf8"));

it("首批其他声明用最小假绑定补齐，K0 六槽和 agents.skills 的 input 名和同步绑定 seal 通过", () => {
  for (const declarations of [memory, sources, metrics, work, items, cases, wiki, search]) {
    registerContext(declarations[0].id, declarations);
    for (const d of declarations) if (d.object) registerObjectReader(declarations[0].id, d.id, { read: async () => ({ status: "unavailable", records: [] }) });
    for (const declaration of declarations) for (const injection of declaration.read.injections) for (const slot of injection.slots) {
      registerContextInjection(declaration.id, injection.id, slot, injection.inputs[slot]!, { mode: "sync", render: () => "" });
      if (injection.condition?.predicate) registerContextPredicate(declaration.id, injection.condition.predicate, slot, injection.inputs[slot]!, () => true);
    }
  }
  expect(sealContextBindings).not.toThrow();
  const six = [...skills, ...agents].flatMap(d => d.read.injections.flatMap(i => i.slots.map(slot => ({ i, slot }))));
  // K0 的六槽，加上技能种类关着时角色自带技能的一段（agents.skills）。
  expect(six).toHaveLength(7);
  for (const { i, slot } of six) {
    const binding = contextInjection(i.id, slot)!;
    expect(binding.inputName).toBe(i.inputs[slot]);
    expect(binding.value.mode).toBe("sync");
    if (i.condition?.predicate) expect(contextPredicate(i.condition.predicate, slot)!.inputName).toBe(i.inputs[slot]);
  }
});

it("主助手无档案有交办能力，目录顺序与 UTF-8 字节等于旧 agentIndex", async () => {
  for (const name of ["z-check", "a-check"]) saveAgentSpec(app, { name, description: `核对项目 A 的 ${name}。`, prompt: "按材料回答。" }, "user");
  saveAgentSpec(app, { name: "draft-check", description: "草稿档案", prompt: "按材料回答。", status: "draft" }, "user");
  const payload = input();
  bytes(await render(payload), agentIndex(app));
  bytes(await render(payload), "- a-check：核对项目 A 的 a-check。\n- z-check：核对项目 A 的 z-check。");
  payload.app = new Proxy(app, { get() { throw new Error("renderer 不得读取目录或设置"); } });
  bytes(await render(payload), "- a-check：核对项目 A 的 a-check。\n- z-check：核对项目 A 的 z-check。");
});

it("请教能力同样输出，空目录保留旧空段", async () => {
  bytes(await render(input()), agentIndex(app));
  saveAgentSpec(app, { name: "sample-check", description: "核对项目 A", prompt: "按材料回答。" }, "user");
  const payload = { ...input(), tools: new Set(["ask_agent"]), agentUse: "这次运行不能交办，需要它们的专长时用 ask_agent 请教" };
  bytes(await render(payload), agentIndex(app));
});

it("角色、无档案、agentUse 三个条件各缺一个就不输出", async () => {
  saveAgentSpec(app, { name: "sample-check", description: "核对项目 A", prompt: "按材料回答。" }, "user");
  const payload = input();
  for (const patch of [{ roleName: "summarizer" }, { spec: listAgentSpecs(app)[0] }, { agentUse: "" }]) {
    const changed = { ...payload, ...patch };
    expect(await contextPredicate<"environment", AgentsIndexEnvironmentInput>("agents.index", "environment")!.value(changed)).toBe(false);
    bytes(await render(changed), "");
  }
  bytes(await render({ ...payload, tools: new Set() }), "");
});

it.each([
  "src/context/skills/injection.ts", "src/kernel/agent/prompt/injection.ts", "src/kernel/agent/prompt/skill-text.ts",
])("%s 可单独原生加载，不在 import 时登记", file => {
  const script = `const registry = await import('./src/kernel/modules/context-registry.ts'); const restore = registry.clearContextRegistryForTests(); await import(${JSON.stringify(`./${file}`)}); if (registry.contextInjection('skills.index', 'environment') || registry.contextInjection('agents.index', 'environment')) throw new Error('import 不应绑定'); restore();`;
  expect(() => execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 15_000 })).not.toThrow();
}, 20_000);
