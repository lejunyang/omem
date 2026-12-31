import { seqFilter } from "../../../src/core/seq.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bindSkillInjections } from "../../../src/context/skills/injection.ts";
import type {
  SkillsIndexEnvironmentInput, SkillsMountedEnvironmentInput, SkillsPersonalEnvironmentInput,
  SkillsSuggestTaskInput, SkillsSuggestTurnInput,
} from "../../../src/context/skills/injection.ts";
import { contextDeclarations } from "../../../src/context/skills/context.ts";
import { loadSkillGroups, groupOf, groupTitle, saveSkillGroups, skillEnabled } from "../../../src/context/skills/skill-groups.ts";
import { personalSkillLines, savePersonalSkill } from "../../../src/context/skills/personal-skills.ts";
import { skillBlock, skillSuggestReady } from "../../../src/context/skills/skill-suggest.ts";
import type { SkillHit } from "../../../src/context/skills/skill-suggest.ts";
import { listSkills, saveSkill, skillIndex, skillUsable, spaceSkillsText } from "../../../src/kernel/agent/prompt/specs.ts";
import { taskWithHints } from "../../../src/kernel/agent/run/prepare.ts";
import { recalledForTurn } from "../../../src/kernel/agent/session/recall.ts";
import {
  clearContextRegistryForTests, contextInjection, contextPredicate, registerContext, sealContextBindings,
} from "../../../src/kernel/modules/context-registry.ts";
import type { InjectionInput, Slot } from "../../../src/kernel/modules/context-types.ts";
import { testApp } from "../../helpers.ts";
import { contextDeclarations as agents } from "../../../src/kernel/agent/prompt/context.ts";
import { bindAgentInjections } from "../../../src/kernel/agent/prompt/injection.ts";

let restore: () => void;
let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  restore = clearContextRegistryForTests();
  registerContext("agents", agents);
  bindAgentInjections();
  registerContext("skills", contextDeclarations);
  bindSkillInjections();
  app = await testApp();
});
afterEach(() => { app.db.close(); restore(); });

function common<S extends Slot>(slot: S): InjectionInput<S> {
  return { slot, app, runId: null, beneficiary: "owner", spaceId: "personal", readable: null, tools: new Set(["read_skill"]), scene: [] };
}
async function render<S extends Slot, I extends InjectionInput<S>>(id: string, input: I): Promise<Awaited<string | Promise<string>>> {
  const declaration = contextDeclarations[0].read.injections.find(i => i.id === id)!;
  if (declaration.condition?.tools?.some(row => !row.some(t => input.tools.has(t)))) return "";
  const predicate = declaration.condition?.predicate;
  if (predicate && !await contextPredicate<S, I>(predicate, input.slot)!.value(input)) return "";
  return await contextInjection<S, I>(id, input.slot)!.value.render(input);
}
const bytes = (actual: string, expected: string) => {
  expect(Buffer.from(actual, "utf8")).toEqual(Buffer.from(expected, "utf8"));
};
const sample = (name: string) => ({ name, description: `项目 A 的 ${name} 做法`, body: "按清单核对。" });
async function indexInput(names?: string[], compact = false, mounted: string[] = [], outside = new Set<string>()): Promise<SkillsIndexEnvironmentInput> {
  const groups = loadSkillGroups(app, outside);
  const entries = (await seqFilter(listSkills(app, { exclude: outside }), async s => await skillUsable(app, s) && skillEnabled(groups, s.name) && !mounted.includes(s.name)))
    .map(s => ({ name: s.name, description: s.description, group: groupOf(groups, s.name) }));
  return { ...common("environment"), entries, groups: Object.fromEntries(entries.filter(s => s.group).map(s => [s.group!, {
    title: groupTitle(groups, s.group!), description: groups.groups[s.group!]?.description?.trim() || "",
  }])), namedSkills: names, compact };
}

