import type { ContextDeclaration } from "../../modules/context-types.ts";

// agents 关闭时只停档案知识的读写和目录注入；内置角色加载仍由内核负责，之后实现开关时须保留。
export const contextDeclarations: readonly ContextDeclaration[] = [{
  id: "agents",
  label: "档案与内置角色",
  switchable: true,
  scopes: ["space", "library"],
  storage: {
    tables: ["profile_proposals"],
    files: ["library/_agents/*.md", "library/_roles/*.md", "library/_roles/.base/*.md", "library/_roles/*.overlay.yaml"],
  },
  read: {
    tools: ["list_agents", "read_change", "save_rule", "set_chat_watch"],
    search: false,
    injections: [{
      id: "agents.index", slots: ["environment"], inputs: { environment: "AgentsIndexEnvironmentInput" }, order: 40,
      // 只给未指定 spec 的主助手带目录，predicate 保留角色判定。
      condition: { tools: [["run_agent", "ask_agent"]], predicate: "agents.index" },
    }],
  },
  write: { tools: ["save_agent", "save_skill", "propose_profile_change", "revise_proposal", "save_rule", "set_chat_watch"], check: "agentSpecSchema / parseRoleText" },
  origin: { refs: ["Git 历史", "profile_proposals.run_id"], reader: "agentSpecHistory / roleHistory" },
  version: ["git"],
  maintenance: ["profile-review", "role-merge"],
  promotion: [],
}];
