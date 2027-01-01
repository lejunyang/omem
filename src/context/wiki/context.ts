import type { ContextDeclaration } from "../../kernel/modules/context-shape.ts";

/** 普通 Wiki 页可以由栏目指明出处的字段。字段名固定，栏目里的小节名由维护者选。 */
export const pageFields = {
  usage: "适用场景", scope: "适用范围", warning: "易混条件", meaning: "含义",
  grain: "统计粒度", timezone: "业务时区", filter: "筛选和去重", join: "关联规则", verification: "核对方法",
} as const;
export type PageField = keyof typeof pageFields;

export const contextDeclarations: readonly ContextDeclaration[] = [
  {
    id: "pages", label: "页面", switchable: true,
    scopes: ["personal", "space"],
    storage: {
      tables: ["pages", "page_links", "page_cites", "page_writes", "page_aliases", "page_helps"],
      files: ["library/<空间>/wiki/*.md", "library/<空间>/shelved/*.md", "library/<空间>/sections/*.md"],
    },
    object: {
      tool: "read_page", ref: "page", history: false, changes: "revision",
      fields: [
        { id: "title", label: "标题", type: "text", compare: ["contains", "eq"], change: "source" },
        { id: "question", label: "常见问法", type: "text", many: true, compare: ["contains"], change: "source" },
        ...Object.entries(pageFields).map(([id, label]) => ({ id, label, type: "text" as const, compare: ["contains"] as const, change: "source" as const })),
      ],
    },
    read: { tools: ["search", "list_pages", "read_page", "collect_eval_case", "find_eval_evidence", "submit_eval_evidence", "answer_wiki_question", "generate_wiki", "submit_plan", "submit_page_gate", "list_wiki_sections", "nominate_distill", "pair_note"], search: true, injections: [
      // 目录提纲的目录：栏目名、什么时候看、多少页（outline/pages.ts），有提纲的空间才有。
      { id: "pages.outline", slots: ["environment"], inputs: { environment: "WikiOutlineEnvironmentInput" }, order: 5, condition: { tools: [["list_pages"]], predicate: "pages.outline" } },
    ] },
    write: { tools: ["write_page", "correct_page", "move_page", "submit_organization", "propose_page_merge", "confirm_page", "submit_outline", "save_wiki_section", "review_reply_outcomes"], check: "checkPageWrite", review: "submit_page_check" },
    origin: { refs: ["[[slug]]", "src:<id>#Lx-Ly"], reader: "pageAsOf" },
    version: ["git"],
    maintenance: ["wiki-plan", "wiki-write", "wiki-lint", "wiki-organize", "wiki-resolve", "wiki-sweep", "distill"],
    promotion: [], requires: ["sources", "search"],
  },
];
