import type { ConsumerDeclaration } from "../../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // briefs.ts：规范、设计简报为模块数据；确认卡写 asks。
  {
    id: "uidesign.brief",
    roles: [],
    runs: ["agent"],
    reads: [
      { kind: "sources", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
      { kind: "asks", required: false },
    ],
    writes: [{ kind: "asks", required: true }],
    files: ["briefs.ts", "http/briefs.ts"],
  },
  // protos/index.ts / promote.ts：原型版本为模块数据，确认和转正写事项事件与待决；say 可写回发起会话。
  {
    id: "uidesign.prototype",
    roles: [],
    runs: ["agent"],
    reads: [
      { kind: "sources", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
      { kind: "items", required: false }, { kind: "asks", required: false },
    ],
    writes: [{ kind: "items", required: false }, { kind: "asks", required: false }, { kind: "chats", required: false }],
    files: ["http/protos.ts", "protos/index.ts", "protos/promote.ts"],
  },
  // fix.ts / module/hooks.ts：样式交办接编码和阶段；规范、检查本身为模块数据。
  {
    id: "uidesign.fix",
    roles: [],
    runs: ["code"],
    reads: [
      { kind: "sources", required: false }, { kind: "skills", required: false }, { kind: "repo-lessons", required: false },
      { kind: "items", required: false },
    ],
    writes: [{ kind: "items", required: false }, { kind: "asks", required: false }],
    files: ["fix.ts", "module/hooks.ts"],
  },
  // probe/store.ts / checks.ts：快照、规范和检查属于模块数据，不新增 context 种类。
  {
    id: "uidesign.checks",
    roles: [],
    runs: [],
    reads: [{ kind: "sources", required: false }, { kind: "skills", required: false }],
    writes: [],
    files: ["checks.ts", "probe/store.ts"],
  },
];
