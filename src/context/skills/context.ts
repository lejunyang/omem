import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [{
  id: "skills",
  label: "技能",
  switchable: true,
  scopes: ["personal", "space", "library"],
  storage: {
    // 档案的变更提议里 kind=skill / share 的行（improve/replay-skills.ts 29、skills/http/personal.ts 52）。
    subsetOf: [{ kind: "agents", tables: ["profile_proposals"], where: ["kind = 'skill'", "kind = 'share'"] }],
    files: ["library/_skills/**", "library/_users/<user>/skills/**", "library/skill-groups.json"],
  },
  read: {
    tools: ["list_skills", "read_skill", "read_change"],
    search: false,
    injections: [
      { id: "skills.mounted", slots: ["environment"], inputs: { environment: "SkillsMountedEnvironmentInput" }, order: 10, condition: { tools: [["read_skill"]] } },
      // 目录的完整/压缩模式、档案范围和 replay 的排除集由提供方保留，不新增截断。
      { id: "skills.index", slots: ["environment"], inputs: { environment: "SkillsIndexEnvironmentInput" }, order: 20, condition: { tools: [["read_skill"]], predicate: "skills.index" } },
      // 排除 guest、boardAccess、shadow、replay，按运行受益人读取个人目录。
      { id: "skills.personal", slots: ["environment"], inputs: { environment: "SkillsPersonalEnvironmentInput" }, order: 30, condition: { tools: [["read_skill"]], predicate: "skills.personal" } },
      // task/turn 共用建议段；每轮去重仍由原会话入口管理。predicate 对应 skillSuggestReady 并排除 replay。
      {
        id: "skills.suggest", slots: ["task", "turn"],
        inputs: { task: "SkillsSuggestTaskInput", turn: "SkillsSuggestTurnInput" }, order: 20,
        condition: { tools: [["read_skill"]], predicate: "skills.suggest" },
        budgets: [{ unit: "items", max: 4, setting: "agents.skillSuggest.limit" }, { unit: "chars", max: 120 }],
      },
    ],
  },
  write: {
    tools: ["save_skill", "share_skill", "organize_skills", "propose_profile_change"],
    check: "saveSkill / savePersonalSkill / checkShare",
  },
  origin: { refs: ["SKILL.md", "Git 历史", "src:<id>#L起-L止"], reader: "readSkill / readPersonalSkillFile" },
  version: ["git"],
  maintenance: ["skill-organize", "profile-review", "dream"],
  // share_skill 的现有通路可提给空间或全库；applyShare 都写实例 _skills，空间目标另加挂载。
  promotion: [{ from: "personal", to: "space" }, { from: "personal", to: "library" }],
}];
