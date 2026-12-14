import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [
  {
    id: "definitions", label: "口径", switchable: true,
    scopes: ["personal", "space"],
    // 与 sources 共用存储：数据/口径/ 下的工作文件（sources/work.ts 52、insights/search-funnel.ts 16），由提供方按路径分类区分。
    storage: { subsetOf: [{ kind: "sources", tables: ["sources"], where: ["uri like 'work/数据/口径/%'"] }] },
    read: { tools: ["search", "scan", "read_source"], search: true, injections: [] },
    write: { tools: ["write_file"], check: "checkDefinitionWrite" },
    origin: { refs: ["src:<id>#Lx-Ly"], reader: "readSource" },
    // writeWorkFile 当前重写 sources 正文，没有独立文件或 Git 版本写入。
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
