import type { ConsumerDeclaration } from "../../../kernel/modules/context-types.ts";

export const consumers: readonly ConsumerDeclaration[] = [
  // files 从事项的目录（src/context/items/）写起。团队订阅带来的事项归谁（people.ts），总览里挂着的外部对象现在在哪几个阶段（overview.ts），
  // 需求的群在哪（groups/find.ts）和机器人进群后挂到事项上（groups/join.ts），
  // 需求上的提醒凭什么事实、现在有哪些、说“不对”以后提议改标准（signals/），往群里推送什么、在群里找谁（push/），
  // 大需求里谁等谁、里程碑到哪了、升级和并回（plan/），照需求文档拆成几件、确认以后建好（breakdown/），
  // 推送、提醒和定级有没有用（effects/）。
  {
    id: "tracking",
    roles: [],
    runs: [],
    reads: [
      { kind: "items", required: true }, { kind: "lines", required: false }, { kind: "flows", required: true },
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "asks", required: false },
    ],
    writes: [
      { kind: "items", required: true }, { kind: "lines", required: false }, { kind: "asks", required: false },
      { kind: "sources", required: false }, { kind: "people", required: false }, // 新群先占一份空的材料；存材料的函数也会写人物。
    ],
    files: ["tracking/local.ts", "tracking/pmo.ts", "tracking/request-turn.ts", "tracking/effects/requests.ts", "tracking/overview.ts", "tracking/people.ts", "tracking/groups/find.ts", "tracking/groups/join.ts", "tracking/groups/asks.ts",
      "tracking/signals/facts.ts", "tracking/signals/round.ts", "tracking/signals/store.ts", "tracking/signals/options.ts", "tracking/signals/dispute.ts",
      "tracking/push/changes.ts", "tracking/push/confirm.ts", "tracking/push/direct.ts", "tracking/push/nudge.ts", "tracking/push/outcome.ts", "tracking/push/round.ts",
      "tracking/push/send.ts", "tracking/push/status.ts", "tracking/push/view.ts",
      "tracking/effects/daily.ts", "tracking/effects/limits.ts", "tracking/effects/posts.ts", "tracking/effects/propose.ts", "tracking/effects/rows.ts", "tracking/effects/signals.ts", "tracking/effects/tiers.ts", "tracking/effects/tune.ts", "tracking/effects/view.ts",
      "tracking/plan/board.ts", "tracking/plan/links.ts", "tracking/plan/milestones.ts", "tracking/plan/store.ts", "tracking/plan/upgrade.ts", "tracking/plan/view.ts",
      "tracking/breakdown/apply.ts", "tracking/breakdown/assign.ts", "tracking/breakdown/start.ts", "tracking/breakdown/state.ts", "tracking/breakdown/table.ts"],
  },
];
