import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // trials.ts / flows/engine.ts：试验交 trial_report，研究台账不另起知识种类。
  {
    id: "study-trial",
    roles: [],
    runs: ["study-trial"],
    reads: [
      { kind: "sources", required: false }, { kind: "items", required: true }, { kind: "flows", required: true },
      { kind: "requirements", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
    ],
    writes: [{ kind: "flows", required: true }, { kind: "asks", required: false }],
    files: ["push.ts", "trials.ts"],
  },
  // service.ts：方向、试验、发现接阶段，待决和事项关联。
  {
    id: "studies.ledger",
    roles: [],
    runs: [],
    reads: [
      { kind: "sources", required: false }, { kind: "items", required: true }, { kind: "flows", required: true },
      { kind: "requirements", required: false },
    ],
    writes: [{ kind: "flows", required: true }, { kind: "items", required: false }, { kind: "asks", required: false }],
    files: ["service.ts"],
  },
  // auto-follow.ts：研究下一轮与自动跟进关卡。
  {
    id: "studies.auto-follow",
    roles: [],
    runs: [],
    reads: [{ kind: "items", required: true }, { kind: "flows", required: true }],
    writes: [{ kind: "flows", required: false }, { kind: "asks", required: false }],
    files: ["auto-follow.ts"],
  },
];