it("技能五槽 input 名与声明一致，同步绑定齐全，seal 通过", () => {
  expect(sealContextBindings).not.toThrow();
  for (const declaration of contextDeclarations[0].read.injections) for (const slot of declaration.slots) {
    const binding = contextInjection(declaration.id, slot)!;
    expect(binding.inputName).toBe(declaration.inputs[slot]);
    expect(binding.value.mode).toBe("sync");
    if (declaration.condition?.predicate) expect(contextPredicate(declaration.condition.predicate, slot)!.inputName).toBe(declaration.inputs[slot]);
  }
  expect(contextPredicate("skills.mounted", "environment")).toBeUndefined();
});

describe("environment 目录字节对照", () => {
  it.each([{ names: undefined }, { names: [] }, { names: ["own", "grouped-0"] }])("完整/压缩目录，namedSkills=$names", async ({ names }) => {
    for (const name of ["own", "loose", ...Array.from({ length: 9 }, (_, i) => `grouped-${i}`), "z-group", "disabled", "hidden", "mounted"]) await saveSkill(app, sample(name), "user");
    saveSkillGroups(app, { groups: {
      methods: { title: "方法目录", description: "  按用途核对  ", enabled: true },
      other: { enabled: true }, empty: { enabled: true },
    }, skills: { ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`grouped-${i}`, { group: "methods" }])),
      "z-group": { group: "other" }, disabled: { enabled: false }, hidden: { group: "empty" } } });
    const outside = new Set(["hidden"]);
    for (const compact of [false, true]) {
      const input = await indexInput(names, compact, ["mounted"], outside);
      bytes(await render("skills.index", input), await skillIndex(app, names, ["mounted"], outside, compact));
      expect(await render("skills.index", input)).not.toContain("disabled");
      expect(await render("skills.index", input)).not.toContain("hidden");
      expect(await render("skills.index", input)).not.toContain("mounted");
    }
  });

  it("缺向量保持完整目录，预计算之后 renderer 不读设置和目录", async () => {
    await saveSkill(app, sample("own"), "user");
    expect(await skillSuggestReady(app)).toBe(false);
    const input = await indexInput();
    const old = await skillIndex(app);
    input.app = new Proxy(app, { get() { throw new Error("renderer 不得读 App"); } });
    bytes(await render("skills.index", input), old);
    bytes(await render("skills.index", input), "- own：项目 A 的 own 做法");
  });

  it("分组无描述时保留前八项和等字，空目录和回放全部隐藏为空", async () => {
    for (let i = 0; i < 9; i++) await saveSkill(app, sample(`method-${i}`), "user");
    saveSkillGroups(app, { groups: { methods: { enabled: true } }, skills: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`method-${i}`, { group: "methods" }])) });
    bytes(await render("skills.index", await indexInput()), await skillIndex(app));
    expect(await render("skills.index", await indexInput())).toContain("method-7 等");
    const outside = new Set(listSkills(app).map(s => s.name));
    bytes(await render("skills.index", await indexInput(undefined, false, [], outside)), await skillIndex(app, undefined, [], outside));
    bytes(await render("skills.index", await indexInput(undefined, false, [], outside)), "");
  });

  it("挂载技能列出多个空间，目录排除已挂载条目，工具关闭为空", async () => {
    await saveSkill(app, sample("mounted"), "user");
    const spaces = [{ id: "project-a", name: "项目 A", settings: { skills: ["mounted"] } }, { id: "repo-a", name: "仓库 A", settings: { skills: ["mounted"] } }];
    const old = await spaceSkillsText(app, spaces);
    const input: SkillsMountedEnvironmentInput = { ...common("environment"), mounted: [{ ...sample("mounted"), spaces: spaces.map(s => s.name) }] };
    bytes(await render("skills.mounted", input), old.text);
    expect(old.names).toEqual(["mounted"]);
    bytes(await render("skills.index", await indexInput(undefined, false, old.names)), await skillIndex(app, undefined, old.names));
    bytes(await render("skills.mounted", { ...input, tools: new Set() }), "");
    bytes(await render("skills.mounted", { ...input, mounted: [] }), (await spaceSkillsText(app, [])).text);
  });

  it("个人技能沿用原格式，guest/board/shadow/replay 各自隐藏", async () => {
    savePersonalSkill(app, "owner", sample("personal-method"), "user");
    const input: SkillsPersonalEnvironmentInput = { ...common("environment"), personalSkills: await personalSkillLines(app, "owner"), guest: false, boardAccess: false, shadow: false, replay: false };
    bytes(await render("skills.personal", input), await personalSkillLines(app, "owner"));
    expect(input.personalSkills).toContain("personal-method");
    for (const flag of ["guest", "boardAccess", "shadow", "replay"] as const) bytes(await render("skills.personal", { ...input, [flag]: true }), "");
    bytes(await render("skills.personal", { ...input, tools: new Set() }), "");
    bytes(await render("skills.personal", { ...input, personalSkills: "" }), "");
  });
});

