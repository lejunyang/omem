import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const tables = ["topic_heads", "topic_revisions", "topic_subjects", "topic_facts", "topic_watches", "topic_checks"] as const;

export const contextDeclarations: readonly ContextDeclaration[] = [{
  id: "topics", label: "专题", switchable: true, scopes: ["personal", "space"],
  storage: { tables },
  object: {
    ref: "record", tool: "read_topic", key: "主体类型与标识的摘要", history: true, changes: "revision",
    fields: [
      { id: "text", label: "文本和枚举", type: "text", many: true, change: "confirm" },
      { id: "date", label: "日期与时刻", type: "date", many: true, change: "confirm" },
      { id: "number", label: "数值", type: "number", many: true, change: "confirm" },
      { id: "boolean", label: "是否", type: "boolean", many: true, change: "confirm" },
      { id: "reference", label: "引用与职责", type: "reference", many: true, change: "confirm" },
    ],
  },
  read: { tools: ["list_topics", "read_acceptance", "preview_topic", "read_topic", "propose_topic", "preview_topic_record", "propose_topic_record", "read_topic_watch", "preview_topic_watch", "propose_topic_watch"], injections: [], search: false },
  write: { tools: ["propose_topic", "propose_topic_record", "propose_topic_watch"], check: "试算、原权限和基准修订", review: "个人或空间管理者采用" },
  origin: { refs: ["topic:", "record:", "src:"], reader: "read_topic" },
  version: ["append"], maintenance: [], promotion: [],
}];
