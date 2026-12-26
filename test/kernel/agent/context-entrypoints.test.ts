import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { testApp } from "../../helpers.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { accessibleSpaces, addMember, createUser } from "../../../src/core/users.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { agentSpecSchema } from "../../../src/kernel/agent/prompt/specs.ts";
import { prepareRun } from "../../../src/kernel/agent/run/prepare.ts";
import { standingLessons } from "../../../src/kernel/agent/run/lessons.ts";
import { focusBlock } from "../../../src/kernel/agent/session/turn-focus.ts";
import { itemFocus } from "../../../src/kernel/agent/session/turn-context.ts";
import { revokeToolToken } from "../../../src/agents/tools.ts";
import {
  clearContextRegistryForTests, contextDeclarations, contextInjection, contextPredicate,
  registerContext, registerContextInjection, registerContextPredicate,
} from "../../../src/kernel/modules/context-registry.ts";
import type { InjectionInput, Slot } from "../../../src/kernel/modules/context-types.ts";
import type {
  CasesFocusEntryInput, ItemsFocusEntryInput, LessonsEntryInput, MetricsFocusEntryInput, OpeningTaskEntryInput, OpeningTurnEntryInput, PassiveTaskEntryInput, PassiveTurnEntryInput,
  PeopleContextColdEntryInput, SkillsIndexEntryInput, SkillsMountedEntryInput, SkillsPersonalEntryInput, SkillsSuggestTaskEntryInput,
  SkillsSuggestTurnEntryInput, WorkSummaryColdEntryInput, WorkSummaryTurnEntryInput,
} from "../../../src/kernel/agent/run/context-inputs.ts";
import type { LessonsInput, PassiveTaskInput, PassiveTurnInput } from "../../../src/context/memory/injection.ts";
import type {
  SkillsIndexEnvironmentInput, SkillsMountedEnvironmentInput, SkillsPersonalEnvironmentInput, SkillsSuggestTaskInput, SkillsSuggestTurnInput,
} from "../../../src/context/skills/injection.ts";
import type { WorkSummaryColdInput, WorkSummaryTurnInput } from "../../../src/context/work/injection.ts";
import type { OpeningTaskInput, OpeningTurnInput } from "../../../src/context/search/opening/injection.ts";
import type { PeopleContextColdInput } from "../../../src/context/sources/injection.ts";
import type { ItemsFocusTurnInput } from "../../../src/context/items/injection.ts";
import type { CasesFocusTurnInput } from "../../../src/loops/intake/focus-injection.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { assignRun } from "../../../src/kernel/identity/run-subjects.ts";
import type { MetricsFocusTurnInput } from "../../../src/context/metrics/focus-injection.ts";
import { generatePrompt } from "./context-prompt-helpers.ts";

/**
 * The entries define their payloads structurally (the kernel does not import the providers' types); this only
 * compiles while every payload has each field its provider's input reads, with a fitting type.
 */
type Fits<Provider, Entry extends Provider> = Entry;
type EntryPayloadsFit = [
  Fits<LessonsInput, LessonsEntryInput>,
  Fits<SkillsMountedEnvironmentInput, SkillsMountedEntryInput>,
  Fits<SkillsIndexEnvironmentInput, SkillsIndexEntryInput>,
  Fits<SkillsPersonalEnvironmentInput, SkillsPersonalEntryInput>,
  Fits<PassiveTaskInput, PassiveTaskEntryInput>,
  Fits<SkillsSuggestTaskInput, SkillsSuggestTaskEntryInput>,
  Fits<WorkSummaryColdInput, WorkSummaryColdEntryInput>,
  Fits<PeopleContextColdInput, PeopleContextColdEntryInput>,
  Fits<PassiveTurnInput, PassiveTurnEntryInput>,
  Fits<SkillsSuggestTurnInput, SkillsSuggestTurnEntryInput>,
  Fits<WorkSummaryTurnInput, WorkSummaryTurnEntryInput>,
  Fits<ItemsFocusTurnInput, ItemsFocusEntryInput>,
  Fits<MetricsFocusTurnInput, MetricsFocusEntryInput>,
  Fits<CasesFocusTurnInput, CasesFocusEntryInput>,
  Fits<OpeningTaskInput, OpeningTaskEntryInput>,
  Fits<OpeningTurnInput, OpeningTurnEntryInput>,
];

type App = Awaited<ReturnType<typeof testApp>>;
const apps: App[] = [];
const tokens: string[] = [];
let restore: (() => void) | undefined;

// The first app loads the real declarations and bindings (app/context-code.ts); each test copies them.
beforeAll(async () => { (await testApp()).db.close(); });
afterEach(async () => {
  for (const token of tokens.splice(0)) await revokeToolToken(token);
  for (const app of apps.splice(0)) app.db.close();
  restore?.();
  restore = undefined;
});

/**
 * The loaded registry again, with one (injection, slot) replaced by a stub that records its payload (its
 * predicate then always passes), or with no implementation at all for it (`stub: null`).
 */
