import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

/** 三个种类共用 items 侧的存储入口；提供方按记录分类，lines 是 items.kind='line'，需求另存 req_*。 */
export const contextDeclarations: readonly ContextDeclaration[] = [
  {
    id: "items",
    label: "事项和时间线",
    switchable: true,
    scopes: ["personal", "space"],
    storage: { tables: ["items", "item_events", "item_changes", "item_materials", "item_checks", "item_update_proposals", "item_links", "item_object_skips"] },
    object: {
      ref: "item", tool: "read_item", key: "change", history: false, changes: "revision",
      fields: [
        { id: "title", label: "事项标题", type: "text", compare: ["contains", "eq"], change: "source" },
        { id: "status", label: "事项状态", type: "text", compare: ["eq"], change: "source" },
        { id: "owner", label: "事项所属用户", type: "text", compare: ["eq"], change: "read" },
        { id: "due", label: "正式截止时间", type: "date", compare: ["range"], change: "source" },
        { id: "promiser", label: "答复成员", type: "text", many: true, personal: true, compare: ["eq"], change: "read" },
        { id: "promise", label: "承诺时间", type: "date", many: true, personal: true, compare: ["range"], change: "confirm" },
        { id: "review", label: "约定复查时间", type: "date", many: true, personal: true, compare: ["range"], change: "confirm" },
        { id: "promiseState", label: "承诺复查状态", type: "text", many: true, personal: true, compare: ["eq"], change: "read" },
      ],
    },
    read: {
      tools: [
        "list_items", "read_item", "read_acceptance", "preview_request", "propose_item_commitment", "read_line_overview", "list_item_proposals", "assess_design", "close_direction", "continue_code_run",
        "delegate_code", "message_supervisor", "notify", "propose_directions", "propose_situation", "queue_study_fixes",
        "inspect_item_notification", "read_item_repair", "read_design", "read_ledger", "read_run", "record_finding", "record_follow_trial", "refresh_item_notification",
        "repair_item_association", "review_branch", "revise_study_finding", "set_chat_watch", "start_long_task",
        "start_situation", "study_push", "supervise_report", "take_over_run", "trial_report", "uidesign_brief", "uidesign_fix",
        "uidesign_proto_promote", "uidesign_proto_snapshot", "uidesign_proto_start", "uidesign_proto_status", "update_situation",
        "work_status",
      ],
      search: false,
      injections: [{
        id: "items.focus",
        slots: ["turn"],
        inputs: { turn: "ItemsFocusTurnInput" },
        order: 20,
        condition: { when: [["chat"]], predicate: "items.focus" },
        group: "focus",
        budgets: [{ unit: "chars", max: 1800, setting: "sessions.turnContextChars" }],
        // 组合按剩余额截断：线 300、下一步 225、事项 175、阶段 160、待定 260、变化 400、指标 235、取舍 260、关注 200。
        // 此处只声明共享总预算；可选子段由各提供方绑定，首次/hash/20 轮仍由会话入口控制。
      }, {
        id: "items.ingest", slots: ["task"], inputs: { task: "IngestItemsTaskInput" }, order: 30,
        condition: { when: [["ingest"]], tools: [["note_item_change", "notify"]] },
        taskSkill: [
          { name: "item-follow", condition: { tools: [["note_item_change"]] } },
          { name: "item-watch", condition: { when: [["item-watch"]] } },
        ],
      }],
    },
    write: {
      tools: [
        "upsert_item", "note_item_change", "settle_items", "propose_item_commitment", "propose_item_update", "resolve_item_proposal", "sync_assigned_item",
        "propose_lines", "submit_line_state", "attach_object", "claim_commits", "submit_item_step", "split_requirements",
        "flow_start", "stage_report", "stage_reopen", "submit_flow_reconcile", "meeting_outcomes", "message_supervisor",
        "repair_item_association", "start_long_task", "start_situation", "supervise_report", "uidesign_proto_promote",
        "uidesign_proto_status", "update_situation",
      ],
      check: "validateItemRefs",
    },
    origin: { refs: ["source_refs", "item-event:<syncKey>"], reader: "itemEvents" },
    version: ["latest", "timeline"],
    maintenance: ["item-settle", "item-deadline-check", "item-follow", "item-takeover", "commit-claim"],
    promotion: [],
    requires: [],
  },
  {
    id: "lines",
    label: "工作线",
    switchable: true,
    scopes: ["personal", "space"],
    // 工作线是 items 里 kind=line 的行（work/lines.ts 375）；下一步和跟进的人、里程碑只属于线（迁移 0111-0147 的 item_next、0223-0279 的 item_people、0314 的 item_milestones）。
    storage: {
      tables: ["item_next", "item_people", "item_milestones"],
      subsetOf: [{ kind: "items", tables: ["items", "item_events", "item_changes", "item_materials"], where: ["kind = 'line'"] }],
    },
    read: { tools: ["list_items", "read_item", "preview_request", "propose_item_commitment", "list_item_proposals", "line_people", "read_line_overview"], search: false, injections: [] },
    write: {
      // 通用事项工具同样能写 line；propose_lines 还会把普通事项挂在线下，submit_line_state 也接受顶层事项。
      tools: [
        "upsert_item", "note_item_change", "settle_items", "propose_item_commitment", "propose_item_update", "resolve_item_proposal", "sync_assigned_item",
        "propose_lines", "propose_breakdown", "submit_line_state", "line_people", "attach_object", "claim_commits", "submit_item_step", "split_requirements",
        "flow_start", "stage_report", "stage_reopen", "submit_flow_reconcile", "meeting_outcomes",
      ],
      check: "lineOfRun",
    },
    origin: { refs: ["source_refs", "refs", "item-event:<syncKey>"], reader: "lineTimeline" },
    version: ["latest", "timeline"],
    maintenance: ["work-state", "item-follow", "item-settle", "item-deadline-check"],
    promotion: [],
    // createLine/submitLineState 使用事项树、状态、时间线和下一步，属于硬依赖。
    requires: ["items"],
  },
  {
    id: "requirements",
    label: "需求",
    switchable: true,
    scopes: ["personal", "space"],
    // 检索索引 reqs_fts / req_rowids 归检索支撑。
    storage: { tables: ["req_nodes", "req_versions", "req_links", "req_status", "req_tests"] },
    read: { tools: [
      "req_tree", "req_read", "assess_design", "start_situation", "submit_change_points", "update_situation",
    ], search: true, injections: [] },
    write: { tools: ["save_requirements", "split_requirements", "report_tests", "submit_change_points"], check: "reqOpSchema" },
    origin: { refs: ["refs", "source_refs"], reader: "reqDetail" },
    version: ["latest", "append"],
    maintenance: ["req-split", "code", "review"],
    promotion: [],
    // indexReq 直接写统一检索；需求树独立于事项，交办与测试的事项关联是可选输入。
    requires: ["search"],
  },
];
