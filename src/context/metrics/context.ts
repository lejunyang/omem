import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [
  {
    id: "definitions", label: "口径", switchable: true,
    scopes: ["personal", "space"],
    // 与 sources 共用存储：sources.kind='work' 的口径工作文件，由提供方按路径分类区分。
    storage: { tables: ["sources"] },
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
    // 焦点中的指标段仍由 items.focus 组合提供；本期不再登记另一份焦点注入。
    read: { tools: ["metric_read"], search: false, injections: [] },
    write: { tools: ["metric_define", "metric_record"], check: "defineMetric", review: "judgeMetricProposal" },
    origin: { refs: ["src:<id>#Lx-Ly", "run:<id>"], reader: "readMetric" },
    version: ["latest", "append"], maintenance: ["heartbeat"], promotion: [],
  },
];
