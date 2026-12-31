import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  {
    id: "rules.work-file",
    roles: [], runs: [], files: ["tools/files.ts"],
    reads: [{ kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "items", required: false }, { kind: "lines", required: false }],
    writes: [{ kind: "sources", required: true }, { kind: "people", required: false }, { kind: "items", required: false }, { kind: "definitions", required: false }],
  },
  // 快看是常驻角色。规则只负责排运行，共用实现放在内核。
  {
    id: "first-look",
    roles: ["first-look"],
    runs: ["first-look"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: true }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false },
    ],
    writes: [{ kind: "chats", required: false }],
    files: ["listen/first-look.ts"],
  },
  // engine.ts / actions.ts：条件与延时动作；动态 Agent 的工具范围由实际档案另行限定，jobs.ts 可写回规则的目标会话。
  {
    id: "rule-fire",
    roles: [],
    runs: ["rule-fire"],
    reads: [
      { kind: "chats", required: false }, { kind: "sources", required: false }, { kind: "pages", required: false },
      { kind: "memory", required: false }, { kind: "people", required: false }, { kind: "cases", required: false },
      { kind: "items", required: false }, { kind: "lines", required: false }, { kind: "skills", required: false },
      { kind: "agents", required: false }, { kind: "asks", required: false }, { kind: "work", required: false },
      { kind: "answers", required: false },
    ],
    writes: [
      { kind: "sources", required: false }, { kind: "definitions", required: false }, { kind: "memory", required: false },
      { kind: "people", required: false }, { kind: "cases", required: false }, { kind: "items", required: false },
      { kind: "lines", required: false }, { kind: "flows", required: false }, { kind: "requirements", required: false },
      { kind: "skills", required: false }, { kind: "agents", required: false }, { kind: "asks", required: false },
      { kind: "chats", required: false },
    ],
    files: ["actions.ts", "compile.ts", "context.ts", "engine.ts", "omem-events.ts"],
  },
  // script.ts：执行输入与审批；脚本记录和规则定义不是新增知识种类。
  {
    id: "rule-script",
    roles: [],
    runs: ["rule-script"],
    reads: [{ kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "asks", required: false }],
    writes: [{ kind: "asks", required: false }],
    files: ["script.ts"],
  },
  // probes/probes.ts：探查材料，结果存预查运行。
  {
    id: "rules.probes",
    roles: [],
    runs: ["probe"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "memory", required: false }, { kind: "people", required: false }, { kind: "cases", required: false },
      { kind: "items", required: false }, { kind: "lines", required: false }, { kind: "work", required: false },
    ],
    writes: [],
    files: ["probes/probes.ts"],
  },
];

// 关注和“有人找你”也用快速分诊和预查，关掉业务规则后仍可用。
export const coreConsumerIds = ["first-look", "rules.probes"];
