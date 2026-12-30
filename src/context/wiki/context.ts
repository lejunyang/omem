import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [
  {
    id: "pages", label: "页面", switchable: true,
    scopes: ["personal", "space"],
    storage: {
      tables: ["pages", "page_links", "page_cites", "page_writes", "page_aliases", "page_helps"],
      files: ["library/<空间>/wiki/*.md", "library/<空间>/shelved/*.md", "library/<空间>/sections/*.md"],
    },
    read: { tools: ["search", "list_pages", "read_page", "collect_eval_case", "find_eval_evidence", "submit_eval_evidence", "answer_wiki_question", "generate_wiki", "submit_plan", "submit_page_gate", "list_wiki_sections", "nominate_distill", "pair_note"], search: true, injections: [
      // 收录提纲的目录：栏目名、什么时候看、多少页（outline/pages.ts），有提纲的空间才有。
      { id: "pages.outline", slots: ["environment"], inputs: { environment: "WikiOutlineEnvironmentInput" }, order: 5, condition: { tools: [["list_pages"]], predicate: "pages.outline" } },
    ] },
    write: { tools: ["write_page", "correct_page", "move_page", "confirm_page", "submit_outline", "save_wiki_section", "review_reply_outcomes"], check: "checkPageWrite", review: "submit_page_check" },
    origin: { refs: ["[[slug]]", "src:<id>#Lx-Ly"], reader: "pageAsOf" },
    version: ["git"],
    maintenance: ["wiki-plan", "wiki-write", "wiki-lint", "wiki-organize", "wiki-resolve", "wiki-sweep", "distill"],
    promotion: [], requires: ["sources", "search"],
  },
];
