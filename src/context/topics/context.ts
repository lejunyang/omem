import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const tables = ["topic_heads", "topic_revisions"] as const;

export const contextDeclarations: readonly ContextDeclaration[] = [{
  id: "topics", label: "专题", switchable: true, scopes: ["personal", "space"],
  storage: { tables },
  read: { tools: ["list_topics", "preview_topic", "read_topic", "propose_topic"], injections: [], search: false },
  write: { tools: ["propose_topic"], check: "试算、原权限和基准修订", review: "个人或空间管理者采用" },
  origin: { refs: ["topic:"], reader: "read_topic" },
  version: ["append"], maintenance: [], promotion: [],
}];
