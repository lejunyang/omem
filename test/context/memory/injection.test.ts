import { seqMap } from "../../../src/core/seq.ts";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { run } from "../../../src/core/db.ts";
import { revokeToolToken } from "../../../src/agents/tools.ts";
import {
  clearContextRegistryForTests, contextInjection, contextPredicate, registerContext,
  registerContextInjection, registerContextPredicate, registerObjectReader, sealContextBindings, validateContextRegistry,
} from "../../../src/kernel/modules/context-registry.ts";
import type { InjectionInput, Slot } from "../../../src/kernel/modules/context-types.ts";
import { contextDeclarations as memory } from "../../../src/context/memory/context.ts";
import { contextDeclarations as sources } from "../../../src/context/sources/context.ts";
import { contextDeclarations as search } from "../../../src/context/search/context.ts";
import { contextDeclarations as pages } from "../../../src/context/wiki/context.ts";
import { contextDeclarations as metrics } from "../../../src/context/metrics/context.ts";
import { contextDeclarations as work } from "../../../src/context/work/context.ts";
import { contextDeclarations as items } from "../../../src/context/items/context.ts";
import { contextDeclarations as skills } from "../../../src/context/skills/context.ts";
import { contextDeclarations as agents } from "../../../src/kernel/agent/prompt/context.ts";
import { contextDeclarations as profiles } from "../../../src/context/profiles/context.ts";
import { contextDeclarations as cases } from "../../../src/loops/intake/context.ts";
import {
  bindMemoryInjections, type LessonsInput, type PassiveTaskInput, type PassiveTurnInput,
} from "../../../src/context/memory/injection.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { passiveBlock, passiveRecall, type PassiveHit } from "../../../src/context/memory/passive.ts";
import { citeText } from "../../../src/context/sources/links/cite-anchors.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { embedPendingMemories, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { prepareRun } from "../../../src/kernel/agent/run/prepare.ts";
import { lessonsOfTask, standingLessons, type ReplayArm } from "../../../src/kernel/agent/run/lessons.ts";
import { agentSpecSchema } from "../../../src/kernel/agent/prompt/specs.ts";
import { passiveForTurn, recalledForTurn } from "../../../src/kernel/agent/session/recall.ts";

