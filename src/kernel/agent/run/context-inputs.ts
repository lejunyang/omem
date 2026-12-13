// 运行和会话入口按槽取登记的注入实现：这里构造各槽的专有输入；取数的条件和时点照原入口。
import type { App } from "../../../core/app.ts";
import { contextDeclarations, contextInjection } from "../../modules/context-registry.ts";
import { matchesContextCondition, type ConditionInput } from "../../modules/context-conditions.ts";
import { runBeneficiary } from "../../identity/run-subjects.ts";
import type { InjectionInput, Slot } from "../../modules/context-types.ts";
import { listAgentSpecs, listSkills, skillsOutsideScope, skillUsable, spaceSkillNames } from "../prompt/specs.ts";
import type { AgentsIndexEnvironmentInput } from "../prompt/injection.ts";
import { groupOf, groupTitle, loadSkillGroups, skillEnabled } from "../../../context/skills/skill-groups.ts";
import { personalSkillLines } from "../../../context/skills/personal-skills.ts";
import { citeText } from "../../../context/sources/links/cite-anchors.ts";
import type { LessonsInput, PassiveTaskInput, PassiveTurnInput } from "../../../context/memory/injection.ts";
import type {
  SkillsIndexEnvironmentInput, SkillsMountedEnvironmentInput, SkillsPersonalEnvironmentInput, SkillsSuggestTaskInput, SkillsSuggestTurnInput,
} from "../../../context/skills/injection.ts";
import type { WorkSummaryColdInput, WorkSummaryTurnInput } from "../../../context/work/injection.ts";
import type { PeopleContextColdInput, PeopleContextPayload } from "../../../context/sources/injection.ts";
import type { FocusParts, ItemsFocusTurnInput } from "../../../context/items/injection.ts";
import type { MetricsFocusTurnInput } from "../../../context/metrics/focus-injection.ts";
import type { CasesFocusPayload, CasesFocusTurnInput } from "../../../loops/intake/focus-injection.ts";
import type { LessonSet } from "./lessons.ts";
import type { PreparedRun } from "./prepare.ts";

/** 各槽共有的输入；slot 和专有字段由调用点补上。 */
export type InjectionBase = Omit<InjectionInput, "slot"> & ConditionInput;

/** 运行一次定下的部分：受益人是交付归属，取数仍用入口自己的 userId。 */
export type ContextBase = Pick<InjectionInput, "runId" | "beneficiary" | "spaceId" | "readable">;

export function runContextBase(app: App, runId: string | null, userId: string, spaceId: string, readable: string[] | null): ContextBase {
  return { runId, beneficiary: runId ? runBeneficiary(app, runId) : userId, spaceId, readable };
}

export function injectionBase(app: App, prep: Pick<PreparedRun, "contextBase" | "tools" | "scene" | "capabilities">): InjectionBase {
  return { app, ...prep.contextBase, tools: prep.tools, scene: prep.scene, localTools: prep.capabilities.localTools };
}

function declared(id: string) {
  for (const { declaration } of contextDeclarations()) {
    const injection = declaration.read.injections.find(i => i.id === id);
    if (injection) return injection;
  }
}

/**
 * 当前槽登记的实现：先判声明的 when/tools/needs 和 predicate，不满足就是空段；入口按原次序同步拼接。
 * 种类没有登记这段注入时它不生效（空段）；声明了这个槽却没有绑定实现时直接报错，不退回旧函数。
 */
export function injected<S extends Slot, I extends InjectionInput<S> & ConditionInput>(id: string, input: I): string {
  const injection = declared(id);
  if (!injection) return "";
  if (!injection.slots.includes(input.slot)) throw new Error(`context 注入 ${id} 没有声明槽 ${input.slot}`);
  const binding = contextInjection<S, I>(id, input.slot);
  if (!binding) throw new Error(`context 注入 ${id} 槽 ${input.slot} 没有登记实现`);
  if (binding.value.mode === "async") throw new Error(`context 注入 ${id} 槽 ${input.slot} 是 async 端口，运行和会话入口同步拼接`);
  return matchesContextCondition(injection.condition ?? {}, input.slot, input) ? binding.value.render(input) as string : "";
}

