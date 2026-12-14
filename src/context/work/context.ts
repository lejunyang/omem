import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [{
  id: "work",
  label: "工作近况",
  switchable: true,
  scopes: ["personal"],
  // 个人空间的 state/work 一页（work-state.ts 17 的 WORK_STATE_PAGE）；链接、引用、写入记录的 where 只能按 page_id 认，没写。
  storage: {
    files: ["library/personal/wiki/state/work.md"],
    subsetOf: [
      { kind: "pages", tables: ["pages"], where: ["slug = 'state/work'"] },
      { kind: "pages", tables: ["page_links", "page_cites", "page_writes"] },
    ],
  },
  read: {
    tools: ["read_page"],
    search: true,
    // 同一个摘要在冷启动和页面变动的续轮使用；stamp 去重保留在会话入口。
    injections: [{
      id: "work.summary", slots: ["cold", "turn"],
      inputs: { cold: "WorkSummaryColdInput", turn: "WorkSummaryTurnInput" }, order: 10,
      condition: { when: [["chat"]], predicate: "work.summary" },
      budgets: [{ unit: "chars", max: 500, setting: "workState.briefChars" }],
    }],
  },
  write: { tools: ["write_page"], check: "keepOwnerSection" },
  origin: { refs: ["[[state/work]]", "src:<id>#Lx-Ly"], reader: "readPage" },
  version: ["git"],
  maintenance: ["work-state"],
  promotion: [],
  // 近况写回页面；事项、人物、编码和会话只是采样输入。
  requires: ["pages"],
}];