type TestApp = Awaited<ReturnType<typeof testApp>>;
const apps: TestApp[] = [];
const tokens: string[] = [];
let restore: () => void;
beforeEach(() => {
  restore = clearContextRegistryForTests();
  registerContext("memory", memory);
  bindMemoryInjections();
});
afterEach(async () => {
  for (const token of tokens.splice(0)) await revokeToolToken(token);
  for (const app of apps.splice(0)) app.db.close();
  setEmbedderForTests(null);
  restore();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  app.baseUrl = "http://127.0.0.1:1";
  app.config.embeddings.provider = "none";
  app.config.agents.ownSandbox.mode = "off";
  app.config.agents.default = "fake";
  app.config.agents.profiles = [{ id: "fake", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: {}, idleTimeoutMs: 60000 }];
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
  await createUser(app, { id: "member-a", name: "示例成员", role: "member" });
  await addMember(app, "project-a", "member-a", "editor");
  return app;
}

function input<S extends Slot>(app: TestApp, slot: S): InjectionInput<S> {
  return { app, slot, runId: null, beneficiary: "owner", spaceId: "project-a", readable: null,
    tools: new Set(["recall"]), scene: [] };
}

function bytes(actual: string, expected: string) {
  expect(Buffer.from(actual, "utf8")).toEqual(Buffer.from(expected, "utf8"));
}

async function resolvedHits(app: TestApp, hits: PassiveHit[]): Promise<PassiveHit[]> {
  return seqMap(hits, async h => ({ ...h, memory: { ...h.memory,
    content: await citeText(app, `mem:${h.memory.id}`, h.memory.content, { footer: false }) } }));
}

describe("memory injection bindings", () => {
  it("seals the three memory slots alongside minimal bindings for the rest of the first batch", () => {
    const others = [...sources, ...search, ...pages, ...metrics, ...work, ...items, ...skills, ...agents, ...profiles, ...cases];
    registerContext("other-providers", others);
    for (const declaration of others) {
      if (declaration.object) registerObjectReader("other-providers", declaration.id, { read: async () => ({ status: "unavailable", records: [] }) });
      for (const injection of declaration.read.injections) {
        for (const slot of injection.slots) {
          registerContextInjection("stub", injection.id, slot, injection.inputs[slot]!, { mode: "sync", render: () => "" });
          if (injection.condition?.predicate) {
            registerContextPredicate("stub", injection.condition.predicate, slot, injection.inputs[slot]!, () => false);
          }
        }
      }
    }
    expect(validateContextRegistry).not.toThrow();
    expect(sealContextBindings).not.toThrow();
    expect(contextInjection("memory.lessons", "environment")).toMatchObject({ owner: "memory", inputName: "LessonsInput", value: { mode: "sync" } });
    expect(contextInjection("memory.passive", "task")?.inputName).toBe("PassiveTaskInput");
    expect(contextInjection("memory.passive", "turn")?.inputName).toBe("PassiveTurnInput");
    expect(contextPredicate("memory.lessonsAvailable", "environment")?.inputName).toBe("LessonsInput");
    expect(contextPredicate("memory.passiveAvailable", "task")?.inputName).toBe("PassiveTaskInput");
    expect(contextPredicate("memory.passiveAvailable", "turn")?.inputName).toBe("PassiveTurnInput");
    expect(contextInjection("memory.lessons", "task")).toBeUndefined();
    expect(contextInjection("memory.passive", "environment")).toBeUndefined();
  });

  it.each(["conversation", "spec", "replay", "member", "without-recall", "guest"] as const)(
    "environment bytes match prepareRun: %s", async scenario => {
      const app = await setup();
      const userId = scenario === "member" ? "member-a" : "owner";
      const spec = scenario === "spec" ? { ...agentSpecSchema.parse({ name: "demo-checker", description: "核对项目 A", tools: ["recall"] }), prompt: "核对验收规则。" } : undefined;
      const own = spec?.name ?? "assistant";
      await remember(app, { spaceId: "project-a", kind: "preference", content: "检查结果按验收项逐条写。", userId, createdBy: "user" });
      const ids = await seqMap(Array.from({ length: 13 }), async (_, i) => (await remember(app, { spaceId: "project-a", kind: "experience", subject: `验收规则 ${i + 1}`,
        content: `项目 A 验收第 ${i + 1} 项先核对生效日期。`, agent: own, createdBy: "user", folder: "验收/规则" })).id);
      for (let i = 0; i < ids.length; i++) await run(app.db, "update memories set created_at=?, updated_at=? where id=?", "2026-12-01T00:00:00.000Z", `2026-12-01T00:00:${String(i).padStart(2, "0")}.000Z`, ids[i]);
      const replay: ReplayArm | undefined = scenario === "replay" ? { view: { asOf: "2026-12-02T00:00:00.000Z", memoryFilter: { exclude: [ids[0]] } }, tools: ["recall"] } : undefined;
      const canRecall = scenario !== "without-recall";
      const task = "核对项目 A 的验收规则。";
      const told = scenario === "guest" ? await lessonsOfTask(app, { role: "guest", userId, spaceId: "project-a", task })
        : spec || replay ? await lessonsOfTask(app, { role: "assistant", spec, userId, spaceId: "project-a", task, replay })
        : await standingLessons(app, "project-a", userId, [own], canRecall);
      const prep = await prepareRun(app, { actor: spec ? { spec } : { role: scenario === "guest" ? "guest" : "assistant" }, userId, spaceId: "project-a", runId: null,
        ...(spec || replay ? { lessons: told.text, recallNote: told.recallNote, lessonIds: told.ids } : {}), replay,
        ...(canRecall ? {} : { denyTools: ["recall"] }) });
      tokens.push(prep.token);
      const payload: LessonsInput = { ...input(app, "environment"), tools: prep.tools, beneficiary: userId, told, canRecall: prep.tools.has("recall") };
      const actual = await contextInjection<"environment", LessonsInput>("memory.lessons", "environment")!.value.render(payload);
      const old = prep.system.match(/## 本人的偏好与以往经验[^\n]*\n\n[\s\S]*?(?=\n\n## |\n\n# |$)/)?.[0] ?? "";
      bytes(actual, old);
      expect(await contextPredicate<"environment", LessonsInput>("memory.lessonsAvailable", "environment")!.value(payload)).toBe(!!old);
      if (scenario === "replay") expect(told.ids).not.toContain(ids[0]);
      if (scenario === "conversation") expect(old).toContain("还有 1 条没列在这里");
      if (scenario === "without-recall") expect(old).not.toContain("没列在这里");
      if (scenario === "guest") expect(actual).toBe("");
    });

  it("lesson availability accounts for an empty set and a folder hint without repeating selection", async () => {
    const app = await setup();
    const payload: LessonsInput = { ...input(app, "environment"), told: { text: "", ids: [], recallNote: "还有几条经验可按目录查。" }, canRecall: false };
    const predicate = contextPredicate<"environment", LessonsInput>("memory.lessonsAvailable", "environment")!.value;
    const renderer = contextInjection<"environment", LessonsInput>("memory.lessons", "environment")!.value;
    expect(await predicate(payload)).toBe(false);
    expect(await renderer.render(payload)).toBe("");
    expect(await predicate({ ...payload, canRecall: true })).toBe(true);
    expect(await predicate({ ...payload, canRecall: true, told: { text: "", ids: [] } })).toBe(false);
  });

  it.each([true, false])("passive task/turn bytes match old format with precomputed citation-resolved hits: tools=%s", async withTools => {
    const app = await setup();
    const source = await upsertSource(app, { spaceId: "project-a", kind: "note", uri: "note/delivery", title: "配送规则", text: "项目 A 普通配送在七天内送达。" });
    const memories = [
      await remember(app, { spaceId: "project-a", kind: "fact", subject: "配送", content: `项目 A 的时限见 [规则](src:${source.id}#L1-L1)。`, validFrom: "2026-12-01T00:00:00.000Z" }),
      await remember(app, { spaceId: "project-a", kind: "experience", content: "验收先核对生效日期。", agent: "demo-checker", createdBy: "user" }),
    ];
    const hits = memories.map(memory => ({ memory, score: 0.9 }));
    const resolved = await resolvedHits(app, hits);
    const task: PassiveTaskInput = { ...input(app, "task"), hits: resolved, canRecall: withTools };
    const turn: PassiveTurnInput = { ...input(app, "turn"), hits: resolved, withTools };
    bytes(await contextInjection<"task", PassiveTaskInput>("memory.passive", "task")!.value.render(task), await passiveBlock(hits, "这次任务", withTools, app));
    bytes(await contextInjection<"turn", PassiveTurnInput>("memory.passive", "turn")!.value.render(turn), await recalledForTurn(app, hits, [], withTools, new Set()));
    // Replay-style hits retain their historical content and bypass current citation resolution.
    bytes(await contextInjection<"task", PassiveTaskInput>("memory.passive", "task")!.value.render({ ...task, hits }), await passiveBlock(hits, "这次任务", withTools));
  });

  it.each(["ordinary", "spec", "member", "guest", "replay"] as const)("passive slots retain old selection results: %s", async scenario => {
    const app = await setup();
    app.config.embeddings.provider = "local";
    setEmbedderForTests({ id: `local:${app.config.embeddings.model}`, embed: async texts => texts.map(() => new Float32Array([1, 0, 0, 0])) });
    const userId = scenario === "member" ? "member-a" : "owner";
    const spec = scenario === "spec" ? { ...agentSpecSchema.parse({ name: "demo-checker", description: "核对配送规则", tools: ["recall"] }), prompt: "核对验收规则。" } : undefined;
    const shared = await remember(app, { spaceId: "project-a", kind: "fact", content: "项目 A 的普通配送时限为七天。", userId });
    const own = await remember(app, { spaceId: "project-a", kind: "fact", content: "项目 A 配送验收按地区分组。", userId, agent: "demo-checker" });
    const other = await remember(app, { spaceId: "project-a", kind: "fact", content: "项目 A 配送详情仅供另一位成员查看。", userId: "other-member" });
    await embedPendingMemories(app);
    const replay: ReplayArm | undefined = scenario === "replay" ? { view: { asOf: "2026-12-02T00:00:00.000Z" }, tools: ["recall"] } : undefined;
    const prep = await prepareRun(app, { actor: spec ? { spec } : { role: scenario === "guest" ? "guest" : "assistant" }, userId,
      spaceId: "project-a", runId: null, replay });
    tokens.push(prep.token);
    const text = "核对项目 A 的配送时限。";
    // The task entrypoint suppresses passive selection for replay; turn selection keeps prep.recall.
    const taskHits = prep.recall && !replay ? await passiveRecall(app, { text, sourceSpaces: [prep.recall.sourceSpace], spaces: prep.recall.spaces,
      userId: prep.recall.userId, spec: prep.recall.own, exclude: new Set(prep.lessonIds) }) : [];
    const turnHits = await passiveForTurn(app, "test-run", `selection-${scenario}`, prep, text, false);
    for (const hits of [taskHits, turnHits]) {
      expect(hits.map(h => h.memory.id)).not.toContain(other.id);
      if (scenario === "spec") expect(hits.map(h => h.memory.id)).toContain(own.id);
      else expect(hits.map(h => h.memory.id)).not.toContain(own.id);
    }
    if (scenario === "guest") expect(turnHits).toEqual([]);
    else expect(turnHits.map(h => h.memory.id)).toContain(shared.id);
    if (scenario === "guest" || scenario === "replay") expect(taskHits).toEqual([]);
    else expect(taskHits.map(h => h.memory.id)).toContain(shared.id);
    const task: PassiveTaskInput = { ...input(app, "task"), beneficiary: userId, hits: await resolvedHits(app, taskHits), canRecall: prep.tools.has("recall") };
    const turn: PassiveTurnInput = { ...input(app, "turn"), beneficiary: userId, hits: await resolvedHits(app, turnHits), withTools: prep.tools.size > 0 };
    bytes(await contextInjection<"task", PassiveTaskInput>("memory.passive", "task")!.value.render(task), await passiveBlock(taskHits, "这次任务", task.canRecall, app));
    bytes(await contextInjection<"turn", PassiveTurnInput>("memory.passive", "turn")!.value.render(turn), await recalledForTurn(app, turnHits, [], turn.withTools, new Set()));
    expect(await contextPredicate<"task", PassiveTaskInput>("memory.passiveAvailable", "task")!.value(task)).toBe(taskHits.length > 0);
    expect(await contextPredicate<"turn", PassiveTurnInput>("memory.passiveAvailable", "turn")!.value(turn)).toBe(turnHits.length > 0);
  });

  it("turn selection deduplicates across continuing turns and resets on a new agent session", async () => {
    const app = await setup();
    app.config.embeddings.provider = "local";
    setEmbedderForTests({ id: `local:${app.config.embeddings.model}`, embed: async texts => texts.map(() => new Float32Array([1, 0, 0, 0])) });
    const fact = await remember(app, { spaceId: "project-a", kind: "fact", content: "项目 A 的普通配送时限为七天。" });
    await embedPendingMemories(app);
    const prep = await prepareRun(app, { actor: { role: "assistant" }, userId: "owner", spaceId: "project-a", runId: null });
    tokens.push(prep.token);
    const text = "核对项目 A 的配送时限。";
    const hits = await passiveForTurn(app, "test-run", "test-thread", prep, text, false);
    expect(hits.map(h => h.memory.id)).toEqual([fact.id]);
    const payload: PassiveTurnInput = { ...input(app, "turn"), hits: await resolvedHits(app, hits), withTools: true };
    bytes(await contextInjection<"turn", PassiveTurnInput>("memory.passive", "turn")!.value.render(payload), await recalledForTurn(app, hits, [], true, prep.tools));
    const empty = await passiveForTurn(app, "test-run", "test-thread", prep, text, true);
    expect(empty).toEqual([]);
    expect(await contextPredicate<"turn", PassiveTurnInput>("memory.passiveAvailable", "turn")!.value({ ...payload, hits: empty })).toBe(false);
    bytes(await contextInjection<"turn", PassiveTurnInput>("memory.passive", "turn")!.value.render({ ...payload, hits: empty }), await recalledForTurn(app, empty, [], true, prep.tools));
    expect((await passiveForTurn(app, "test-run", "test-thread", prep, text, false)).map(h => h.memory.id)).toEqual([fact.id]);
    const taskHits = await passiveRecall(app, { text, spaces: ["project-a"], userId: "owner", exclude: new Set([fact.id]) });
    expect(taskHits).toEqual([]);
    const task: PassiveTaskInput = { ...input(app, "task"), hits: taskHits, canRecall: true };
    expect(await contextPredicate<"task", PassiveTaskInput>("memory.passiveAvailable", "task")!.value(task)).toBe(false);
    bytes(await contextInjection<"task", PassiveTaskInput>("memory.passive", "task")!.value.render(task), await passiveBlock(taskHits, "这次任务", true, app));
  });

  it("task and turn predicates use their own payloads and render their own capability wording", async () => {
    const app = await setup();
    const memory = await remember(app, { spaceId: "project-a", kind: "fact", content: "项目 A 每周二发布。" });
    const task: PassiveTaskInput = { ...input(app, "task"), hits: [{ memory, score: 0.8 }], canRecall: false };
    const turn: PassiveTurnInput = { ...input(app, "turn"), hits: [], withTools: true };
    const taskPredicate = contextPredicate<"task", PassiveTaskInput>("memory.passiveAvailable", "task")!.value;
    const turnPredicate = contextPredicate<"turn", PassiveTurnInput>("memory.passiveAvailable", "turn")!.value;
    expect(await taskPredicate(task)).toBe(true);
    expect(await turnPredicate(turn)).toBe(false);
    expect(await taskPredicate({ ...task, hits: [] })).toBe(false);
    expect(await turnPredicate({ ...turn, hits: task.hits })).toBe(true);
    const taskText = await contextInjection<"task", PassiveTaskInput>("memory.passive", "task")!.value.render(task);
    const turnText = await contextInjection<"turn", PassiveTurnInput>("memory.passive", "turn")!.value.render({ ...turn, hits: task.hits });
    expect(taskText).toContain("按这次任务");
    expect(taskText).not.toContain("要核实或找更多用 recall");
    expect(turnText).toContain("按这条消息");
    expect(turnText).toContain("要核实或找更多用 recall");
    // These assignments are checked by npm run typecheck; slots and capability fields stay distinct.
    // @ts-expect-error A turn payload cannot replace the task payload.
    const wrongTask: PassiveTaskInput = turn;
    // @ts-expect-error A task payload cannot replace the turn payload.
    const wrongTurn: PassiveTurnInput = task;
    void wrongTask;
    void wrongTurn;
  });
});