/** 声明里该段的字数预算（焦点子段的份额）。 */
export function declaredBudget(id: string): number {
  const budget = declared(id)?.budgets?.find(b => b.unit === "chars");
  if (!budget) throw new Error(`context 注入 ${id} 没有声明字数预算`);
  return budget.max;
}

type Mounted = SkillsMountedEnvironmentInput["mounted"][number];
type SkillIndex = Pick<SkillsIndexEnvironmentInput, "entries" | "groups">;

/** 这些空间挂载的技能和各自的用途空间（与 spaceSkillsText 同一取数）。 */
function mountedSkills(app: App, spaces: readonly { name: string; settings: Record<string, unknown> }[]): Mounted[] {
  const by = new Map<string, string[]>();
  for (const sp of spaces) for (const n of spaceSkillNames(sp.settings)) by.set(n, [...(by.get(n) ?? []), sp.name]);
  const groups = loadSkillGroups(app);
  return listSkills(app).filter((s) => by.has(s.name) && skillUsable(app, s) && skillEnabled(groups, s.name))
    .map(s => ({ name: s.name, description: s.description, spaces: by.get(s.name)! }));
}

/** 技能目录的条目和分组（与 skillIndex 同一取数）。 */
function skillIndexInput(app: App, mounted: readonly string[], outside: ReadonlySet<string>): SkillIndex {
  const groups = loadSkillGroups(app, outside);
  const entries = listSkills(app, { exclude: outside }).filter((s) => skillUsable(app, s) && skillEnabled(groups, s.name) && !mounted.includes(s.name))
    .map((s) => ({ name: s.name, description: s.description, group: groupOf(groups, s.name) }));
  return { entries, groups: Object.fromEntries(entries.filter(s => s.group).map(s => [s.group!, {
    title: groupTitle(groups, s.group!), description: groups.groups[s.group!]?.description?.trim() || "" }])) };
}

/** memory.lessons 的专有输入：除了预算好的 told，另带入口实际的取数用户和经验归属（own = spec?.name ?? roleName）。 */
export type LessonsEntryInput = LessonsInput & { userId: string; own: string };

export type EnvironmentInputs = {
  told: LessonSet; canRecall: boolean; own: string;
  skillSpaces: readonly { name: string; settings: Record<string, unknown> }[]; namedSkills?: string[]; skillsOutside?: ReadonlySet<string>; compact: boolean;
  userId: string; guest: boolean; boardAccess: boolean; shadow: boolean; replay: boolean;
  roleName: string; spec: AgentsIndexEnvironmentInput["spec"]; agentUse: string;
};

/**
 * environment 槽的五段，按 prepareRun 原来的位置各自拼进环境说明。目录、个人技能和档案目录仍按原入口的条件才去读；
 * mountedNames 另给技能目录排除和逐条建议的已告知集合用。
 */
export function environmentBlocks(base: InjectionBase, input: EnvironmentInputs) {
  const { app, tools } = base;
  const env = { ...base, slot: "environment" as const };
  const { guest, boardAccess, shadow, replay, namedSkills } = input;
  const mounted = !tools.has("read_skill") ? [] : mountedSkills(app, input.skillSpaces);
  const mountedNames = mounted.map(s => s.name);
  const index = !tools.has("read_skill") ? { entries: [], groups: {} } : skillIndexInput(app, mountedNames, input.skillsOutside ?? skillsOutsideScope(app, namedSkills, []));
  // The person's own skills (personal-skills.ts), in runs for them only: not a guest's turn, a borrowed device, a shadow run or a replay arm.
  const personalSkills = !tools.has("read_skill") || guest || boardAccess || shadow || replay ? "" : personalSkillLines(app, input.userId);
  const agents = input.roleName === "assistant" && !input.spec && input.agentUse ? listAgentSpecs(app) : [];
  return {
    mountedNames,
    lessons: injected<"environment", LessonsEntryInput & ConditionInput>("memory.lessons", { ...env, userId: input.userId, own: input.own, told: input.told, canRecall: input.canRecall }),
    mounted: injected<"environment", SkillsMountedEnvironmentInput & ConditionInput>("skills.mounted", { ...env, mounted }),
    skills: injected<"environment", SkillsIndexEnvironmentInput & ConditionInput>("skills.index", { ...env, ...index, namedSkills, compact: input.compact }),
    ownSkills: injected<"environment", SkillsPersonalEnvironmentInput & ConditionInput>("skills.personal", { ...env, personalSkills, guest, boardAccess, shadow, replay }),
    agents: injected<"environment", AgentsIndexEnvironmentInput & ConditionInput>("agents.index", { ...env, roleName: input.roleName, spec: input.spec, agentUse: input.agentUse, agents }),
  };
}

