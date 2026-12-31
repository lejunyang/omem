import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [
  {
    id: "sources", label: "材料", switchable: false,
    scopes: ["personal", "space"],
    storage: { tables: ["sources", "source_addresses", "work_products", "chunks", "symbols", "code_refs", "source_findings", "source_notes", "source_reading_pace"] },
    read: {
      tools: ["search", "scan", "find_symbol", "read_source", "read_run", "find_eval_evidence", "submit_eval_evidence", "source_outline", "list_sources", "list_runs", "read_findings", "find_to_delete"],
      search: true,
      // 材料片段和整理发现由原入口构造 task；保持行号、引用和顺序，不再复制正文。
      injections: [],
    },
    write: {
      tools: [
        "import_url", "save_note", "write_file", "move_file", "describe_source", "classify_source", "set_source_attention", "set_reading_pace",
        "annotate_source", "review_notes", "digest_results", "record_findings", "revise_source_finding", "lark_wiki_crawl", "peer_read",
        "save_rule", "personal_rules", "save_situation", "wake",
      ],
    },
    origin: { refs: ["src:<id>#Lx-Ly"], reader: "readSource" },
    version: ["latest", "append"],
    maintenance: ["ingest", "digest", "triage", "archive", "sync", "note-review", "quality-audit"],
    promotion: [],
    requires: ["search"],
  },
  {
    id: "chats", label: "聊天", switchable: true,
    scopes: ["personal", "space"],
    // 聊天材料是 sources 里 kind=chat 的行（profiles.ts 195、chat-brief.ts 126）；原始消息和滚动摘要各有记录。
    storage: {
      tables: ["conversations", "messages", "lark_messages"],
      subsetOf: [{ kind: "sources", tables: ["sources"], where: ["kind = 'chat'"] }],
    },
    read: {
      tools: [
        "search", "scan", "read_source", "list_runs", "list_conversations", "read_conversation", "lark_chat_history", "collect_eval_case",
        "lark_message_file", "lark_read", "read_situation_review", "set_lark_backfill", "set_lark_capture_policy", "set_lark_subscription", "trial_report", "update_situation",
      ],
      search: true, injections: [],
    },
    // 采集器和会话入口追加原话，通用 Agent 没有改原话工具。
    write: { tools: [] },
    origin: { refs: ["src:<id>#Lx-Ly", "msg:<id>"], reader: "renderMessageSource" },
    version: ["append"], maintenance: ["thread-summary"], promotion: [],
    requires: ["sources"],
  },
  {
    id: "people", label: "人物与群画像", switchable: true,
    // 共享事实按设计暂声明 space，没有 space_id；可见性由引用限定，个人卡另存 Wiki。
    scopes: ["space"],
    // 人物卡是 pages 里 people/ 下的页（work-state.ts 65），或 frontmatter kind: person 的页（pages/storage.ts 143 把它写进 pages.kind）。
    storage: {
      tables: ["profile_facts"], files: ["library/<空间>/wiki/people/*.md"],
      subsetOf: [{ kind: "pages", tables: ["pages"], where: ["slug like 'people/%'", "kind = 'person'"] }],
    },
    read: {
      tools: ["read_profile", "read_page"], search: false,
      // 原入口可把 2400 字总预算改为 1800/1500/1200；条数依次为群、人、线，顺序和余量仍归提供方。
      injections: [
        {
          id: "people.context", slots: ["task", "cold"],
          inputs: { task: "PeopleContextTaskInput", cold: "PeopleContextColdInput" }, order: 20,
          condition: { predicate: "people.contextAvailable" }, group: "people.context",
          budgets: [{ unit: "chars", max: 2400 }, { unit: "items", max: 4 }, { unit: "items", max: 8 }, { unit: "items", max: 6 }],
        },
      ],
    },
    write: { tools: ["update_profile", "write_page"], check: "writeProfileFact" },
    origin: { refs: ["src:<id>#Lx-Ly", "[[personal:people/<名字>]]"], reader: "profileFacts" },
    version: ["supersede", "git"], maintenance: ["ingest", "wiki-write", "work-state"], promotion: [],
    requires: ["sources"],
  },
];
