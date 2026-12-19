import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [
  {
    id: "pages", label: "页面", switchable: true,
    scopes: ["personal", "space"],
    storage: {
      tables: ["pages", "page_links", "page_cites", "page_writes", "page_aliases", "page_helps"],
      files: ["library/<空间>/wiki/*.md"],
    },
    read: { tools: ["search", "list_pages", "read_page", "collect_eval_case", "answer_wiki_question", "generate_wiki", "submit_plan", "nominate_distill", "pair_note"], search: true, injections: [] },
    write: { tools: ["write_page", "correct_page", "move_page", "confirm_page", "review_reply_outcomes"], check: "checkPageWrite", review: "submit_page_check" },
    origin: { refs: ["[[slug]]", "src:<id>#Lx-Ly"], reader: "pageAsOf" },
    version: ["git"],
    maintenance: ["wiki-plan", "wiki-write", "wiki-lint", "wiki-organize", "wiki-resolve", "wiki-sweep", "distill"],
    promotion: [], requires: ["sources", "search"],
  },
];
