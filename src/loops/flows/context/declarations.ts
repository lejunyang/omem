import type { ContextDeclaration } from "../../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [{
  id: "flows",
  label: "流程阶段",
  switchable: true,
  scopes: ["personal", "space", "library"],
  storage: {
    tables: ["item_flows", "item_tickets", "item_stages", "item_stage_log", "item_flow_rounds", "flow_objects", "flow_signals", "flow_gate_grants", "item_flow_reviews"],
    files: ["library/_flows/*.yaml"],
  },
  object: {
    ref: "item", tool: "read_item", key: "流程阶段编号", history: false, changes: "revision",
    fields: [
      { id: "item", label: "所属事项", type: "reference", target: "items", compare: ["eq"], change: "read" },
      { id: "round", label: "当前轮次", type: "number", compare: ["eq"], change: "read" },
      { id: "stage", label: "流程阶段", type: "text", many: true, compare: ["eq"], change: "read" },
      { id: "state", label: "阶段状态", type: "text", many: true, compare: ["eq"], change: "read" },
      { id: "acceptance", label: "本次业务验收状态", type: "text", many: true, compare: ["eq"], change: "confirm" },
      { id: "reviewer", label: "本版验收人", type: "text", many: true, compare: ["eq"], change: "confirm" },
      { id: "deliverable", label: "验收版本和依据", type: "text", many: true, change: "confirm" },
      { id: "assignee", label: "阶段当前指派", type: "text", many: true, compare: ["eq"], change: "confirm" },
    ],
  },
  read: { tools: [
    "list_flows", "read_acceptance", "preview_request", "read_item", "read_flow_object", "read_flow_reviews", "close_direction", "message_supervisor", "notify",
    "propose_directions", "read_ledger", "read_run", "record_finding", "record_follow_trial", "study_push", "supervise_report",
    "trial_report", "work_status",
  ], search: false, injections: [] },
  write: { tools: [
    "save_flow", "flow_start", "propose_request", "stage_report", "stage_reopen", "change_flow_steps", "submit_flow_reconcile", "attach_object", "read_flow_object",
    "message_supervisor", "notify", "propose_directions",
  ], check: "parseFlowForSave" },
  origin: { refs: ["evidence", "refs", "item_id"], reader: "itemFlow" },
  version: ["latest", "append", "git"],
  maintenance: ["flow-stage", "flow-runner", "flows-request", "flow-reconcile", "flow-blocker-check", "flow-review"],
  promotion: [],
  // startFlow 必须读取事项，changeStage 记事项时间线；关卡经 createAsk 等待接收人决定。
  // 需求、技能以及研究/设计/编码 runner 是可选输入，不进入必需边。
  requires: ["items", "asks"],
}];