function swap<I extends InjectionInput>(id: string, slot: Slot, stub: ((input: I) => string) | null) {
  const contexts = contextDeclarations();
  const bound = contexts.flatMap(({ declaration }) => declaration.read.injections.flatMap(injection => injection.slots.map(s => ({
    injection, slot: s, renderer: contextInjection(injection.id, s)!,
    predicate: injection.condition?.predicate ? contextPredicate(injection.condition.predicate, s)! : undefined,
  }))));
  restore = clearContextRegistryForTests();
  for (const { owner, declaration } of contexts) registerContext(owner, [declaration]);
  const predicates = new Set<string>();
  const seen: I[] = [];
  for (const b of bound) {
    const swapped = b.injection.id === id && b.slot === slot;
    if (!swapped) registerContextInjection(b.renderer.owner, b.injection.id, b.slot, b.renderer.inputName, b.renderer.value);
    else if (stub) registerContextInjection("test", id, slot, b.renderer.inputName, { mode: "sync", render: (input: I) => { seen.push(input); return stub(input); } });
    const predicateId = b.injection.condition?.predicate;
    if (!predicateId || predicates.has(`${predicateId}|${b.slot}`)) continue;
    predicates.add(`${predicateId}|${b.slot}`);
    registerContextPredicate(b.predicate!.owner, predicateId, b.slot, b.predicate!.inputName, swapped && stub ? () => true : b.predicate!.value);
  }
  return seen;
}

async function setup() {
  const app = await testApp();
  apps.push(app);
  app.baseUrl = "http://127.0.0.1:1";
  app.config.embeddings.provider = "none";
  app.config.agents.ownSandbox.mode = "off";
  app.config.agents.default = "fake";
  app.config.agents.profiles = [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: {}, idleTimeoutMs: 60000 }];
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
  await createUser(app, { id: "xiaowang", name: "小王", role: "member" });
  await addMember(app, "project-a", "xiaowang", "editor");
  await remember(app, { spaceId: "project-a", kind: "preference", content: "本人：验收结果按项写。", userId: "owner", createdBy: "user" });
  await remember(app, { spaceId: "project-a", kind: "preference", content: "小王：验收结果先写结论。", userId: "xiaowang", createdBy: "user" });
  return app;
}

async function prepare(app: App, input: Partial<Parameters<typeof prepareRun>[1]> = {}) {
  const prep = await prepareRun(app, { actor: { role: "assistant" }, spaceId: "project-a", runId: null, ...input });
  tokens.push(prep.token);
  return prep;
}

describe("入口的专有输入", () => {
  it("和提供方的输入类型对得上（由 npm run typecheck 核对 EntryPayloadsFit）", () => {
    const checked: EntryPayloadsFit["length"] = 16;
    expect(checked).toBe(16);
  });
});

