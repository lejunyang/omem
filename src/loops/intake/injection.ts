import type { App } from "../../core/app.ts";
import { personalSpaceId } from "../../core/users.ts";
import { hasAllSpaces } from "../../kernel/identity/permissions.ts";
import { runBeneficiary } from "../../kernel/identity/run-subjects.ts";
import { injected } from "../../kernel/agent/run/context-inputs.ts";
import { registerContextInjection } from "../../kernel/modules/context-registry.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import type { InjectionInput } from "../../kernel/modules/context-types.ts";
import { extend } from "../../kernel/modules/extension-points.ts";
import { intakeEnabled } from "./enabled.ts";
import { casesText, nearCases, playbookOf } from "./listen-cases.ts";
import { dropProblemOf, problemLine, problemsOf } from "./listen-problems.ts";
import { defaultContext, type ListenContext } from "./listen.ts";

type Subject = Pick<InjectionInput, "runId" | "beneficiary" | "spaceId" | "readable">;
type Target = Omit<Parameters<typeof nearCases>[1], "userId">;
type CaseBase<S extends "task" | "turn"> = InjectionInput<S> & { localTools: false; userId: string };
export type CasesNearTaskInput = CaseBase<"task"> & { target: Target | null };
export type CasesNearTurnInput = CaseBase<"turn"> & { target: Target; picked: (ids: string[]) => void };
export type CasesPlaybookTaskInput = CaseBase<"task"> & { site: "triage" | "handling" | "meeting"; context: () => ListenContext | Promise<ListenContext> };
export type CasesPlaybookTurnInput = CaseBase<"turn"> & { context: () => ListenContext };
// Function declarations throughout: app/context-code.ts may call registerCaseInjections while this module
// is still half-loaded (an import cycle through the chat loop), and a const would not be initialised yet.
export function caseInputsOn() { return intakeEnabled() && contextActive("cases"); }

/** 老案例没有完整的、不可变的原始材料范围。能读这个群或某个关注，不等于能读全实例的草稿/个人反应。 */
async function globalCaseHistory(app: App, userId: string, readable: Subject["readable"]) {
  return caseInputsOn() && readable === null && await hasAllSpaces(app, userId);
}

type MentionCases = {
  caseInputsOn: typeof caseInputsOn; globalCaseHistory: typeof globalCaseHistory; caseSite: typeof caseSite;
  defaultContext: typeof defaultContext; nearCases: typeof nearCases;
  problemsOf: typeof problemsOf; problemLine: typeof problemLine; dropProblemOf: typeof dropProblemOf;
};
// The imported ones are reached at call time, for the same reason.
function mentionCases(): MentionCases {
  return {
    caseInputsOn, globalCaseHistory, caseSite,
    defaultContext: (...a) => defaultContext(...a), nearCases: (...a) => nearCases(...a),
    problemsOf: (...a) => problemsOf(...a), problemLine: (...a) => problemLine(...a), dropProblemOf: (...a) => dropProblemOf(...a),
  };
}
declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { mentionCases: MentionCases }
}

/** 一条案例一行，开头是它的 id（listen-cases.ts casesText）。 */
function caseRefs(_: unknown, text: string) { return Array.from(text.matchAll(/^- \[([^\]]+)\]/gm), m => `case:${m[1]}`); }

export function registerCaseInjections() {
  extend("intake", "mentionCases", mentionCases());
  registerContextInjection<"task", CasesNearTaskInput>("intake", "cases.near", "task", "CasesNearTaskInput", {
    mode: "sync", render: async i => i.target && await globalCaseHistory(i.app, i.userId, i.readable) ? casesText((await nearCases(i.app, { ...i.target, userId: i.userId }, 12)).filter(c => c.chat_kind !== "item").slice(0, 6)) : "", refs: caseRefs,
  });
  registerContextInjection<"turn", CasesNearTurnInput>("intake", "cases.near", "turn", "CasesNearTurnInput", {
    mode: "sync", async render(i) {
      const rows = await nearCases(i.app, { ...i.target, userId: i.userId }, 6);
      i.picked(rows.map(r => r.id));
      return casesText(rows);
    },
    refs: caseRefs,
  });
  const book = async (i: CasesPlaybookTurnInput | CasesPlaybookTaskInput) => playbookOf(i.app, await i.context(),
    i.slot === "turn" ? 4000 : i.site === "triage" ? 2500 : 3000, { userId: i.userId, readable: i.readable === null ? null : [...i.readable] });
  registerContextInjection<"task", CasesPlaybookTaskInput>("intake", "cases.playbook", "task", "CasesPlaybookTaskInput", { mode: "sync", render: book });
  registerContextInjection<"turn", CasesPlaybookTurnInput>("intake", "cases.playbook", "turn", "CasesPlaybookTurnInput", { mode: "sync", render: book });
}

/** 一次入口一个 payload；没有共享的“当前关注”，选中的案例 id 和文本来自同一次查询。 */
export async function caseSite(app: App, userId: string, spaceId: string | null, readable: Subject["readable"], runId: string | null = null) {
  const base = { app, userId, beneficiary: runId ? await runBeneficiary(app, runId) : userId, spaceId: spaceId ?? personalSpaceId(userId), readable, runId, localTools: false as const, tools: new Set<string>() };
  return {
    taskNear: (target: Target | null) => injected("cases.near", { ...base, slot: "task", scene: ["background"], target } satisfies CasesNearTaskInput),
    taskBook: (site: CasesPlaybookTaskInput["site"], context: () => ListenContext | Promise<ListenContext>) =>
      injected("cases.playbook", { ...base, slot: "task", scene: ["background"], site, context } satisfies CasesPlaybookTaskInput),
    async turnNear(target: Target) {
      let ids: string[] = [];
      const text = await injected("cases.near", { ...base, slot: "turn", scene: ["chat"], target, picked: picked => { ids = picked; } } satisfies CasesNearTurnInput);
      return { text, ids };
    },
    turnBook: (context: ListenContext) => injected("cases.playbook", { ...base, slot: "turn", scene: ["chat"], context: () => context } satisfies CasesPlaybookTurnInput),
  };
}
