import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

/** 三个种类共用 items 侧的存储入口；提供方按记录分类，lines 是 items.kind='line'，需求另存 req_*。 */
export const contextDeclarations: readonly ContextDeclaration[] = [
  {
    id: "items",
    label: "事项和时间线",
    switchable: true,
    scopes: ["personal", "space"],
    storage: { tables: ["items", "item_events", "item_changes", "item_materials", "item_checks", "item_update_proposals"] },
    read: {
      tools: ["list_items", "read_item", "list_item_proposals"],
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
      }],
    },
    write: {
      tools: [
        "upsert_item", "note_item_change", "settle_items", "propose_item_update", "resolve_item_proposal", "sync_assigned_item",
        "propose_lines", "submit_line_state", "attach_object", "claim_commits", "submit_item_step", "split_requirements",
        "flow_start", "stage_report", "stage_reopen", "submit_flow_reconcile", "meeting_outcomes",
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
    storage: { tables: ["items", "item_events", "item_changes", "item_next", "item_materials", "item_people"] },
    read: { tools: ["list_items", "read_item", "list_item_proposals", "line_people"], search: false, injections: [] },
    write: {
      // 通用事项工具同样能写 line；propose_lines 还会把普通事项挂在线下，submit_line_state 也接受顶层事项。
      tools: [
        "upsert_item", "note_item_change", "settle_items", "propose_item_update", "resolve_item_proposal", "sync_assigned_item",
        "propose_lines", "submit_line_state", "line_people", "attach_object", "claim_commits", "submit_item_step", "split_requirements",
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
    storage: { tables: ["req_nodes", "req_versions", "req_links", "req_status", "req_tests", "req_rowids", "reqs_fts"] },
    read: { tools: ["req_tree", "req_read"], search: true, injections: [] },
    write: { tools: ["save_requirements", "split_requirements", "report_tests"], check: "reqOpSchema" },
    origin: { refs: ["refs", "source_refs"], reader: "reqDetail" },
    version: ["latest", "append"],
    maintenance: ["req-split", "code", "review"],
    promotion: [],
    // indexReq 直接写统一检索；需求树独立于事项，交办与测试的事项关联是可选输入。
    requires: ["search"],
  },
];
