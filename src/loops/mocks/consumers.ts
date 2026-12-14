import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // assist.ts：importText 保存采样，再经 ask 交会话。
  {
    id: "mocks.assist",
    roles: [],
    runs: ["ask"],
    reads: [{ kind: "sources", required: false }, { kind: "chats", required: false }],
    writes: [{ kind: "sources", required: true }, { kind: "chats", required: false }],
    files: ["assist.ts", "conversation.ts"],
  },
  // sites.ts：站点和集属于模块数据；link_site 的确认写待决。
  {
    id: "mocks.site-link",
    roles: [],
    runs: [],
    reads: [{ kind: "asks", required: false }],
    writes: [{ kind: "asks", required: false }],
    files: ["sites.ts"],
  },
  // store.ts / preview-mock.ts：Mock 集、修订与预览只用模块数据，不冒充材料。
  {
    id: "mocks.sets",
    roles: [],
    runs: [],
    reads: [],
    writes: [],
    files: ["preview-mock.ts", "store.ts"],
  },
];
