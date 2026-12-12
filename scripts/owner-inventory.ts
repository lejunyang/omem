import ts from "typescript";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const CATEGORIES = ["default", "literal", "gate", "owner-of", "recipient", "payer", "other", "pending"] as const;
export type Category = typeof CATEGORIES[number];
export type GateKind = "admin" | "decision";
export interface Override {
  file: string;
  /** Restrict a reviewed exception to a function or source line; never override defaults/imports. */
  function?: string;
  line?: number;
  column?: number;
  /** Only refine unresolved entries unless an individual reviewed location is specified. */
  from?: Category;
  category: Category;
  gateKind?: GateKind;
  reason: string;
}
export interface Entry {
  file: string;
  line: number;
  column: number;
  function: string;
  category: Category;
  gateKind?: GateKind;
  reason: string;
  syntax: string;
  background: boolean;
  parameter?: { name: string; index: number; omittedCalls: number | null; explicitUndefinedCalls: number | null };
}
export interface Inventory {
  filesScanned: number;
  entries: Entry[];
  counts: Record<Category, { references: number; files: number }>;
  directories: Record<string, Record<Category, number>>;
  gates: Record<GateKind | "pending", number>;
}

/** Positions reviewed against the phase-0 snapshot; new/shifted sites remain mechanically classified. */
const REVIEWED: readonly { file: string; category: Category; gateKind?: GateKind; reason: string; positions: readonly [number, number][] }[] = [
  { file: "src/kernel/agent/accounts/accounts.ts", category: "payer", reason: "选 AI 后端、账号或读取额度状态", positions: [[601, 27], [602, 93]] },
  { file: "src/kernel/agent/accounts/state.ts", category: "payer", reason: "选 AI 后端、账号或读取额度状态", positions: [[235, 43]] },
  { file: "src/kernel/agent/backends/ai-command.ts", category: "payer", reason: "选 AI 后端、账号或读取额度状态", positions: [[24, 18], [29, 18], [38, 31], [47, 20], [55, 20], [69, 18]] },
  { file: "src/kernel/agent/prompt/ai-policy-proposal.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[229, 62], [273, 22]] },
  { file: "src/kernel/agent/prompt/ai-spec.ts", category: "payer", reason: "选 AI 后端、账号或读取额度状态", positions: [[232, 18], [236, 31], [237, 45], [261, 20], [266, 55]] },
  { file: "src/kernel/asks/approval-ladder.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[75, 41]] },
  { file: "src/loops/chat/assistants.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[149, 51]] },
  { file: "src/loops/chat/assistants.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[84, 107]] },
  { file: "src/loops/chat/assistants.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[74, 30], [76, 27], [110, 18], [133, 20]] },
  { file: "src/kernel/agent/run/attachments.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[32, 18], [41, 20]] },
  { file: "src/loops/improve/behavior-changes.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[751, 14], [751, 38]] },
  { file: "src/loops/improve/behavior-changes.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[122, 32], [389, 47]] },
  { file: "src/loops/improve/behavior-changes.ts", category: "pending", reason: "筛选本人行为事件，受益人维护与全库维护的边界要在第 3 期明确", positions: [[120, 72]] },
  { file: "src/kernel/agent/backends/cloud-probe.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[201, 18], [350, 18]] },
  { file: "src/kernel/agent/backends/cloud-probe.ts", category: "owner-of", reason: "个人连接、探测缓存、演示或对话的归属", positions: [[138, 142], [321, 18]] },
  { file: "src/loops/coding/branch/code-branch.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[540, 29]] },
  { file: "src/loops/coding/checks/code-ci.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[448, 44], [465, 39]] },
  { file: "src/loops/coding/code-delivery.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[25, 32], [34, 31]] },
  { file: "src/loops/coding/loop/advance.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[255, 14], [609, 14]] },
  { file: "src/loops/coding/code-steer.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[73, 14]] },
  { file: "src/loops/coding/code-stops.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[217, 35]] },
  { file: "src/loops/coding/tasks/code-tasks.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[90, 38]] },
  { file: "src/loops/coding/code.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[542, 60]] },
  { file: "src/loops/coding/run/sync.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[213, 18], [216, 95]] },
  { file: "src/kernel/agent/commands/command-executor.ts", category: "owner-of", reason: "命令执行使用连接或凭据持有人的登录和个人目录", positions: [[106, 35], [150, 71], [152, 28], [164, 18], [186, 54], [196, 16], [234, 36], [255, 34], [260, 97], [301, 54], [301, 72], [319, 28], [323, 72], [335, 55]] },
  { file: "src/kernel/agent/commands/command-gate.ts", category: "gate", gateKind: "decision", reason: "命令审批、操作认定或代答授权的决定权", positions: [[44, 16], [56, 95], [131, 48], [510, 40], [518, 80], [713, 16], [717, 68], [722, 16], [722, 40], [726, 16], [731, 37], [746, 16]] },
  { file: "src/kernel/agent/commands/command-gate.ts", category: "owner-of", reason: "命令执行使用连接或凭据持有人的登录和个人目录", positions: [[298, 19], [300, 19]] },
  { file: "src/kernel/agent/command-gate/policy.ts", category: "gate", gateKind: "decision", reason: "命令审批、操作认定或代答授权的决定权", positions: [[96, 43]] },
  { file: "src/kernel/agent/command-gate/requests.ts", category: "gate", gateKind: "decision", reason: "命令审批、操作认定或代答授权的决定权", positions: [[336, 56]] },
  { file: "src/kernel/agent/command-gate/requests.ts", category: "owner-of", reason: "命令执行使用连接或凭据持有人的登录和个人目录", positions: [[223, 18]] },
  { file: "src/kernel/agent/commands/command-trouble.ts", category: "owner-of", reason: "命令执行使用连接或凭据持有人的登录和个人目录", positions: [[149, 72], [302, 56]] },
  { file: "src/loops/chat/commands.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[295, 37], [341, 39]] },
  { file: "src/loops/chat/commands.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[74, 22], [93, 22], [190, 22]] },
  { file: "src/loops/chat/commands.ts", category: "owner-of", reason: "个人连接、探测缓存、演示或对话的归属", positions: [[400, 37], [423, 37]] },
  { file: "src/loops/chat/commands/knowledge.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[94, 26]] },
  { file: "src/loops/chat/commands/knowledge.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[67, 48]] },
  { file: "src/loops/chat/commands/sessions.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[94, 63], [95, 32]] },
  { file: "src/loops/chat/conversation-review.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[63, 18], [143, 18]] },
  { file: "src/kernel/agent/credentials/credential-confirm.ts", category: "gate", gateKind: "decision", reason: "命令审批、操作认定或代答授权的决定权", positions: [[40, 14]] },
  { file: "src/kernel/agent/credentials/credential-execution.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[762, 18]] },
  { file: "src/kernel/agent/credentials/credential-execution.ts", category: "owner-of", reason: "命令执行使用连接或凭据持有人的登录和个人目录", positions: [[55, 79], [126, 119], [128, 67], [136, 88], [283, 30], [300, 37], [314, 44], [330, 31], [353, 35], [380, 74], [381, 17], [476, 173], [494, 91], [501, 96], [514, 98], [667, 49], [689, 16], [699, 71], [699, 119], [735, 38]] },
  { file: "src/kernel/agent/credentials/credential-outcome.ts", category: "owner-of", reason: "命令执行使用连接或凭据持有人的登录和个人目录", positions: [[43, 24], [43, 57]] },
  { file: "src/kernel/agent/credentials/credential-registry.ts", category: "owner-of", reason: "命令执行使用连接或凭据持有人的登录和个人目录", positions: [[141, 59]] },
  { file: "src/kernel/agent/credentials/credentials.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[757, 21], [760, 20]] },
  { file: "src/kernel/agent/credentials/credentials.ts", category: "owner-of", reason: "命令执行使用连接或凭据持有人的登录和个人目录", positions: [[65, 87], [114, 18], [117, 27], [170, 23], [171, 14], [181, 22], [186, 38], [310, 84], [382, 50], [579, 17], [748, 14], [752, 24]] },
  { file: "src/kernel/agent/commands/desktop-executor.ts", category: "owner-of", reason: "命令执行使用连接或凭据持有人的登录和个人目录", positions: [[39, 28]] },
  { file: "src/adapters/backends/doubao/doubao-auth.ts", category: "owner-of", reason: "命令执行使用连接或凭据持有人的登录和个人目录", positions: [[11, 18], [13, 18]] },
  { file: "src/kernel/agent/egress/egress-run.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[128, 49]] },
  { file: "src/loops/improve/evolution.ts", category: "gate", gateKind: "decision", reason: "命令审批、操作认定或代答授权的决定权", positions: [[282, 51]] },
  { file: "src/loops/chat/front-desk.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[55, 74], [55, 94]] },
  { file: "src/loops/chat/front-desk.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[70, 143]] },
  { file: "src/loops/chat/front-desk.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[248, 18], [319, 26]] },
  { file: "src/kernel/agent/session/inbox.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[116, 57], [316, 108], [341, 73]] },
  { file: "src/kernel/agent/session/inbox.ts", category: "owner-of", reason: "个人连接、探测缓存、演示或对话的归属", positions: [[250, 42]] },
  { file: "src/kernel/agent/session/inbox.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[210, 42], [222, 134]] },
  { file: "src/context/sources/jobs/ingest.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[428, 27]] },
  { file: "src/kernel/agent/jobs/periodic.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[64, 19], [64, 67], [68, 30], [87, 16], [136, 57], [152, 138], [156, 33]] },
  { file: "src/loops/chat/live-progress.ts", category: "gate", gateKind: "admin", reason: "后台工具标题含执行细节，按实例管理查看权限隔离", positions: [[40, 38]] },
  { file: "src/kernel/agent/commands/operation-facts.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[73, 14], [82, 14]] },
  { file: "src/kernel/agent/run/own-run.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[131, 77]] },
  { file: "src/loops/chat/owner-now.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[236, 37]] },
  { file: "src/loops/chat/owner-now.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[77, 20]] },
  { file: "src/kernel/agent/host/peer-agent.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[110, 18]] },
  { file: "src/kernel/agent/host/peer-agent.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[156, 26], [157, 77]] },
  { file: "src/kernel/agent/host/peer-agent.ts", category: "other", reason: "展示名字、来源标签或用户枚举", positions: [[154, 34]] },
  { file: "src/context/work/peer-work.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[27, 24], [58, 34]] },
  { file: "src/kernel/agent/session/person-sessions.ts", category: "other", reason: "展示名字、来源标签或用户枚举", positions: [[52, 18]] },
  { file: "src/kernel/agent/session/person-sessions.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[41, 48], [47, 58]] },
  { file: "src/context/skills/personal-skills.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[36, 21], [134, 49], [150, 29]] },
  { file: "src/kernel/preview/preview-access.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[33, 18], [150, 18]] },
  { file: "src/loops/improve/probe.ts", category: "owner-of", reason: "个人连接、探测缓存、演示或对话的归属", positions: [[117, 45], [122, 50], [122, 111], [233, 28]] },
  { file: "src/kernel/agent/sandbox/protected-run.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[63, 104]] },
  { file: "src/loops/chat/quiet-followup.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[40, 118]] },
  { file: "src/loops/chat/reply-outcomes.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[124, 73], [412, 152], [425, 28]] },
  { file: "src/loops/coding/review/review-sync.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[99, 14]] },
  { file: "src/kernel/agent/accounts/run-account.ts", category: "payer", reason: "选 AI 后端、账号或读取额度状态", positions: [[29, 40]] },
  { file: "src/kernel/agent/run/run-writes.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[107, 16], [118, 16]] },
  { file: "src/kernel/agent/run/runner.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[614, 54]] },
  { file: "src/kernel/agent/run/prepare.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[289, 161], [304, 30], [309, 42], [322, 33], [336, 192], [341, 39], [372, 23], [419, 27], [434, 30], [472, 33], [507, 280]] },
  { file: "src/kernel/agent/run/prepare.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[383, 116], [435, 45], [435, 1007]] },
  { file: "src/kernel/agent/run/prepare.ts", category: "owner-of", reason: "个人连接、探测缓存、演示或对话的归属", positions: [[111, 41]] },
  { file: "src/kernel/agent/run/prepare.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[312, 50]] },
  { file: "src/kernel/agent/run/profiles.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[132, 43]] },
  { file: "src/kernel/agent/run/profiles.ts", category: "payer", reason: "选 AI 后端、账号或读取额度状态", positions: [[116, 27]] },
  { file: "src/kernel/agent/sandbox/sandbox-grants.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[187, 17], [221, 17], [277, 29], [320, 80]] },
  { file: "src/loops/intake/session.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[49, 34], [60, 31]] },
  { file: "src/context/skills/skill-promote.ts", category: "other", reason: "展示名字、来源标签或用户枚举", positions: [[130, 20]] },
  { file: "src/kernel/agent/accounts/space-payer.ts", category: "payer", reason: "选 AI 后端、账号或读取额度状态", positions: [[81, 99]] },
  { file: "src/loops/chat/steer.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[167, 20], [174, 18]] },
  { file: "src/loops/chat/steer.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[110, 27]] },
  { file: "src/adapters/channels/lark/tools/administration.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[116, 37]] },
  { file: "src/adapters/channels/lark/tools/documents.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[42, 28], [49, 16], [295, 33], [316, 51]] },
  { file: "src/adapters/channels/lark/tools/history.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[27, 48]] },
  { file: "src/adapters/channels/lark/tools/invites.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[203, 72]] },
  { file: "src/adapters/remote/tools/browser.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[82, 37]] },
  { file: "src/agents/tools.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[182, 74]] },
  { file: "src/agents/tools.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[223, 29], [226, 29]] },
  { file: "src/app/tools/ai-policy.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[14, 37]] },
  { file: "src/app/tools/delegation.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[374, 39]] },
  { file: "src/app/tools/delegation.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[246, 64]] },
  { file: "src/app/tools/evaluation.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[25, 51], [25, 165]] },
  { file: "src/app/tools/items.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[286, 77]] },
  { file: "src/app/tools/lark.ts", category: "gate", gateKind: "decision", reason: "命令审批、操作认定或代答授权的决定权", positions: [[714, 52]] },
  { file: "src/app/tools/lark.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[508, 25]] },
  { file: "src/app/tools/lark.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[222, 35]] },
  { file: "src/app/tools/lark.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[72, 15]] },
  { file: "src/app/tools/lark.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[202, 49]] },
  { file: "src/app/tools/notify.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[69, 47]] },
  { file: "src/app/tools/reminders.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[40, 33]] },
  { file: "src/app/tools/rules.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[60, 92]] },
  { file: "src/app/tools/rules.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[48, 47]] },
  { file: "src/app/tools/runs.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[27, 77], [53, 50], [55, 35]] },
  { file: "src/app/tools/skills.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[50, 24]] },
  { file: "src/context/items/tools/lines.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[73, 80]] },
  { file: "src/context/items/tools/lines.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[50, 102], [50, 110]] },
  { file: "src/context/items/tools/lines.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[40, 31]] },
  { file: "src/context/skills/tools/library.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[26, 44], [108, 28]] },
  { file: "src/context/sources/tools/catalog.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[153, 40]] },
  { file: "src/context/sources/tools/catalog.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[81, 37]] },
  { file: "src/context/sources/tools/resolve.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[111, 52]] },
  { file: "src/kernel/tools/catalog.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[47, 48]] },
  { file: "src/kernel/tools/files.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[35, 24]] },
  { file: "src/kernel/tools/turn.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[31, 25], [98, 16]] },
  { file: "src/loops/chat/tools/turn.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[125, 37]] },
  { file: "src/loops/coding/tools/reviews.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[108, 20]] },
  { file: "src/loops/coding/tools/workspace.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[26, 37], [77, 37], [147, 37], [159, 37]] },
  { file: "src/loops/coding/tools/workspace.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[106, 51]] },
  { file: "src/loops/flows/tools/objects.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[41, 37], [51, 82], [118, 37]] },
  { file: "src/loops/flows/tools/objects.ts", category: "recipient", reason: "运行受益人、通知收件人或给收件人的处理策略", positions: [[141, 134]] },
  { file: "src/loops/intake/tools/metrics.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[47, 39]] },
  { file: "src/loops/rules/tools/manage.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[96, 37], [124, 43], [124, 78]] },
  { file: "src/loops/rules/tools/manage.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[53, 17]] },
  { file: "src/loops/rules/tools/manage.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[24, 49]] },
  { file: "src/loops/rules/tools/wiki.ts", category: "gate", gateKind: "decision", reason: "确认、采纳、续轮或执行授权的决定权", positions: [[38, 39]] },
  { file: "src/kernel/agent/session/turn-others.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[29, 35], [35, 83], [36, 135], [40, 78], [50, 93]] },
  { file: "src/kernel/identity/audit-view.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[194, 159]] },
  { file: "src/kernel/identity/chat-readers.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[45, 18], [164, 18], [197, 18], [214, 18]] },
  { file: "src/kernel/identity/external-tools.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[49, 16]] },
  { file: "src/kernel/identity/http.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[426, 98], [481, 22], [484, 16], [667, 33], [674, 25]] },
  { file: "src/kernel/identity/http.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[54, 33], [264, 59], [471, 60]] },
  { file: "src/adapters/channels/lark/auth/lark-user.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[70, 18]] },
  { file: "src/kernel/identity/login/login.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[197, 50], [233, 185]] },
  { file: "src/kernel/identity/member-management.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[31, 17]] },
  { file: "src/kernel/identity/stored-files.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[27, 18]] },
  { file: "src/adapters/remote/watch/watches.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[53, 16]] },
  { file: "src/kernel/channels/common.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[63, 45]] },
  { file: "src/adapters/channels/lark/bot/lark-actions.ts", category: "gate", gateKind: "decision", reason: "处理卡片、模型确认或通知反馈", positions: [[410, 30], [490, 65], [525, 28]] },
  { file: "src/adapters/channels/lark/bot/lark-actions.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[161, 37], [545, 29], [549, 27]] },
  { file: "src/adapters/channels/lark/cards/lark-asks.ts", category: "recipient", reason: "选择私聊收件人、通知目标或草稿确认人", positions: [[242, 35], [247, 35], [265, 33]] },
  { file: "src/adapters/channels/lark/bot/notifications.ts", category: "recipient", reason: "选择私聊收件人、通知目标或草稿确认人", positions: [[35, 22], [48, 22]] },
  { file: "src/adapters/channels/lark/bot/lark-bot.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[726, 27]] },
  { file: "src/adapters/channels/lark/bot/lark-bot.ts", category: "owner-of", reason: "采集身份、自己的聊天或关注资源的归属", positions: [[389, 52], [419, 293], [462, 16], [467, 44], [476, 80], [662, 22]] },
  { file: "src/adapters/channels/lark/bot/lark-bot.ts", category: "recipient", reason: "选择私聊收件人、通知目标或草稿确认人", positions: [[527, 205]] },
  { file: "src/adapters/channels/lark/bot/lark-bots.ts", category: "other", reason: "展示称呼、审计标签或用户枚举", positions: [[50, 44]] },
  { file: "src/adapters/channels/lark/bot/lark-bots.ts", category: "owner-of", reason: "采集身份、自己的聊天或关注资源的归属", positions: [[151, 51]] },
  { file: "src/adapters/channels/lark/identity/lark-credential-confirm.ts", category: "recipient", reason: "选择私聊收件人、通知目标或草稿确认人", positions: [[37, 29], [39, 55]] },
  { file: "src/adapters/channels/lark/docs/lark-doc-filter.ts", category: "owner-of", reason: "采集身份、自己的聊天或关注资源的归属", positions: [[48, 28], [76, 83], [101, 44], [111, 212], [111, 317]] },
  { file: "src/adapters/channels/lark/docs/import.ts", category: "owner-of", reason: "采集身份、自己的聊天或关注资源的归属", positions: [[410, 53], [426, 18], [434, 21]] },
  { file: "src/adapters/channels/lark/docs/lark-docs.ts", category: "owner-of", reason: "采集身份、自己的聊天或关注资源的归属", positions: [[82, 34], [343, 22]] },
  { file: "src/adapters/channels/lark/identity/lark-invite.ts", category: "owner-of", reason: "采集身份、自己的聊天或关注资源的归属", positions: [[292, 190], [324, 34]] },
  { file: "src/adapters/channels/lark/identity/lark-invite.ts", category: "recipient", reason: "选择私聊收件人、通知目标或草稿确认人", positions: [[326, 52], [392, 26], [393, 33], [410, 35], [472, 132]] },
  { file: "src/adapters/channels/lark/bot/lark-message-action.ts", category: "literal", reason: "审计中直接记录本人的动作", positions: [[499, 78]] },
  { file: "src/adapters/channels/lark/bot/lark-message-action.ts", category: "owner-of", reason: "采集身份、自己的聊天或关注资源的归属", positions: [[205, 21], [248, 28], [288, 18], [313, 22], [477, 140], [494, 18]] },
  { file: "src/adapters/channels/lark/bot/lark-message-action.ts", category: "recipient", reason: "选择私聊收件人、通知目标或草稿确认人", positions: [[392, 34], [393, 67], [522, 134]] },
  { file: "src/adapters/channels/lark/messages/lark-watch.ts", category: "owner-of", reason: "采集身份、自己的聊天或关注资源的归属", positions: [[286, 26], [405, 200]] },
  { file: "src/loops/intake/listen-assist.ts", category: "recipient", reason: "选择私聊收件人、通知目标或草稿确认人", positions: [[97, 25], [163, 31]] },
  { file: "src/loops/intake/listen-http.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[163, 22], [171, 20]] },
  { file: "src/loops/intake/listen-http.ts", category: "owner-of", reason: "采集身份、自己的聊天或关注资源的归属", positions: [[118, 29], [177, 20], [208, 20], [216, 20], [261, 22], [293, 48], [300, 75], [309, 75], [347, 74], [347, 104]] },
  { file: "src/loops/intake/listen-member.ts", category: "owner-of", reason: "采集身份、自己的聊天或关注资源的归属", positions: [[116, 84], [142, 18], [167, 18], [192, 18]] },
  { file: "src/loops/intake/listen-triage.ts", category: "recipient", reason: "选择私聊收件人、通知目标或草稿确认人", positions: [[57, 51]] },
  { file: "src/loops/intake/listen.ts", category: "owner-of", reason: "采集身份、自己的聊天或关注资源的归属", positions: [[259, 106], [406, 142], [420, 84]] },
  { file: "src/loops/mentions/mention-reply.ts", category: "recipient", reason: "选择私聊收件人、通知目标或草稿确认人", positions: [[327, 31], [354, 31]] },
  { file: "src/kernel/asks/owner-notification-knowledge.ts", category: "recipient", reason: "选择私聊收件人、通知目标或草稿确认人", positions: [[94, 53]] },
  { file: "src/loops/intake/watch-trial.ts", category: "other", reason: "展示名字、来源标签或用户枚举", positions: [[104, 77]] },
  { file: "src/loops/intake/watch-trial.ts", category: "recipient", reason: "选择私聊收件人、通知目标或草稿确认人", positions: [[94, 18], [192, 32], [195, 98], [309, 48], [375, 26], [397, 20]] },
  { file: "src/kernel/peers/cli/peers.ts", category: "other", reason: "用户映射、导入绑定、展示称呼或枚举顺序", positions: [[261, 31]] },
  { file: "src/kernel/identity/capture-space.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[50, 50]] },
  { file: "src/kernel/identity/capture-space.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[58, 18], [83, 18]] },
  { file: "src/kernel/peers/federation.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[57, 18]] },
  { file: "src/kernel/identity/member-assist.ts", category: "other", reason: "用户映射、导入绑定、展示称呼或枚举顺序", positions: [[141, 55]] },
  { file: "src/kernel/identity/member-assist.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[121, 18]] },
  { file: "src/kernel/identity/member-assist.ts", category: "recipient", reason: "按受益人选择日常通知、提问或摘要", positions: [[56, 18], [64, 21], [68, 70]] },
  { file: "src/kernel/peers/mesh-write.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[90, 33]] },
  { file: "src/kernel/peers/mesh.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[38, 46]] },
  { file: "src/kernel/asks/notify.ts", category: "other", reason: "用户映射、导入绑定、展示称呼或枚举顺序", positions: [[336, 27]] },
  { file: "src/kernel/peers/peer-acp.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[106, 40]] },
  { file: "src/kernel/peers/peer-back.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[92, 74]] },
  { file: "src/kernel/peers/peers.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[125, 49]] },
  { file: "src/kernel/runs/run-trigger.ts", category: "other", reason: "用户映射、导入绑定、展示称呼或枚举顺序", positions: [[37, 44], [87, 32]] },
  { file: "src/core/users.ts", category: "other", reason: "用户映射、导入绑定、展示称呼或枚举顺序", positions: [[208, 49], [341, 71], [348, 29], [356, 28]] },
  { file: "src/context/metrics/http.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[186, 52]] },
  { file: "src/loops/improve/evals/live-command.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[53, 71], [62, 86]] },
  { file: "src/loops/flows/blocker-facts.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[105, 23]] },
  { file: "src/loops/flows/commits.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[42, 91]] },
  { file: "src/loops/flows/engine/actions.ts", category: "gate", gateKind: "decision", reason: "审批、流程决定、采纳或确认权限", positions: [[123, 44]] },
  { file: "src/loops/flows/engine/actions.ts", category: "other", reason: "用户映射、导入绑定、展示称呼或枚举顺序", positions: [[125, 63]] },
  { file: "src/loops/flows/follow/index.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[79, 33]] },
  { file: "src/loops/flows/follow/sources.ts", category: "other", reason: "用户映射、导入绑定、展示称呼或枚举顺序", positions: [[147, 94], [148, 64], [148, 93]] },
  { file: "src/loops/flows/people.ts", category: "other", reason: "用户映射、导入绑定、展示称呼或枚举顺序", positions: [[88, 17]] },
  { file: "src/loops/flows/review.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[271, 18]] },
  { file: "src/loops/flows/takeover.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[121, 49]] },
  { file: "src/loops/insights/insights.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[185, 20], [503, 20], [525, 146], [535, 96], [559, 20], [644, 213]] },
  { file: "src/loops/insights/insights.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[90, 20], [91, 20], [92, 20], [216, 28], [238, 27], [318, 34], [362, 130], [431, 129]] },
  { file: "src/context/items/access.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[14, 31]] },
  { file: "src/context/items/members/assigned-sweep.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[37, 65]] },
  { file: "src/context/items/members/assigned-sweep.ts", category: "owner-of", reason: "个人连接、探测缓存、演示或对话的归属", positions: [[93, 18]] },
  { file: "src/context/items/work/chain.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[196, 90]] },
  { file: "src/context/items/changes/deadline-check.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[45, 24], [46, 21], [86, 31]] },
  { file: "src/context/items/work/evidence.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[45, 65]] },
  { file: "src/context/items/changes/expiry.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[334, 44]] },
  { file: "src/context/items/changes/lifecycle.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[348, 62]] },
  { file: "src/context/items/work/lines.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[157, 27]] },
  { file: "src/context/items/work/lines.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[104, 26], [183, 47]] },
  { file: "src/context/items/work/materials.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[183, 66], [187, 34], [189, 22]] },
  { file: "src/context/items/members/member-progress.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[39, 23]] },
  { file: "src/context/items/members/member-progress.ts", category: "recipient", reason: "按受益人选择日常通知、提问或摘要", positions: [[98, 65]] },
  { file: "src/context/items/members/member-routine.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[81, 18], [112, 18], [121, 21], [126, 21], [155, 18]] },
  { file: "src/context/items/members/member-work.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[53, 21], [61, 27], [88, 18], [295, 51], [302, 78], [303, 109]] },
  { file: "src/context/items/pending.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[117, 31], [171, 18]] },
  { file: "src/context/items/members/people.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[95, 18], [149, 121]] },
  { file: "src/context/items/members/shared-lines.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[199, 36], [328, 18]] },
  { file: "src/context/items/today.ts", category: "recipient", reason: "按受益人选择日常通知、提问或摘要", positions: [[141, 74], [141, 99], [208, 18], [216, 18], [261, 28]] },
  { file: "src/context/items/work/work-http.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[299, 45], [305, 22], [409, 22]] },
  { file: "src/context/items/work/work-http.ts", category: "other", reason: "用户映射、导入绑定、展示称呼或枚举顺序", positions: [[340, 37]] },
  { file: "src/context/items/work/work-http.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[135, 18], [137, 22], [163, 29], [169, 73], [178, 75], [211, 58], [281, 56], [288, 25], [326, 61], [329, 22], [337, 22], [379, 20]] },
  { file: "src/context/items/work/work-http.ts", category: "payer", reason: "选 AI 后端、账号或读取额度状态", positions: [[439, 49]] },
  { file: "src/loops/mentions/reply-ladder.ts", category: "gate", gateKind: "decision", reason: "审批、流程决定、采纳或确认权限", positions: [[206, 51]] },
  { file: "src/loops/mocks/assist.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[94, 47]] },
  { file: "src/loops/mocks/sites.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[83, 22], [96, 35], [123, 22], [129, 22]] },
  { file: "src/kernel/modules/plugins/catalog/blocks.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[138, 36]] },
  { file: "src/kernel/modules/plugins/http.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[59, 22], [104, 22], [123, 22], [128, 22], [319, 50], [322, 42]] },
  { file: "src/kernel/modules/plugins/catalog/objects.ts", category: "other", reason: "用户映射、导入绑定、展示称呼或枚举顺序", positions: [[111, 13]] },
  { file: "src/kernel/modules/plugins/telemetry/telemetry-destinations.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[16, 18]] },
  { file: "src/kernel/modules/plugins/telemetry/telemetry.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[88, 28]] },
  { file: "src/kernel/modules/plugins/telemetry/telemetry.ts", category: "other", reason: "用户映射、导入绑定、展示称呼或枚举顺序", positions: [[116, 83]] },
  { file: "src/adapters/remote/browser/agent-browser.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[71, 51], [73, 25]] },
  { file: "src/adapters/remote/bridge/browser-bridge-http.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[20, 66]] },
  { file: "src/adapters/remote/browser/browser-skill-rules.ts", category: "gate", gateKind: "decision", reason: "审批、流程决定、采纳或确认权限", positions: [[75, 22], [87, 24]] },
  { file: "src/adapters/remote/browser/browser-tabs-plan.ts", category: "owner-of", reason: "个人连接、探测缓存、演示或对话的归属", positions: [[31, 18]] },
  { file: "src/adapters/remote/browser/browser-tabs-tools.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[17, 33], [17, 80]] },
  { file: "src/adapters/remote/demos.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[48, 18], [107, 18]] },
  { file: "src/adapters/remote/grants.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[98, 17], [115, 73]] },
  { file: "src/adapters/remote/http.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[31, 18], [104, 299]] },
  { file: "src/adapters/remote/lending.ts", category: "other", reason: "用户映射、导入绑定、展示称呼或枚举顺序", positions: [[350, 38]] },
  { file: "src/adapters/remote/lending.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[75, 49], [87, 18]] },
  { file: "src/adapters/remote/operation-rule.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[63, 52]] },
  { file: "src/adapters/remote/operation-rule.ts", category: "gate", gateKind: "decision", reason: "审批、流程决定、采纳或确认权限", positions: [[118, 22]] },
  { file: "src/adapters/remote/profiles.ts", category: "other", reason: "用户映射、导入绑定、展示称呼或枚举顺序", positions: [[300, 33]] },
  { file: "src/adapters/remote/profiles.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[26, 21], [292, 49]] },
  { file: "src/adapters/remote/proxy.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[81, 119], [82, 14], [85, 14]] },
  { file: "src/adapters/remote/sessions.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[82, 35], [83, 102], [90, 97], [99, 19], [108, 13], [283, 35]] },
  { file: "src/loops/rules/acting.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[14, 125]] },
  { file: "src/loops/rules/actions.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[293, 42], [406, 35]] },
  { file: "src/loops/rules/confirmation.ts", category: "gate", gateKind: "decision", reason: "审批、流程决定、采纳或确认权限", positions: [[48, 22]] },
  { file: "src/loops/rules/listen/first-look.ts", category: "recipient", reason: "按受益人选择日常通知、提问或摘要", positions: [[376, 98], [449, 38], [463, 38], [464, 33], [468, 26]] },
  { file: "src/loops/rules/probes/probes-http.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[34, 22]] },
  { file: "src/loops/rules/probes/probes.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[84, 17], [94, 17], [204, 60]] },
  { file: "src/loops/rules/run-as.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[29, 18], [194, 55], [239, 35]] },
  { file: "src/loops/rules/store.ts", category: "gate", gateKind: "admin", reason: "全局管理、运行授权或实例策略的特例", positions: [[187, 81], [190, 34], [207, 31]] },
  { file: "src/context/search/browser/browser-context.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[52, 18]] },
  { file: "src/context/search/providers.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[53, 18]] },
  { file: "src/kernel/http/artifact-http.ts", category: "owner-of", reason: "个人资料、事项、工作线、会话或资源可见范围", positions: [[27, 22]] },
  { file: "src/loops/designs/http.ts", category: "gate", gateKind: "decision", reason: "审批、流程决定、采纳或确认权限", positions: [[34, 18], [113, 117], [122, 105]] },
  { file: "src/adapters/channels/lark/http/capture.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[48, 18], [116, 33]] },
  { file: "src/app/http/agents.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[30, 50], [37, 25], [68, 25], [90, 22], [108, 22], [114, 25], [156, 22], [183, 20], [185, 20], [193, 62], [196, 20], [210, 32]] },
  { file: "src/app/http/asks.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[98, 38]] },
  { file: "src/app/http/chat.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[22, 35]] },
  { file: "src/app/http/chat.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[16, 31], [25, 51]] },
  { file: "src/app/http/home.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[42, 57], [50, 22], [55, 25]] },
  { file: "src/app/http/ide.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[19, 22]] },
  { file: "src/app/http/insights.ts", category: "gate", gateKind: "decision", reason: "连接主人试发、认定或启用提议的决定权", positions: [[30, 112]] },
  { file: "src/app/http/items.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[79, 22], [85, 22]] },
  { file: "src/app/http/lark.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[39, 22], [61, 59], [63, 22], [138, 35]] },
  { file: "src/app/http/lark.ts", category: "gate", gateKind: "decision", reason: "连接主人试发、认定或启用提议的决定权", positions: [[119, 22], [123, 22]] },
  { file: "src/app/http/lark.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[28, 18]] },
  { file: "src/app/http/rules.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[48, 34], [92, 50]] },
  { file: "src/app/http/runs.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[32, 88], [32, 151], [32, 239]] },
  { file: "src/app/http/runs.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[106, 131], [106, 169], [113, 22], [185, 37]] },
  { file: "src/app/http/server.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[161, 91]] },
  { file: "src/app/http/settings.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[172, 22], [197, 32]] },
  { file: "src/app/http/skills.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[30, 32], [49, 31]] },
  { file: "src/app/http/spaces.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[16, 95], [44, 47], [63, 22], [88, 22]] },
  { file: "src/app/http/tools.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[288, 55]] },
  { file: "src/context/search/http/providers.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[15, 22]] },
  { file: "src/context/sources/http/attention.ts", category: "other", reason: "展示名字、来源标签或用户枚举", positions: [[37, 82], [50, 101], [63, 95], [79, 83]] },
  { file: "src/context/sources/http/attention.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[18, 22]] },
  { file: "src/context/sources/http/read.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[55, 29], [94, 18]] },
  { file: "src/kernel/agent/http/load.ts", category: "payer", reason: "负载接口中的账号额度视图", positions: [[47, 22]] },
  { file: "src/kernel/agent/http/security.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[82, 22]] },
  { file: "src/kernel/http/events.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[20, 83], [21, 22], [49, 50]] },
  { file: "src/kernel/http/request.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[20, 29]] },
  { file: "src/kernel/http/system.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[20, 22], [28, 22], [41, 22], [44, 22]] },
  { file: "src/kernel/peers/http/routes.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[34, 22], [40, 22], [52, 22], [67, 22], [76, 22], [83, 22], [95, 22], [99, 22], [104, 22]] },
  { file: "src/loops/chat/http/conversations.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[18, 29], [35, 29]] },
  { file: "src/loops/coding/http/delegations.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[30, 57], [80, 22], [90, 22], [452, 22], [459, 22]] },
  { file: "src/loops/coding/http/delegations.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[36, 22], [37, 22], [74, 22], [108, 22], [378, 22]] },
  { file: "src/loops/improve/http/evaluations.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[14, 22]] },
  { file: "src/loops/learn/http/cards.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[52, 68]] },
  { file: "src/adapters/remote/ide/ide-web.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[341, 80], [343, 38]] },
  { file: "src/kernel/preview/preview-http.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[23, 22], [108, 74]] },
  { file: "src/kernel/preview/preview-http.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[67, 18], [68, 39], [70, 21]] },
  { file: "src/loops/situations/awareness.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[72, 42]] },
  { file: "src/loops/situations/chat.ts", category: "gate", gateKind: "decision", reason: "连接主人试发、认定或启用提议的决定权", positions: [[30, 30]] },
  { file: "src/loops/situations/chat.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[52, 28]] },
  { file: "src/loops/situations/http.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[13, 18]] },
  { file: "src/loops/situations/instances.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[40, 18], [53, 18], [60, 24], [66, 41], [158, 64]] },
  { file: "src/loops/situations/marks.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[22, 18]] },
  { file: "src/loops/situations/settings.ts", category: "gate", gateKind: "decision", reason: "连接主人试发、认定或启用提议的决定权", positions: [[163, 22]] },
  { file: "src/loops/situations/settings.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[42, 73], [47, 18]] },
  { file: "src/loops/situations/teaching.ts", category: "gate", gateKind: "decision", reason: "连接主人试发、认定或启用提议的决定权", positions: [[130, 14], [130, 38]] },
  { file: "src/loops/situations/teaching.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[20, 23], [51, 86], [80, 71]] },
  { file: "src/loops/situations/teaching.ts", category: "recipient", reason: "结果或待确认的方案发给受益人", positions: [[139, 18]] },
  { file: "src/loops/situations/tools.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[34, 133], [34, 168], [38, 52], [71, 86], [81, 40]] },
  { file: "src/context/sources/intake/chat-copies.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[69, 121], [70, 47], [193, 50], [194, 28], [194, 47]] },
  { file: "src/context/sources/intake/clips.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[138, 30]] },
  { file: "src/context/sources/code/code-index-http.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[28, 22], [70, 28]] },
  { file: "src/context/sources/intake/kb-home.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[74, 36]] },
  { file: "src/context/sources/run-context.ts", category: "other", reason: "展示名字、动作来源或主体标签", positions: [[111, 33], [112, 37]] },
  { file: "src/context/sources/run-context.ts", category: "recipient", reason: "结果或待确认的方案发给受益人", positions: [[155, 33]] },
  { file: "src/loops/studies/remote-host.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[104, 18], [132, 18]] },
  { file: "src/loops/studies/remote-host.ts", category: "other", reason: "展示名字、动作来源或主体标签", positions: [[91, 48]] },
  { file: "src/loops/studies/remote.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[57, 23]] },
  { file: "src/loops/improve/tools/proposals.ts", category: "gate", gateKind: "admin", reason: "实例设置、全库管理或管理权限的例外", positions: [[44, 37]] },
  { file: "src/loops/uidesign/briefs.ts", category: "recipient", reason: "结果或待确认的方案发给受益人", positions: [[145, 28], [273, 30], [294, 30]] },
  { file: "src/loops/uidesign/http/checks.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[87, 18]] },
  { file: "src/loops/uidesign/comments.ts", category: "other", reason: "展示名字、动作来源或主体标签", positions: [[245, 57]] },
  { file: "src/loops/uidesign/comments.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[90, 18]] },
  { file: "src/loops/uidesign/fix-runs.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[40, 18]] },
  { file: "src/loops/uidesign/fix.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[58, 21], [119, 20]] },
  { file: "src/loops/uidesign/fix.ts", category: "other", reason: "展示名字、动作来源或主体标签", positions: [[145, 133]] },
  { file: "src/loops/uidesign/probe/server.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[100, 28]] },
  { file: "src/loops/uidesign/protos/promote.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[211, 20]] },
  { file: "src/loops/uidesign/protos/promote.ts", category: "other", reason: "展示名字、动作来源或主体标签", positions: [[39, 67]] },
  { file: "src/loops/uidesign/protos/promote.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[55, 18]] },
  { file: "src/loops/uidesign/http/protos.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[36, 30]] },
  { file: "src/loops/uidesign/protos/index.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[77, 21], [103, 20], [251, 74]] },
  { file: "src/loops/uidesign/protos/index.ts", category: "other", reason: "展示名字、动作来源或主体标签", positions: [[272, 31], [524, 54], [605, 37]] },
  { file: "src/loops/uidesign/protos/index.ts", category: "owner-of", reason: "自己的运行、会话、资料或持续跟进资源的归属", positions: [[570, 18], [619, 46]] },
  { file: "src/loops/uidesign/tools/protos.ts", category: "owner-of", reason: "个人会话、空间、附件、工具身份或连接的归属和使用范围", positions: [[152, 18]] },
  { file: "src/adapters/web-search/research.ts", category: "gate", gateKind: "admin", reason: "整机管理、受限配置或全库操作授权", positions: [[38, 28], [51, 24]] },
];
export const OVERRIDES: readonly Override[] = REVIEWED.flatMap(({ positions, ...rule }) => positions.map(([line, column]) => ({ ...rule, line, column })));

const slash = (s: string) => s.replaceAll("\\", "/");
const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en")).flatMap(e =>
    e.isDirectory() ? sourceFiles(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []);
}
function ancestors(node: ts.Node): ts.Node[] {
  const result: ts.Node[] = [];
  for (let p = node.parent; p; p = p.parent) result.push(p);
  return result;
}
function unwrap(node: ts.Node): ts.Node {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}
function expressionOf(node: ts.Node): ts.Node {
  while (node.parent && (ts.isParenthesizedExpression(node.parent) || ts.isAsExpression(node.parent) || ts.isNonNullExpression(node.parent) || ts.isSatisfiesExpression(node.parent)) && node.parent.expression === node) node = node.parent;
  return node;
}
function functionName(node: ts.Node): string {
  for (const p of ancestors(node)) {
    if (!ts.isFunctionLike(p)) continue;
    if ("name" in p && p.name) {
      if (ts.isObjectLiteralExpression(p.parent)) {
        const name = p.parent.properties.find(n => ts.isPropertyAssignment(n) && n.name.getText() === "name");
        if (name && ts.isPropertyAssignment(name) && ts.isStringLiteral(name.initializer)) return `${name.initializer.text}.${p.name.getText()}`;
      }
      return p.name.getText();
    }
    if (ts.isVariableDeclaration(p.parent) || ts.isPropertyAssignment(p.parent)) {
      if (ts.isPropertyAssignment(p.parent) && ts.isObjectLiteralExpression(p.parent.parent)) {
        const name = p.parent.parent.properties.find(n => ts.isPropertyAssignment(n) && n.name.getText() === "name");
        if (name && ts.isPropertyAssignment(name) && ts.isStringLiteral(name.initializer)) return `${name.initializer.text}.${p.parent.name.getText()}`;
      }
      return p.parent.name.getText();
    }
    // Tool objects and registered HTTP callbacks have useful names even when their arrows do not.
    if (ts.isCallExpression(p.parent) && p.parent.arguments[0] && ts.isStringLiteral(p.parent.arguments[0])) return p.parent.expression.getText() + `(${p.parent.arguments[0].text})`;
  }
  return "<module>";
}
const recipient = /(?:notify|notification|askUser|createAsk|send.*(?:Card|Private|Direct)|private.*send|deliver.*(?:User|Owner)|outlet|recipient)/i;
const payer = /(?:payer|quota|account|backendFor|selectBackend|chooseBackend|budget)/i;
const resource = /(?:personalSpace|owner_id|ownerId|profile\.user|connection|credential|browserProfile|token\.user|identity|ownTokens)/i;
const decision = /(?:approv|confirm|accept|adopt|settle|answer|proposal|nomination|decision|dismiss)/i;
const admin = /(?:settings|config|manage|member|install|upgrade|updateUser|setUserRole|plugin.*trust|security|permission|isOwner)/i;

export function classifySource(code: string, file = "src/example.ts", overrides: readonly Override[] = OVERRIDES): Entry[] {
  file = slash(file);
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const entries: Entry[] = [];
  function visit(node: ts.Node) {
    if (ts.isIdentifier(node) && node.text === "OWNER") {
      const parents = ancestors(node), value = expressionOf(node), p = value.parent;
      const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      const background = file.includes("/jobs/") || /(?:^|\/)(?:jobs|scheduler|schedules|cron|[^/]+-jobs?|[^/]+-schedule)\.ts$/.test(file);
      const entry: Entry = { file, line: pos.line + 1, column: pos.character + 1, function: functionName(node), category: "pending", reason: "语法线索不足，待读上下文", syntax: node.parent.getText(sf).replace(/\s+/g, " "), background };
      const set = (category: Category, reason: string, gateKind?: GateKind) => Object.assign(entry, { category, reason, ...(gateKind ? { gateKind } : {}) });
      if (parents.some(n => ts.isImportDeclaration(n) || ts.isExportDeclaration(n))) set("other", "导入或导出符号");
      else if (parents.some(n => ts.isTypeNode(n))) set("other", "类型中的符号");
      else if ((ts.isVariableDeclaration(node.parent) && node.parent.name === node) || (ts.isBindingElement(node.parent) && (node.parent.name === node || node.parent.propertyName === node)) || (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) || (ts.isPropertyAssignment(node.parent) && node.parent.name === node)) set("other", "声明或属性名字");
      else if (ts.isParameter(p) && p.initializer === value) {
        set("default", "形参缺省值");
        entry.parameter = { name: p.name.getText(sf), index: (p.parent as ts.SignatureDeclaration).parameters.indexOf(p), omittedCalls: null, explicitUndefinedCalls: null };
      } else if (ts.isBindingElement(p) && p.initializer === value) set("default", "解构缺省值");
      else if (ts.isBinaryExpression(p) && p.right === value && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(p.operatorToken.kind)) set("default", "空值或假值回退");
      else if (parents.some(n => ts.isParameter(n) && n.initializer && ts.isArrowFunction(n.initializer) && unwrap(n.initializer.body) === node)) set("default", "形参缺省的身份解析函数");
      else {
        const call = parents.find(ts.isCallExpression);
        const callName = call?.expression.getText(sf) ?? "";
        const context = `${entry.function} ${callName} ${p.getText(sf).slice(0, 350)}`;
        const comparison = ts.isBinaryExpression(p) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(p.operatorToken.kind);
        if (/userName|nameForOthers|wordingForOthers/.test(callName)) set("other", "展示名字");
        else if (recipient.test(callName) || (ts.isPropertyAssignment(p) && /^(?:recipient|toUser|notifyUser)$/.test(p.name.getText(sf)))) set("recipient", "通知、提问或收件参数");
        else if (payer.test(callName) || (comparison && payer.test(context))) set("payer", "账号选择或额度上下文");
        else if (comparison && resource.test(context)) set("owner-of", "资源归属比较");
        else if (comparison && decision.test(context)) set("gate", "审批、确认或采纳上下文", "decision");
        else if (comparison && admin.test(context)) set("gate", "设置、成员或实例权限上下文", "admin");
        else if (comparison) {
          const branch = parents.find(ts.isIfStatement);
          const branchText = branch && branch.expression.pos <= node.pos && node.end <= branch.expression.end ? branch.thenStatement.getText(sf) : "";
          if (/\b(?:throw|return)\b/.test(branchText)) set("gate", "比较后退出或拒绝；子类待看");
        } else if (ts.isCallExpression(p) && p.arguments.includes(value as ts.Expression)) set("literal", "直接实参");
        else if (ts.isPropertyAssignment(p) && /^(?:userId|user|user_id)$/.test(p.name.getText(sf))) set("literal", "对象里直接指定用户");
      }
      const override = !["default", "other"].includes(entry.category) && overrides.find(o => o.file === file && (o.from === undefined || o.from === entry.category) && (o.line === undefined || o.line === entry.line) && (o.column === undefined || o.column === entry.column) && (o.function === undefined || o.function === entry.function));
      if (override) { delete entry.gateKind; set(override.category, `人工复核：${override.reason}`, override.gateKind); }
      entries.push(entry);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return entries;
}

export function summarize(entries: Entry[], filesScanned: number): Inventory {
  const counts = Object.fromEntries(CATEGORIES.map(c => [c, { references: entries.filter(e => e.category === c).length, files: new Set(entries.filter(e => e.category === c).map(e => e.file)).size }])) as Inventory["counts"];
  const directories: Inventory["directories"] = {};
  const gates = { admin: 0, decision: 0, pending: 0 };
  for (const e of entries) {
    const dir = e.file.slice(4).includes("/") ? e.file.split("/")[1] : "(根文件)";
    directories[dir] ??= Object.fromEntries(CATEGORIES.map(c => [c, 0])) as Record<Category, number>;
    directories[dir][e.category]++;
    if (e.category === "gate") gates[e.gateKind ?? "pending"]++;
  }
  return { filesScanned, entries, counts, directories, gates };
}

/** Name-based, static call estimate; aliases, dynamic calls and calls outside src are excluded. */
export function estimateDefaultCalls(entries: Entry[], sources: readonly { file: string; code: string }[]) {
  const calls = new Map<string, ts.CallExpression[]>();
  const definitions = new Map<string, number>();
  for (const { file, code } of sources) {
    const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
    const visit = (n: ts.Node) => {
      if (ts.isFunctionDeclaration(n) && n.name || ts.isVariableDeclaration(n) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) {
        const name = (n as ts.FunctionDeclaration | ts.VariableDeclaration).name!.getText(sf);
        definitions.set(name, (definitions.get(name) ?? 0) + 1);
      }
      if (ts.isCallExpression(n)) {
        const expr = unwrap(n.expression);
        const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : null;
        if (name) { const list = calls.get(name) ?? []; list.push(n); calls.set(name, list); }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  for (const e of entries) {
    if (!e.parameter || e.function === "<module>" || /[.(]/.test(e.function)) continue;
    if (definitions.get(e.function) !== 1) continue;
    const matches = calls.get(e.function) ?? [];
    // A spread may supply any number of arguments; an exact count would mislead.
    if (matches.some(c => c.arguments.some(ts.isSpreadElement))) continue;
    e.parameter.omittedCalls = matches.filter(c => c.arguments.length <= e.parameter!.index).length;
    e.parameter.explicitUndefinedCalls = matches.filter(c => {
      const arg = c.arguments[e.parameter!.index];
      return arg && (ts.isIdentifier(arg) && arg.text === "undefined" || ts.isVoidExpression(arg));
    }).length;
  }
}

export function collectInventory(root = rootDir, overrides: readonly Override[] = OVERRIDES): Inventory {
  const sources = sourceFiles(join(root, "src")).map(file => ({ file: slash(relative(root, file)), code: readFileSync(file, "utf8") }));
  const entries = sources.flatMap(s => classifySource(s.code, s.file, overrides));
  estimateDefaultCalls(entries, sources);
  return summarize(entries, sources.length);
}
export function renderMarkdown(inventory: Inventory): string {
  const { entries, counts, directories, gates } = inventory;
  return ["# OWNER 盘点", "", `扫描 src/**/*.ts 共 ${inventory.filesScanned} 个文件；${entries.length} 处标识符，涉及 ${new Set(entries.map(e => e.file)).size} 个文件。排除注释和字符串；包含 import、类型和常量声明。`, "", "| 类别 | 处 | 文件 |", "| --- | ---: | ---: |", ...CATEGORIES.map(c => `| ${c} | ${counts[c].references} | ${counts[c].files} |`), "", `gate：实例管理 ${gates.admin}；决定权 ${gates.decision}；子类待看 ${gates.pending}。`, "", `| 目录 | ${CATEGORIES.join(" | ")} |`, `| --- | ${CATEGORIES.map(() => "---:").join(" | ")} |`, ...Object.entries(directories).sort(([a], [b]) => a.localeCompare(b, "en")).map(([d, cs]) => `| ${d} | ${CATEGORIES.map(c => cs[c]).join(" | ")} |`), "", "待看位置：", "", ...entries.filter(e => e.category === "pending" || e.category === "gate" && !e.gateKind).map(e => `- ${e.file}:${e.line}:${e.column} · ${e.function} · ${e.syntax.replaceAll("|", "\\|")}`), ""].join("\n");
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const inventory = collectInventory();
  process.stdout.write(process.argv.includes("--json") ? JSON.stringify(inventory, null, 2) + "\n" : renderMarkdown(inventory));
}
