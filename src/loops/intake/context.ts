import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [{
  id: "cases",
  label: "排查与回复案例",
  switchable: true,
  scopes: ["space"],
  // 工作文件在 sources 中保存，Wiki cases/ 另有页面索引；回复样本继续保留各自的归属。
  storage: { tables: ["sources", "pages", "reply_samples"], files: ["library/<space>/wiki/cases/**/*.md"] },
  read: {
    tools: ["read_page", "read_source"],
    search: true,
    injections: [
      {
        id: "cases.near", slot: "task", order: 10,
        condition: { predicate: "cases.near" }, budgets: [{ unit: "items", max: 6 }],
      },
      // 默认 4000 字；分诊、处理、情境等入口各自的预算和 context/角色限制由提供方保留。
      {
        id: "cases.playbook", slot: "task", order: 20,
        condition: { predicate: "cases.playbook" }, budgets: [{ unit: "chars", max: 4000 }],
      },
      // task 先案例后经验；关注续轮和直接 @ 的 turn 先经验后案例。
      {
        id: "cases.playbook", slot: "turn", order: 10,
        condition: { predicate: "cases.playbook" }, budgets: [{ unit: "chars", max: 4000 }],
      },
      {
        id: "cases.near", slot: "turn", order: 20,
        condition: { predicate: "cases.near" }, budgets: [{ unit: "items", max: 6 }],
      },
    ],
  },
  // 通用回复改判和回扫写 reply_outcomes / reply_tasks，不属于排查与回复案例。
  write: { tools: ["write_page", "write_file", "submit_playbook"], check: "submitPlaybook" },
  origin: { refs: ["src:<id>#L起-L止", "[[slug]]", "reply_samples"], reader: "readSource / readPage / nearCases" },
  // 案例页有 Git 版本，工作文件覆盖正文，回复样本追加后仍会更新决定和结果。
  version: ["git", "latest", "append"],
  maintenance: ["listen-coach", "wiki-write"],
  promotion: [],
  requires: ["sources"],
}];