describe("skills.suggest 两槽独立", () => {
  const hits: SkillHit[] = Array.from({ length: 4 }, (_, i) => ({ name: `method-${i}`, description: "字".repeat(120 + i), group: i === 0 ? "methods" : undefined, score: 1 }));
  const task = (): SkillsSuggestTaskInput => ({ ...common("task"), suggest: true, replay: false, taskHits: hits });
  const turn = (): SkillsSuggestTurnInput => ({ ...common("turn"), skillSuggest: true, replay: false, text: "核对项目 A", withTools: true, hits: hits.slice(1) });

  it("task 用任务标题，turn 用消息标题和自己的命中", async () => {
    bytes(await render("skills.suggest", task()), taskWithHints("", "", hits, task().tools));
    bytes(await render("skills.suggest", turn()), await recalledForTurn(app, [], turn().hits, true, turn().tools));
    expect(await render("skills.suggest", task())).toContain("按这次任务自动找到的");
    expect(await render("skills.suggest", turn())).toContain("按这条消息自动找到的");
    expect(await render("skills.suggest", turn())).not.toContain("method-0");
    expect(await render("skills.suggest", task())).toContain("method-0（分组 methods）");
    expect(await render("skills.suggest", task())).not.toContain("字".repeat(121));
    expect(await render("skills.suggest", task())).toContain(`${"字".repeat(120)}…`);
  });

  it("预算沿用已选命中，120 字边界、空命中与两槽各自条数不变", async () => {
    for (const count of [0, 1, 4, 6]) {
      const selected = Array.from({ length: count }, (_, i) => ({ name: `selected-${i}`, description: "字".repeat(120), score: 1 }));
      bytes(await render("skills.suggest", { ...task(), taskHits: selected }), skillBlock(selected, "这次任务"));
      bytes(await render("skills.suggest", { ...turn(), hits: selected }), skillBlock(selected));
      expect((await render("skills.suggest", { ...task(), taskHits: selected })).match(/^- selected-/gm)?.length ?? 0).toBe(count);
    }
  });

  it("task/turn 分别判 readiness、replay、工具，turn 另判消息与 withTools", async () => {
    for (const patch of [{ suggest: false }, { replay: true }, { tools: new Set<string>() }]) bytes(await render("skills.suggest", { ...task(), ...patch }), "");
    for (const patch of [{ skillSuggest: false }, { replay: true }, { tools: new Set<string>() }, { text: " \n " }, { withTools: false }]) bytes(await render("skills.suggest", { ...turn(), ...patch }), "");
    bytes(await render("skills.suggest", { ...task(), task: "" }), skillBlock(hits, "这次任务"));
    bytes(await render("skills.suggest", { ...turn(), task: "" }), skillBlock(turn().hits));
    expect(contextInjection("skills.suggest", "task")!.value).not.toBe(contextInjection("skills.suggest", "turn")!.value);
    expect(contextPredicate("skills.suggest", "task")!.value).not.toBe(contextPredicate("skills.suggest", "turn")!.value);
  });
});
