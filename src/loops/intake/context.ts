import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [{
  id: "cases",
  label: "排查与回复案例",
  switchable: true,
  scopes: ["space"],
  // 关注的经验是 关注/ 下的工作文件（listen-cases.ts 14–19 的 playbookPath、27 的演示目录），Wiki 的案例页在 cases/ 下或
  // kind 为 case（wiki/distill/tasks.ts 83）；回复样本独占。
  storage: {
    tables: ["reply_samples"], files: ["library/<space>/wiki/cases/**/*.md"],
    subsetOf: [
      { kind: "sources", tables: ["sources"], where: ["uri like 'work/关注/%'"] },
      { kind: "pages", tables: ["pages"], where: ["slug like 'cases/%'", "kind = 'case'"] },
    ],
  },
  read: {
    tools: ["read_page", "read_source", "reply_to_asker"],
    search: true,
    // 关注文字和经验路径保持同一块，只供 items.focus 的原组合入口调用。
    injections: [{
      id: "cases.focus", slots: ["turn"], inputs: { turn: "CasesFocusTurnInput" }, order: 20,
      condition: { when: [["chat"]], predicate: "cases.focus" }, group: "focus",
      budgets: [{ unit: "chars", max: 200 }],
    }, {
      id: "cases.near", slots: ["task", "turn"], inputs: { task: "CasesNearTaskInput", turn: "CasesNearTurnInput" }, order: 30,
      budgets: [{ unit: "items", max: 6 }],
    }, {
      id: "cases.playbook", slots: ["task", "turn"], inputs: { task: "CasesPlaybookTaskInput", turn: "CasesPlaybookTurnInput" }, order: 40,
      budgets: [{ unit: "chars", max: 2500 }, { unit: "chars", max: 3000 }, { unit: "chars", max: 4000 }],
    }],
  },
  // 通用回复改判和回扫写 reply_outcomes / reply_tasks，不属于排查与回复案例。
  write: { tools: ["write_page", "write_file", "submit_playbook", "reply_to_asker"], check: "submitPlaybook" },
  origin: { refs: ["src:<id>#L起-L止", "[[slug]]", "reply_samples"], reader: "readSource / readPage / nearCases" },
  // 案例页有 Git 版本，工作文件覆盖正文，回复样本追加后仍会更新决定和结果。
  version: ["git", "latest", "append"],
  maintenance: ["listen-coach", "wiki-write"],
  promotion: [],
  requires: ["sources"],
}];
