import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // listen-coach.ts / submit_playbook：案例输入，经验写入工作文件。
  {
    id: "listen-coach",
    roles: ["listen-coach"],
    runs: ["listen-coach"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: true }, { kind: "skills", required: false },
    ],
    writes: [{ kind: "sources", required: false }, { kind: "cases", required: true }, { kind: "people", required: false }],
    files: ["listen-coach.ts", "watch-standard.ts"],
  },
  // listen-triage.ts：批量消息作输入，listen_triage 交分诊到运行；宿主把跳过结果写回会话。
  {
    id: "listen-triage",
    roles: ["listen-triage"],
    runs: ["listen-triage"],
    reads: [
      { kind: "chats", required: true }, { kind: "people", required: false }, { kind: "cases", required: false },
      { kind: "skills", required: false },
    ],
    writes: [{ kind: "chats", required: false }],
    files: ["listen-triage.ts"],
  },
  // listen-cases.ts / listen-coach.ts：收集回复样本。
  {
    id: "intake.cases",
    roles: [],
    runs: [],
    reads: [
      { kind: "chats", required: true }, { kind: "sources", required: false }, { kind: "people", required: false },
      { kind: "items", required: false }, { kind: "lines", required: false }, { kind: "cases", required: false },
    ],
    writes: [{ kind: "cases", required: true }],
    files: ["listen-cases.ts"],
  },
  // listen-items.ts：关注处理和事项关联。
  {
    id: "intake.items",
    roles: [],
    runs: [],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "items", required: true },
      { kind: "lines", required: false },
    ],
    writes: [{ kind: "items", required: true }, { kind: "lines", required: false }],
    files: ["listen-items.ts"],
  },
  // listen-problems.ts：问题回查与处理交接；没有独立知识种类。
  {
    id: "problem-follow",
    roles: [],
    runs: ["problem-follow"],
    reads: [
      { kind: "chats", required: true }, { kind: "sources", required: false }, { kind: "items", required: false },
      { kind: "lines", required: false }, { kind: "cases", required: false }, { kind: "people", required: false },
      { kind: "work", required: false },
    ],
    writes: [{ kind: "asks", required: false }, { kind: "cases", required: false }],
    files: ["listen-problems.ts"],
  },
  // tools/metrics.ts：指标读写，超阈值经 metrics.ts tellChange 记录事项和会话。
  {
    id: "intake.metrics",
    roles: [],
    runs: [],
    reads: [
      { kind: "sources", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "metrics", required: true }, { kind: "chats", required: false },
    ],
    writes: [
      { kind: "metrics", required: true }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "chats", required: false },
    ],
    files: ["tools/metrics.ts"],
  },
  // watch-trial.ts：关注说明和草稿决定写回会话，回复样本记录发送结果。
  {
    id: "intake.watch-trial",
    roles: [],
    runs: [],
    reads: [{ kind: "chats", required: false }, { kind: "sources", required: false }, { kind: "cases", required: false }],
    writes: [{ kind: "chats", required: false }, { kind: "cases", required: false }],
    files: ["watch-trial.ts"],
  },
  // listen-meetings.ts / listen.ts noteInContext：入会决定和旁听结果写回关注会话，同时记录案例。
  {
    id: "intake.meetings",
    roles: [],
    runs: ["agent"],
    reads: [{ kind: "chats", required: false }, { kind: "cases", required: false }],
    writes: [{ kind: "chats", required: false }, { kind: "cases", required: false }, { kind: "asks", required: false }],
    files: ["listen-meetings.ts", "meeting-answers.ts"],
  },
  {
    id: "intake-meeting-check",
    roles: ["intake-meeting-check"],
    runs: ["intake-meeting-check"],
    reads: [
      { kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "repo-lessons", required: false }, { kind: "skills", required: false },
    ],
    writes: [],
    files: ["meetings/member.ts"],
  },
];

// 关掉关注后，启动时仍按事项开关整理关联，指标工具仍由指标模块提供。
export const coreConsumerIds = ["intake.items", "intake.metrics"];