type Hits = PassiveTaskInput["hits"];

/** 命中记忆里的引用按现在的材料改写（原 passiveBlock 带 app 时的做法）。 */
function cited(app: App, hits: Hits): Hits {
  return hits.map((h) => ({ ...h, memory: { ...h.memory, content: citeText(app, `mem:${h.memory.id}`, h.memory.content, { footer: false }) } }));
}

/** task 槽：相关记忆和相近技能，接在任务正文后面。 */
export function taskBlocks(base: InjectionBase, input: { task: string; hits: Hits; canRecall: boolean; suggest: boolean; replay: boolean; skillHits: SkillsSuggestTaskInput["taskHits"] }): string[] {
  const task = { ...base, slot: "task" as const, task: input.task };
  return [
    injected<"task", PassiveTaskInput & ConditionInput>("memory.passive", { ...task, hits: cited(base.app, input.hits), canRecall: input.canRecall }),
    injected<"task", SkillsSuggestTaskInput & ConditionInput>("skills.suggest", { ...task, suggest: input.suggest, replay: input.replay, taskHits: input.skillHits }),
  ];
}

/** cold 槽：新会话背景里的本人近况和群与人的画像。 */
export function coldBlocks(base: InjectionBase, work: Pick<WorkSummaryColdInput, "ownerTurn" | "hasItem" | "inject" | "brief">,
  people: { chatId: string; hasReader: boolean; context: PeopleContextPayload | null }): string[] {
  const cold = { ...base, slot: "cold" as const };
  return [
    injected<"cold", WorkSummaryColdInput & ConditionInput>("work.summary", { ...cold, ...work }),
    injected<"cold", PeopleContextColdInput & ConditionInput>("people.context", { ...cold, chatId: people.chatId, hasReader: people.hasReader,
      context: people.context ?? { parts: [], left: 0, heading: false } }),
  ].filter(Boolean);
}

/** turn 槽：这条消息相关的记忆和技能，两段之间空一行。 */
export function turnRecalled(base: InjectionBase, input: { hits: Hits; withTools: boolean; skillSuggest: boolean; replay: boolean; text: string; skillHits: SkillsSuggestTurnInput["hits"] }): string {
  const turn = { ...base, slot: "turn" as const };
  return [
    injected<"turn", PassiveTurnInput & ConditionInput>("memory.passive", { ...turn, hits: cited(base.app, input.hits), withTools: input.withTools }),
    injected<"turn", SkillsSuggestTurnInput & ConditionInput>("skills.suggest", { ...turn, skillSuggest: input.skillSuggest, replay: input.replay,
      text: input.text, withTools: input.withTools, hits: input.skillHits }),
  ].filter(Boolean).join("\n\n");
}

/** turn 槽：会话开始后近况重新整理过时重发。 */
export function workTurn(base: InjectionBase, input: Omit<WorkSummaryTurnInput, keyof InjectionInput>): string {
  return injected<"turn", WorkSummaryTurnInput & ConditionInput>("work.summary", { ...base, slot: "turn", ...input });
}

/** 焦点的组合与两个子段。 */
export function itemsFocusText(base: InjectionBase, parts: FocusParts): string {
  return injected<"turn", ItemsFocusTurnInput & ConditionInput>("items.focus", { ...base, slot: "turn", ...parts });
}

export function metricsFocusText(base: InjectionBase, flagged: readonly string[]): string {
  return injected<"turn", MetricsFocusTurnInput & ConditionInput>("metrics.focus", { ...base, slot: "turn", flagged });
}

export function casesFocusText(base: InjectionBase, context: CasesFocusPayload | null): string {
  return injected<"turn", CasesFocusTurnInput & ConditionInput>("cases.focus", { ...base, slot: "turn", context });
}
