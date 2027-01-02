import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [
  {
    id: "definitions", label: "口径", switchable: true,
    scopes: ["personal", "space"],
    // 与 sources 共用存储：数据/口径/ 下的工作文件（sources/work.ts 52、insights/search-funnel.ts 16），由提供方按路径分类区分。
    // Wiki 里的正文文件由 wiki/records/files.ts 读写，归属在 definition_files。
    storage: { tables: ["definition_files"], subsetOf: [{ kind: "sources", tables: ["sources"], where: ["uri like 'work/数据/口径/%'"] }] },
    object: {
      ref: "src", tool: "read_source", byName: true, key: "字段名", history: false, changes: "revision",
      fields: [
        { id: "table", label: "完整表名", type: "text", compare: ["eq"], change: "read" },
        { id: "title", label: "标题", type: "text", compare: ["eq", "contains"], change: "source" },
        { id: "about", label: "对象说明", type: "text", many: true, compare: ["contains"], change: "source" },
        { id: "note", label: "未按字段拆分的说明", type: "text", many: true, compare: ["contains"], change: "source" },
        { id: "alias", label: "别名", type: "text", many: true, compare: ["eq"], change: "source" },
        { id: "column", label: "字段名", type: "text", many: true, compare: ["eq"], change: "source" },
        { id: "meaning", label: "字段含义", type: "text", many: true, compare: ["contains"], change: "source" },
        { id: "values", label: "字段取值", type: "text", many: true, change: "source" },
        { id: "usage", label: "适用场景", type: "text", many: true, compare: ["contains"], change: "source" },
        { id: "question", label: "常见问法", type: "text", many: true, compare: ["contains"], change: "source" },
        { id: "filter", label: "筛选和去重", type: "text", many: true, compare: ["contains"], change: "source" },
        { id: "warning", label: "常见误用", type: "text", many: true, compare: ["contains"], change: "source" },
        { id: "pending", label: "待确认", type: "text", many: true, change: "source" },
        { id: "confirmed", label: "原文的最近确认日期", type: "date", compare: ["range"], change: "source" },
      ],
    },
    read: { tools: ["search", "scan", "read_source"], search: true, injections: [] },
    write: { tools: ["write_file"], check: "checkDefinitionWrite" },
    origin: { refs: ["src:<id>#Lx-Ly"], reader: "readSource" },
    version: ["latest"], maintenance: ["distill-scout", "wiki-write", "distill"], promotion: [],
    requires: ["sources"],
  },
  {
    id: "metrics", label: "指标", switchable: true,
    scopes: ["personal", "space"], storage: { tables: ["metrics", "metric_points"] },
    // 只供 items.focus 的原组合入口调用，不在消息中单独追加。
    read: { tools: ["metric_read"], search: false, injections: [{
      id: "metrics.focus", slots: ["turn"], inputs: { turn: "MetricsFocusTurnInput" }, order: 10,
      condition: { when: [["chat"]], predicate: "metrics.focus" }, group: "focus",
      budgets: [{ unit: "chars", max: 235 }],
    }] },
    write: { tools: ["metric_define", "metric_record"], check: "defineMetric", review: "judgeMetricProposal" },
    origin: { refs: ["src:<id>#Lx-Ly", "run:<id>"], reader: "readMetric" },
    version: ["latest", "append"], maintenance: ["heartbeat"], promotion: [],
  },
];
