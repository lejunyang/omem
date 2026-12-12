import type { ContextDeclaration } from "../modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [{
  id: "asks",
  label: "待决",
  switchable: false,
  scopes: ["personal"],
  // 草稿在 asks.draft；接收人和决定权继续由内核处理，不作为知识晋升。
  storage: { tables: ["asks", "decisions"] },
  read: { tools: ["wait_answer"], search: false, injections: [] },
  write: { tools: ["ask_user", "withdraw_ask", "ask_member_progress", "save_flow", "stage_report", "submit_item_step", "submit_flow_reconcile"] },
  origin: { refs: ["run_id", "conversation_id", "context"], reader: "getAsk" },
  version: ["latest"],
  // 失效扫描由 ask-expiry 维护，没有专属的维护运行种类。
  maintenance: [],
  promotion: [],
  requires: [],
}];
