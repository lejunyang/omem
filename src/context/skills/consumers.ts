import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // jobs/organize.ts：整理技能分组。
  {
    id: "skill-organize",
    roles: ["skill-organizer"],
    runs: ["skill-organize"],
    reads: [{ kind: "skills", required: true }],
    writes: [{ kind: "skills", required: true }],
    files: ["jobs/organize.ts"],
  },
  // agent-skills.ts tickAgentSkills：收取、同步受管技能。
  {
    id: "skills.agent-skills",
    roles: [],
    runs: [],
    reads: [{ kind: "skills", required: true }],
    writes: [{ kind: "skills", required: true }],
    files: ["agent-skills.ts"],
  },
  // skill-promote.ts promoteTick：读个人/团队技能并发晋升提示，记录通知游标。
  {
    id: "skills.promote",
    roles: [],
    runs: [],
    reads: [{ kind: "skills", required: true }],
    writes: [],
    files: ["skill-promote.ts"],
  },
];
