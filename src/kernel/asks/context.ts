import type { ContextDeclaration } from "../modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [{
  id: "asks",
  label: "待决",
  switchable: false,
  scopes: ["personal"],
  // 草稿在 asks.draft；接收人和决定权继续由内核处理，不作为知识晋升。
  storage: { tables: ["asks", "decisions"] },
  read: { tools: ["wait_answer", "read_item", "read_acceptance", "preview_request", "propose_item_commitment"], search: false, injections: [] },
  // 按工具调用链登记创建、更新或撤回待决；包含流程启动、重开后推进产生的关卡与确认卡。
  write: { tools: [
    "ask_user", "withdraw_ask", "ask_member_progress", "propose_item_commitment", "save_flow", "flow_start", "stage_report", "stage_reopen",
    "submit_item_step", "submit_flow_reconcile", "meeting_outcomes",
  ] },
  origin: { refs: ["run_id", "conversation_id", "context"], reader: "getAsk" },
  version: ["latest"],
  // 失效扫描由 ask-expiry 维护，没有专属的维护运行种类。
  maintenance: [],
  promotion: [],
  requires: [],
}];
