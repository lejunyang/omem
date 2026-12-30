import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // heartbeat-material.ts / periodic.ts：Agent 维护事项；复合宿主维护另在所属目录登记。
  {
    id: "heartbeat",
    roles: ["heartbeat"],
    runs: ["heartbeat"],
    reads: [
      { kind: "asks", required: false },
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "flows", required: false }, { kind: "metrics", required: false }, { kind: "skills", required: false },
    ],
    writes: [{ kind: "items", required: false }, { kind: "lines", required: false }],
    files: ["heartbeat-gate.ts", "heartbeat-material.ts", "heartbeat-plan.ts"],
  },
  // brief.md / daily-brief.ts：日常简报可写事项和工作文件。
  {
    id: "brief",
    roles: ["brief"],
    runs: ["brief"],
    reads: [
      { kind: "asks", required: false },
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "flows", required: false }, { kind: "metrics", required: false }, { kind: "skills", required: false },
    ],
    writes: [
      { kind: "sources", required: false }, { kind: "definitions", required: false }, { kind: "cases", required: false },
      { kind: "items", required: false }, { kind: "lines", required: false },
    ],
    files: ["daily-brief.ts"],
  },
  // weekly-report.ts：禁 upsert_item，补 metric_read，周报专门写工作文件。
  {
    id: "supervise.weekly-report",
    roles: ["brief"],
    runs: ["brief"],
    reads: [
      { kind: "asks", required: false },
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "flows", required: false }, { kind: "metrics", required: false }, { kind: "skills", required: false },
    ],
    writes: [{ kind: "sources", required: true }, { kind: "definitions", required: false }, { kind: "cases", required: false }],
    files: ["weekly-report.ts"],
  },
  // supervisor.ts / long-tasks.ts：派活与报告，宿主写事项和研究阶段关联。
  {
    id: "supervise",
    roles: ["supervisor"],
    runs: ["supervise"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "flows", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
    ],
    writes: [{ kind: "items", required: false }, { kind: "flows", required: false }, { kind: "asks", required: false }, { kind: "chats", required: false }],
    files: ["supervisor-code.ts", "supervisor-report.ts", "supervisor.ts"],
  },
  // long-tasks.ts 保存进展、撤销旧提问或把问题交还本人；auto-follow.ts 把跟进提示写回会话。
  {
    id: "supervise.long-tasks",
    roles: [],
    runs: [],
    reads: [
      { kind: "items", required: false }, { kind: "flows", required: false }, { kind: "chats", required: false },
      { kind: "sources", required: false }, { kind: "asks", required: false },
    ],
    writes: [{ kind: "items", required: true }, { kind: "chats", required: false }, { kind: "asks", required: false }],
    files: ["auto-follow.ts", "long-tasks-http.ts", "long-tasks.ts"],
  },
  // wakes.ts：唤醒交回会话；运行进展是支撑记录。
  {
    id: "wake",
    roles: [],
    runs: ["wake"],
    reads: [{ kind: "chats", required: false }, { kind: "asks", required: false }],
    writes: [{ kind: "chats", required: false }],
    files: ["wakes.ts"],
  },
];
