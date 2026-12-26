// 运行和会话入口按槽取登记的注入实现：这里构造各槽的专有输入；取数的条件和时点照原入口。
import { maybe, seqFilter, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { contextDeclarations, contextInjection, taskSkills } from "../../modules/context-registry.ts";
import { matchesContextCondition, type ConditionInput } from "../../modules/context-conditions.ts";
import { contextActive } from "../../modules/context-state.ts";
import { observeInjectionRender } from "../../base/diagnostics/injection-observability.ts";
import { carryInjection } from "../../base/diagnostics/injection-uses.ts";
import { runBeneficiary } from "../../identity/run-subjects.ts";
import type { InjectionInput, Slot } from "../../modules/context-types.ts";
import { listAgentSpecs, mountedSkills, readSkill, skillIndexEntries, skillsOutsideScope } from "../prompt/specs.ts";
import type { AgentsIndexEnvironmentInput, AgentsSkillsEnvironmentInput } from "../prompt/injection.ts";
import type { AnswerStyle } from "../answer/choose.ts";
import type { AnswerAudienceTaskInput, AnswerAudienceTurnInput, AnswerTemplateEnvironmentInput } from "../answer/injection.ts";
import type { AnswerSeen } from "../answer/runs.ts";
import { extensions } from "../../modules/extension-points.ts";
import type { TurnLead } from "../session/leads.ts";
import type { passiveForTurn, skillsForTurn } from "../session/recall.ts";
import type { LessonSet, ReplayArm } from "./lessons.ts";
import type { PreparedRun, taskSkillHints } from "./prepare.ts";

/** 各槽共有的输入；slot 和专有字段由调用点补上。 */
type ReplayInput = {
  replayInjection?: ReplayArm["injection"];
  /** 重答和影子运行：带了什么照常数字数，后来用没用上不记。 */
  trial?: boolean;
};
export type InjectionBase = ReplayInput & Omit<InjectionInput, "slot"> & ConditionInput;

/** 运行一次定下的部分：受益人是交付归属，取数仍用入口自己的 userId。 */
export type ContextBase = ReplayInput & Pick<InjectionInput, "runId" | "beneficiary" | "spaceId" | "readable">;

export async function runContextBase(app: App, runId: string | null, userId: string, spaceId: string, readable: string[] | null): Promise<ContextBase> {
  return { runId, beneficiary: runId ? await runBeneficiary(app, runId) : userId, spaceId, readable };
}

/*
 * 各段的专有输入在入口这边按结构定义（设计文档 §2.2），内核不引入提供方的类型；
 * 和提供方输入类型是否对得上由 test/kernel/agent/context-entrypoints.test.ts 核对。
 */
type MemoryHits = Awaited<ReturnType<typeof passiveForTurn>>;
type WorkFields = { ownerTurn: boolean; hasItem: boolean; inject: boolean; brief: string };
/** memory.lessons：预算好的 told，另带入口实际的取数用户和经验归属（own = lessons.ts ownNames）。 */
export type LessonsEntryInput = InjectionInput<"environment"> & { told: LessonSet; canRecall: boolean; userId: string; own: string[] };
export type SkillsMountedEntryInput = InjectionInput<"environment"> & { mounted: Awaited<ReturnType<typeof mountedSkills>> };
export type SkillsIndexEntryInput = InjectionInput<"environment"> & Awaited<ReturnType<typeof skillIndexEntries>> & { namedSkills?: readonly string[]; compact: boolean };
export type SkillsPersonalEntryInput = InjectionInput<"environment"> & { personalSkills: string; guest: boolean; boardAccess: boolean; shadow: boolean; replay: boolean };
export type PassiveTaskEntryInput = InjectionInput<"task"> & { hits: MemoryHits; canRecall: boolean };
export type OpeningTaskEntryInput = InjectionInput<"task"> & { leads: readonly TurnLead[]; withTools: boolean };
export type SkillsSuggestTaskEntryInput = InjectionInput<"task"> & { suggest: boolean; replay: boolean; taskHits: Awaited<ReturnType<typeof taskSkillHints>> };
export type WorkSummaryColdEntryInput = InjectionInput<"cold"> & WorkFields;
export type PeopleContextEntryPayload = { parts: readonly string[]; left: number; heading: string | false };
export type PeopleContextColdEntryInput = InjectionInput<"cold"> & { chatId: string; hasReader: boolean; context: PeopleContextEntryPayload };
export type PassiveTurnEntryInput = InjectionInput<"turn"> & { hits: MemoryHits; withTools: boolean };
export type OpeningTurnEntryInput = InjectionInput<"turn"> & { leads: readonly TurnLead[]; withTools: boolean };
export type SkillsSuggestTurnEntryInput = InjectionInput<"turn"> & { skillSuggest: boolean; replay: boolean; text: string; withTools: boolean; hits: Awaited<ReturnType<typeof skillsForTurn>> };
export type WorkSummaryTurnEntryInput = InjectionInput<"turn"> & WorkFields & { currentBrief: string; canResume: boolean; stamp: string | null; workStateSeen: string | null | undefined };
export type FocusEntryParts = { title: string; detail: string; sections: readonly { name: string; text: string; budget: number }[] };
export type ItemsFocusEntryInput = InjectionInput<"turn"> & FocusEntryParts;
export type MetricsFocusEntryInput = InjectionInput<"turn"> & { flagged: readonly string[] };
export type CasesFocusEntryPayload = { name: string; note: string; valid: string; path: string; sourceId: string | null };
export type CasesFocusEntryInput = InjectionInput<"turn"> & { context: CasesFocusEntryPayload | null };

export function injectionBase(app: App, prep: Pick<PreparedRun, "contextBase" | "tools" | "scene" | "capabilities">): InjectionBase {
  return { app, ...prep.contextBase, tools: prep.tools, scene: prep.scene, localTools: prep.capabilities.localTools };
}

// 重答的被动记忆按提问时间单独取，和各槽共用这个开关。
export function replayBlock(injection: ReplayArm["injection"], id: string, text: string) {
  if (injection && "collect" in injection && text) injection.collect.add(id);
  return injection && "omit" in injection && injection.omit === id ? "" : text;
}

function declared(id: string) {
  for (const { declaration } of contextDeclarations()) {
    const injection = declaration.read.injections.find(i => i.id === id);
    if (injection) return { kind: declaration.id, injection };
  }
}

/**
 * 当前槽登记的实现：先判声明的 when/tools/needs 和 predicate，不满足就是空段；入口按原次序同步拼接。
 * 种类没有登记这段注入、或声明它的种类不在有效快照里（context-state.ts）时它不生效（空段），不调 predicate 和 renderer；
 * 声明了这个槽却没有绑定实现时直接报错，不退回旧函数。
 */
export async function injected<S extends Slot, I extends InjectionInput<S> & ConditionInput>(id: string, input: I & ReplayInput): Promise<string> {
  const found = declared(id);
  if (!found || !contextActive(found.kind)) return "";
  const { injection } = found;
  if (!injection.slots.includes(input.slot)) throw new Error(`context 注入 ${id} 没有声明槽 ${input.slot}`);
  const binding = contextInjection<S, I>(id, input.slot);
  if (!binding) throw new Error(`context 注入 ${id} 槽 ${input.slot} 没有登记实现`);
  if (binding.value.mode === "async") throw new Error(`context 注入 ${id} 槽 ${input.slot} 是 async 端口，运行和会话入口同步拼接`);
  if (!await matchesContextCondition(injection.condition ?? {}, input.slot, input)) return "";
  const text = await binding.value.render(input) as string;
  const { taskSkill } = injection;
  const skills = typeof taskSkill === "string" ? [taskSkill]
    : (await maybe(taskSkill, (xs) => seqFilter(xs, s => matchesContextCondition(s.condition, input.slot, input))))?.map(s => s.name) ?? [];
  const rendered = replayBlock(input.replayInjection, id, text && skills.length
    ? [text, ...skills.map(name => readSkill(input.app, name).body)].join("\n\n") : text);
  if (rendered.length) {
    const { refs, renderedItems } = binding.value;
    const carried = refs?.(input, text);
    await observeInjectionRender(input.app, injection.id, input.slot, rendered.length, carried?.length || renderedItems?.(input));
    if (input.runId && !input.trial) await carryInjection(input.app, input.runId, injection.id, carried);
  }
  return rendered;
}

/** 声明里该段的字数预算（焦点子段的份额）。 */
export function declaredBudget(id: string): number {
  const budget = declared(id)?.injection.budgets?.find(b => b.unit === "chars");
  if (!budget) throw new Error(`context 注入 ${id} 没有声明字数预算`);
  return budget.max;
}

export type EnvironmentInputs = {
  told: LessonSet; canRecall: boolean; own: string[];
  skillSpaces: readonly { name: string; settings: Record<string, unknown> }[]; namedSkills?: string[]; skillsOutside?: ReadonlySet<string>; compact: boolean;
  userId: string; guest: boolean; boardAccess: boolean; shadow: boolean; replay: boolean; skillsView?: "none" | "shared";
  roleName: string; spec: AgentsIndexEnvironmentInput["spec"]; agentUse: string;
  /** The run's role's or profile's own `skills` (its declaration; none for a guest, a replay arm's hidden ones left out). */
  roleSkills: readonly string[];
  /** 回答方式；只有回答或消息会给人看的运行有（../answer/runs.ts）。 */
  answer?: AnswerStyle;
};

/**
 * The skills a role or profile names in its own `skills`, in use (as the skill index would list them: active,
 * usable, not switched off in their group), with their text: agents.skills, while the skills kind is off.
 */
async function roleSkillTexts(app: App, names: readonly string[]): Promise<AgentsSkillsEnvironmentInput["named"]> {
  const inUse = new Set((await skillIndexEntries(app, [], new Set())).entries.map(e => e.name));
  return [...new Set(names)].filter(name => inUse.has(name)).map(name => readSkill(app, name))
    .map(s => ({ name: s.name, description: s.description, body: s.body, files: s.files }));
}

/**
 * environment 槽的八段，按 prepareRun 原来的位置各自拼进环境说明。目录、个人技能和档案目录仍按原入口的条件才去读；
 * mountedNames 另给技能目录排除和逐条建议的已告知集合用。角色自带的技能（agents.skills）只在技能种类关着时才读。
 */
export async function environmentBlocks(base: InjectionBase, input: EnvironmentInputs) {
  const { app, tools } = base;
  const env = { ...base, slot: "environment" as const };
  const { guest, boardAccess, shadow, replay, namedSkills } = input;
  const canReadSkills = tools.has("read_skill") && input.skillsView !== "none";
  const mounted = guest || !canReadSkills ? [] : await mountedSkills(app, input.skillSpaces);
  const mountedNames = mounted.map(s => s.name);
  const attached = [...taskSkills()].filter(name => !namedSkills?.includes(name));
  const index = !canReadSkills ? { entries: [], groups: {} } : await skillIndexEntries(app, [...mountedNames, ...attached], input.skillsOutside ?? await skillsOutsideScope(app, namedSkills, []), guest ? namedSkills : undefined);
  // The person's own skills (personal-skills.ts), in runs for them only: not a guest's turn, a borrowed device, a shadow run or a replay arm.
  const personalSkills = !canReadSkills || input.skillsView === "shared" || guest || boardAccess || shadow || replay ? "" : (await seqMap(extensions("personalSkillLines"), async lines => await lines(app, input.userId))).filter(Boolean).join("\n");
  const agents = input.roleName === "assistant" && !input.spec && input.agentUse ? listAgentSpecs(app) : [];
  // With the skills kind off the role keeps what it names itself, in full; with it on they are in the directory above.
  const named = contextActive("skills") || !input.roleSkills.length ? [] : await roleSkillTexts(app, input.roleSkills);
  const outline = await injected<"environment", InjectionInput<"environment"> & ConditionInput>("pages.outline", env);
  const lessons = await injected<"environment", LessonsEntryInput & ConditionInput>("memory.lessons", { ...env, userId: input.userId, own: input.own, told: input.told, canRecall: input.canRecall });
  return {
    mountedNames,
    // 空间 Wiki 的栏目目录排在偏好和经验前面，和它们用同一个位置；没有提纲时这里和原来逐字一样。
    lessons: [outline, lessons].filter(Boolean).join("\n\n"),
    mounted: await injected<"environment", SkillsMountedEntryInput & ConditionInput>("skills.mounted", { ...env, mounted }),
    skills: await injected<"environment", SkillsIndexEntryInput & ConditionInput>("skills.index", { ...env, ...index, namedSkills, compact: input.compact }),
    ownSkills: await injected<"environment", SkillsPersonalEntryInput & ConditionInput>("skills.personal", { ...env, personalSkills, guest, boardAccess, shadow, replay }),
    agents: await injected<"environment", AgentsIndexEnvironmentInput & ConditionInput>("agents.index", { ...env, roleName: input.roleName, spec: input.spec, agentUse: input.agentUse, agents }),
    roleSkills: await injected<"environment", AgentsSkillsEnvironmentInput & ConditionInput>("agents.skills", { ...env, named }),
    answerTemplate: await injected<"environment", AnswerTemplateEnvironmentInput & ConditionInput>("answers.template", { ...env, answer: input.answer }),
  };
}

/** task 槽：相关记忆、开场线索、相近技能和写给谁看，接在任务正文后面。hits 的引用已由调用方按现在的材料改写（passive.ts citedHits）。 */
export async function taskBlocks(base: InjectionBase, input: { task: string; hits: MemoryHits; canRecall: boolean; suggest: boolean; replay: boolean; skillHits: SkillsSuggestTaskEntryInput["taskHits"]; leads?: readonly TurnLead[]; ingestItems?: { follow: string[]; watch: string[]; recent: string }; answer?: AnswerStyle }): Promise<string[]> {
  const task = { ...base, slot: "task" as const, task: input.task };
  return [
    await injected<"task", PassiveTaskEntryInput & ConditionInput>("memory.passive", { ...task, hits: input.hits, canRecall: input.canRecall }),
    await injected<"task", OpeningTaskEntryInput & ConditionInput>("search.opening", { ...task, leads: input.leads ?? [], withTools: base.tools.has("read_source") || base.tools.has("read_page") }),
    await injected<"task", SkillsSuggestTaskEntryInput & ConditionInput>("skills.suggest", { ...task, suggest: input.suggest, replay: input.replay, taskHits: input.skillHits }),
    ...(input.ingestItems ? [await injected("items.ingest", { ...task, items: input.ingestItems })] : []),
    await injected<"task", AnswerAudienceTaskInput & ConditionInput>("answers.audience", { ...task, answer: input.answer }),
  ];
}

/** cold 槽：新会话背景里的本人近况和群与人的画像。 */
export async function coldBlocks(base: InjectionBase, work: WorkFields,
  people: { chatId: string; hasReader: boolean; context: PeopleContextEntryPayload | null }): Promise<string[]> {
  const cold = { ...base, slot: "cold" as const };
  return [
    await injected<"cold", WorkSummaryColdEntryInput & ConditionInput>("work.summary", { ...cold, ...work }),
    await injected<"cold", PeopleContextColdEntryInput & ConditionInput>("people.context", { ...cold, chatId: people.chatId, hasReader: people.hasReader,
      context: people.context ?? { parts: [], left: 0, heading: false } }),
  ].filter(Boolean);
}

/** turn 槽：这条消息相关的记忆、开场线索和技能，段之间空一行。hits 的引用已由调用方改写（recall.ts turnHits）。 */
export async function turnRecalled(base: InjectionBase, input: { hits: MemoryHits; withTools: boolean; skillSuggest: boolean; replay: boolean; text: string; skillHits: SkillsSuggestTurnEntryInput["hits"]; leads: readonly TurnLead[] }): Promise<string> {
  const turn = { ...base, slot: "turn" as const };
  return [
    await injected<"turn", PassiveTurnEntryInput & ConditionInput>("memory.passive", { ...turn, hits: input.hits, withTools: input.withTools }),
    await injected<"turn", OpeningTurnEntryInput & ConditionInput>("search.opening", { ...turn, leads: input.leads, withTools: input.withTools }),
    await injected<"turn", SkillsSuggestTurnEntryInput & ConditionInput>("skills.suggest", { ...turn, skillSuggest: input.skillSuggest, replay: input.replay,
      text: input.text, withTools: input.withTools, hits: input.skillHits }),
  ].filter(Boolean).join("\n\n");
}

/** turn 槽：这一轮写给谁看，放在新消息前面。`seen` 是接着用的会话已经读过的，一样就只写名字。 */
export async function answerTurn(base: InjectionBase, answer: AnswerStyle | undefined, seen: AnswerSeen | undefined): Promise<string> {
  const text = await injected<"turn", AnswerAudienceTurnInput & ConditionInput>("answers.audience", { ...base, slot: "turn", answer, seen });
  return text && `${text}\n\n---\n\n`;
}

/** turn 槽：会话开始后近况重新整理过时重发。 */
export async function workTurn(base: InjectionBase, input: Omit<WorkSummaryTurnEntryInput, keyof InjectionInput>): Promise<string> {
  return injected<"turn", WorkSummaryTurnEntryInput & ConditionInput>("work.summary", { ...base, slot: "turn", ...input });
}

/** 焦点的组合与两个子段。 */
export async function itemsFocusText(base: InjectionBase, parts: FocusEntryParts): Promise<string> {
  return injected<"turn", ItemsFocusEntryInput & ConditionInput>("items.focus", { ...base, slot: "turn", ...parts });
}

export async function metricsFocusText(base: InjectionBase, flagged: readonly string[]): Promise<string> {
  return injected<"turn", MetricsFocusEntryInput & ConditionInput>("metrics.focus", { ...base, slot: "turn", flagged });
}

export async function casesFocusText(base: InjectionBase, context: CasesFocusEntryPayload | null): Promise<string> {
  return injected<"turn", CasesFocusEntryInput & ConditionInput>("cases.focus", { ...base, slot: "turn", context });
}
