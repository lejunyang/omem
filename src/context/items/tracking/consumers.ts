import type { ConsumerDeclaration } from "../../../kernel/modules/context-types.ts";

export const consumers: readonly ConsumerDeclaration[] = [
  // files 从事项的目录（src/context/items/）写起。团队订阅带来的事项归谁（people.ts），总览里挂着的外部对象现在在哪几个阶段（overview.ts），
  // 需求上的提醒凭什么事实、现在有哪些、说“不对”以后提议改标准（signals/）。
  {
    id: "tracking",
    roles: [],
    runs: [],
    reads: [{ kind: "items", required: true }, { kind: "lines", required: false }, { kind: "flows", required: true }],
    writes: [{ kind: "items", required: true }, { kind: "lines", required: false }],
    files: ["tracking/overview.ts", "tracking/people.ts", "tracking/signals/facts.ts", "tracking/signals/round.ts", "tracking/signals/store.ts", "tracking/signals/options.ts", "tracking/signals/dispute.ts"],
  },
];
