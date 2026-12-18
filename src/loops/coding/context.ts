import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [{
  id: "repo-lessons",
  label: "仓库经验",
  switchable: true,
  scopes: ["space"],
  storage: { tables: ["repo_lessons"] },
  read: {
    tools: ["review_task"],
    search: false,
    injections: [{
      id: "repo.lessons", slots: ["task"], inputs: { task: "RepoLessonsTaskInput" }, order: 30,
      budgets: [{ unit: "items", max: 30, setting: "review.lessons.max" }],
    }],
  },
  write: { tools: ["propose_repo_lesson"], check: "lessonInput / validate" },
  origin: { refs: ["lesson:<id>"], reader: "previousLessonMaterial" },
  // 同文本/模式合并证据，编辑更新原行；命中统计也更新原行，不是纯追加。
  version: ["latest"],
  maintenance: ["code", "review"],
  promotion: [],
}];