describe("运行入口经登记表取 environment 段", () => {
  it("换成桩后 system 跟着变，段的标题和位置由入口保留", async () => {
    const app = await setup();
    const before = (await prepare(app, { userId: "owner" })).system;
    expect(before).toContain("本人：验收结果按项写。");
    const seen = swap<LessonsEntryInput>("memory.lessons", "environment", () => "## 桩：偏好\n\n记忆桩");
    const after = (await prepare(app, { userId: "owner" })).system;
    expect(seen).toHaveLength(1);
    expect(after).not.toContain("本人：验收结果按项写。");
    // In the environment, after the space and before the next section, where the preferences were.
    expect(after).toMatch(/\n- 当前空间：project-a[\s\S]*\n\n## 桩：偏好\n\n记忆桩(\n\n## |$)/);
  });

  it("专有输入：userId、own、canRecall 取自入口的真实值，成员的运行拿到成员", async () => {
    const app = await setup();
    const seen = swap<LessonsEntryInput>("memory.lessons", "environment", () => "");
    const owner = await prepare(app, { userId: "owner" });
    const member = await prepare(app, { userId: "xiaowang" });
    const [ownerInput, memberInput] = seen;
    expect(ownerInput).toMatchObject({ slot: "environment", userId: "owner", own: ["assistant"], beneficiary: "owner", spaceId: "project-a", canRecall: true });
    expect(ownerInput.tools).toBe(owner.tools);
    expect(ownerInput.told).toEqual(await standingLessons(app, "project-a", "owner", ["assistant"], true));
    expect(memberInput).toMatchObject({ userId: "xiaowang", own: ["assistant"], beneficiary: "xiaowang", canRecall: member.tools.has("recall") });
    expect(memberInput.readable).toEqual(member.contextBase.readable);
    expect(memberInput.told).toEqual(await standingLessons(app, "project-a", "xiaowang", ["assistant"], member.tools.has("recall")));
    expect(memberInput.told.text).toContain("小王：验收结果先写结论。");
    expect(memberInput.told.text).not.toContain("本人：");

    // own = spec?.name ?? roleName: the profile's own experience is chosen by its name.
    await remember(app, { spaceId: "project-a", kind: "experience", content: "核对员：先对生效日期。", agent: "demo-checker", userId: "owner", createdBy: "user" });
    const spec = { ...agentSpecSchema.parse({ name: "demo-checker", description: "核对项目 A", tools: ["recall"] }), prompt: "核对验收规则。" };
    await prepare(app, { actor: { spec }, userId: "owner" });
    expect(seen[2]).toMatchObject({ userId: "owner", own: ["demo-checker"] });
    expect(seen[2].told.text).toContain("核对员：先对生效日期。");
    expect(ownerInput.told.text).not.toContain("核对员");

    // canRecall is the trimmed tool set's recall.
    const denied = await prepare(app, { userId: "owner", denyTools: ["recall"] });
    expect(denied.tools.has("recall")).toBe(false);
    expect(seen[3]).toMatchObject({ userId: "owner", own: ["assistant"], canRecall: false });
  });

  it("受益人和取数用户不同时，userId 是入口的取数用户，beneficiary 仍是交付归属", async () => {
    const app = await setup();
    const seen = swap<LessonsEntryInput>("memory.lessons", "environment", () => "");
    // A rule borrowing the member's identity only: delivered to the owner, fetched as the member.
    const r = await createRun(app, { kind: "agent", title: "核对项目 A", spaceId: "project-a", userId: "owner" });
    await assignRun(app, r.id, "xiaowang");
    try {
      const prep = await prepare(app, { runId: r.id, userId: "xiaowang" });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ runId: r.id, beneficiary: "owner", userId: "xiaowang", own: ["assistant"], canRecall: prep.tools.has("recall") });
      expect(seen[0].told).toEqual(await standingLessons(app, "project-a", "xiaowang", ["assistant"], prep.tools.has("recall")));
    } finally {
      await assignRun(app, r.id, null);
    }
  });

  it("声明了的槽没有登记实现时报清楚的错", async () => {
    const app = await setup();
    swap("memory.lessons", "environment", null);
    await expect(() => prepare(app, { userId: "owner" })).rejects.toThrow("context 注入 memory.lessons 槽 environment 没有登记实现");
  });
});

describe("会话焦点经登记表取组合与子段", () => {
  async function focusOf(app: App, userId: string) {
    const item = await upsertItem(app, undefined, { title: "核对配送时限", userId, spaceId: "project-a" });
    return itemFocus(app, item, "explicit", null);
  }

  it("组合换成桩后焦点文本、hash 跟着变", async () => {
    const app = await setup();
    const focus = await focusOf(app, "owner");
    const real = await focusBlock(app, focus, "owner");
    swap("items.focus", "turn", () => "# 桩：焦点");
    const stubbed = await focusBlock(app, focus, "owner");
    expect(stubbed.text).toBe("# 桩：焦点");
    expect(stubbed.hash).not.toBe(real.hash);
  });

  it("成员的焦点子段拿到成员的 id 和可见空间", async () => {
    const app = await setup();
    const seen = swap<MetricsFocusTurnInput>("metrics.focus", "turn", () => "越过门槛 · 桩");
    const block = await focusBlock(app, await focusOf(app, "xiaowang"), "xiaowang");
    expect(seen[0]).toMatchObject({ slot: "turn", beneficiary: "xiaowang", flagged: [] });
    expect(seen[0].readable).toEqual(await accessibleSpaces(app, "xiaowang"));
    expect(block.text).toContain("越过门槛 · 桩");
    expect(block.blocks.map(b => b.name)).toContain("指标");
  });
});

describe("任务和会话入口经登记表取 task / cold / turn 段", () => {
  it.each([
    { branch: "task-with-vectors", id: "skills.suggest", slot: "task" },
    { branch: "task-without-vectors", id: "memory.passive", slot: "task" },
    { branch: "task-without-vectors", id: "search.opening", slot: "task" },
    { branch: "session-first", id: "work.summary", slot: "cold" },
    { branch: "session-first", id: "memory.passive", slot: "turn" },
    { branch: "session-first", id: "search.opening", slot: "turn" },
    { branch: "session-first", id: "skills.suggest", slot: "turn" },
  ] as const)("$branch：$id $slot 换成桩后发给模型的消息跟着变", async ({ branch, id, slot }) => {
    const stub = `桩：${id} ${slot}`;
    const seen = swap(id, slot, () => stub);
    const { receipts } = await generatePrompt(branch);
    expect(seen.length).toBeGreaterThan(0);
    expect(receipts[0].message).toContain(stub);
    expect(seen[0].beneficiary).toBe("owner");
  }, 60_000);

  it("会话里成员的 turn 段拿到成员的 id", async () => {
    const seen = swap("memory.passive", "turn", () => "桩：成员");
    const { receipts } = await generatePrompt("member");
    expect(receipts[0].message).toContain("桩：成员");
    expect(seen[0].beneficiary).toBe("demo-member");
  }, 60_000);
});
