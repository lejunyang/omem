import "./module-code.ts";
import "../kernel/proposals/tools.ts";
import { registerProfileChangeTools } from "../loops/improve/tools/proposals.ts";
import { registerSuperviseReportTool, registerLongTaskTools } from "../loops/supervise/tools/long-tasks.ts";
import { registerRepositoryTools } from "../loops/coding/tools/spaces.ts";
import { registerAccessTools } from "../kernel/tools/access.ts";
import { registerSourceSearchTools, registerSourceScanTools } from "./tools/search.ts";
import { registerSearchPlanTools } from "../context/search/tools/plan.ts";
import { registerPeerTools } from "../kernel/tools/peers.ts";
import { registerFindToDeleteTool } from "../context/erasure/tools/find.ts";
import { registerSourceOutlineTool, registerAttentionTools } from "../context/sources/tools/catalog.ts";
import { registerFindSymbolTool } from "../loops/coding/tools/search.ts";
import { registerConversationTools } from "../context/items/tools/conversations.ts";
import { registerAgentProfileTools } from "../loops/improve/tools/profiles.ts";
import { registerAiPolicyTools } from "./tools/ai-policy.ts";
import { registerDelegationTools } from "./tools/delegation.ts";
import { registerBrowserTools } from "../adapters/remote/tools/browser.ts";
import { registerAddAsksTool } from "../context/wiki/tools/pages.ts";
import { registerLevelCheckTool } from "../context/wiki/tools/plan.ts";
import { registerListItemsTool } from "../context/items/tools/list.ts";
import { registerRunHistoryTools } from "./tools/runs.ts";
import { registerChatTurnTools, registerTakeOverRunTool, registerSayTool } from "../loops/chat/tools/turn.ts";
import { registerEvidenceTools } from "../loops/improve/tools/eval-evidence.ts";
import { registerReviewReplyOutcomesTool } from "../loops/improve/tools/outcomes.ts";
import { registerCollectEvalCaseTool } from "./tools/evaluation.ts";
import { registerNoteReviewTool } from "../context/memory/tools/notes.ts";
import {
  registerAttachObjectTool, registerFlowTools, registerSubmitItemStepTool, registerFlowStartTool,
  registerChangeFlowStepTool, registerReadFlowObjectTool, registerReadFlowReviewsTool, registerAskMemberProgressTool,
} from "../loops/flows/tools/objects.ts";
import { registerProposeRequestTool } from "../loops/flows/tools/requests.ts";
import { registerNoteItemChangeTool, registerFlowStageTools, registerSubmitFlowReconcileTool } from "./tools/flows.ts";
import { registerMeetingOutcomesTool } from "../loops/improve/tools/meetings.ts";
import { registerItemUpdateTool, registerReadItemTool } from "./tools/items.ts";
import { registerFindingTools } from "../loops/flows/tools/findings.ts";
import { registerImageTools } from "../kernel/tools/images.ts";
import { registerChartTools } from "../kernel/tools/charts.ts";
import { registerMentionTools } from "../loops/mentions/tools/replies.ts";
import { registerMeetingSuggestTool } from "../loops/intake/tools/meetings.ts";
import { registerSubmitPlaybookTool } from "./tools/playbook.ts";
import { registerArchiveTools } from "../context/sources/tools/archive.ts";
import {
  registerListRulesTool, registerIgnoreNotificationRuleTool, registerProposeProbeTool,
  registerRuleExecutionTools,
} from "../loops/rules/tools/manage.ts";
import { registerSituationTools } from "../loops/situations/tools/manage.ts";
import { registerSaveRuleTool } from "./tools/rules.ts";
import { registerDecisionPlanTools } from "../kernel/asks/tools/decision-plan.ts";
import { registerAskUserTool } from "../loops/supervise/tools/asks.ts";
import { registerAskControlTools } from "../loops/coding/tools/asks.ts";
import { registerDisplayTools } from "../kernel/tools/display.ts";
import { registerStayQuietTool, registerIntakeTools } from "./tools/intake.ts";
import { registerWakeTools } from "./tools/reminders.ts";
import { registerNotifyTool } from "./tools/notify.ts";
import { registerSourceNoteTools, registerSourceImportTools } from "../context/sources/tools/files.ts";
import { registerWriteFileTool } from "../loops/rules/tools/files.ts";
import { registerSyncBranchTool, registerShareReviewTool, registerBranchHistoryTools } from "../loops/coding/tools/reviews.ts";
import { registerDelegateCodeTool, registerReviewBranchTool } from "./tools/coding/delegation.ts";
import { registerWebSearchTools } from "../adapters/web-search/tools/search.ts";
import { registerImprovementTools } from "../loops/improve/tools/rounds.ts";
import { registerCodeSteeringTools } from "./tools/coding/steering.ts";
import { registerSwitchRunAiTool } from "../kernel/tools/models.ts";
import { registerEnvironmentTools } from "../loops/coding/tools/environment.ts";
import { registerTourTool } from "../loops/coding/tools/tour.ts";
import { registerCodeWorkspaceTools, registerCodeReviewTaskTools } from "../loops/coding/tools/workspace.ts";
import { registerRequirementReadTools, registerSaveRequirementsTool } from "../context/items/tools/requirements.ts";
import { registerSplitRequirementsTool } from "../loops/coding/tools/requirements.ts";
import { registerCodeReviewTools } from "./tools/coding/review.ts";
import { registerTaskPlanTools, registerReportTestsTool, registerTaskReportTools, registerRuleDisputeTool } from "./tools/coding/tasks.ts";
import { registerAttachArtifactTool, registerSubmitBriefTool, registerTaskDispatchTools, registerReviewPlanTools } from "../loops/coding/tools/tasks.ts";
import { registerPluginTools } from "../kernel/tools/plugins.ts";

/** 工具按原顺序交给 Agent。可关闭的模块由 module-code.ts 加载。 */
function registerBuiltInTools() {
  // 长任务、空间与材料
  registerSuperviseReportTool();
  registerRepositoryTools();
  registerAccessTools();
  registerSourceSearchTools();
  registerSearchPlanTools();
  registerPeerTools();
  registerSourceOutlineTool();
  registerSourceScanTools();
  registerAttentionTools();
  registerFindToDeleteTool();
  registerLevelCheckTool();
  registerFindSymbolTool();

  // 会话、档案、交办与技能
  registerConversationTools();
  registerAgentProfileTools();
  registerAiPolicyTools();
  registerDelegationTools();
  registerBrowserTools();
  registerProfileChangeTools();

  // 知识、运行记录与对话
  registerListItemsTool();
  registerRunHistoryTools();
  registerChatTurnTools();
  registerReviewReplyOutcomesTool();
  registerCollectEvalCaseTool();
  registerEvidenceTools();
  registerTakeOverRunTool();
  // 问法属于检索（记忆和 asks-backfill 也用），留在核心；Wiki 的工具由 wiki 模块登记（src/app/module-code.ts）。
  registerAddAsksTool();
  registerNoteReviewTool();

  // 流程、研究与事项
  registerAttachObjectTool();
  registerFlowTools();
  registerNoteItemChangeTool();
  registerSubmitItemStepTool();
  registerMeetingOutcomesTool();
  // 线的三个工具由工作线模块登记（src/app/module-code.ts）。
  registerFlowStartTool();
  registerProposeRequestTool();
  registerFlowStageTools();
  registerChangeFlowStepTool();
  registerReadFlowObjectTool();
  registerSubmitFlowReconcileTool();
  registerReadFlowReviewsTool();
  // 共用的事项读写留在核心；收尾、指派同步、跨空间进展和关联修复由事项模块登记（src/app/module-code.ts）。
  registerItemUpdateTool();
  registerReadItemTool();
  registerFindingTools();

  // 学习、消息与指标
  registerImageTools();
  registerChartTools();
  registerMentionTools();
  registerMeetingSuggestTool();
  registerSubmitPlaybookTool();
  registerAskMemberProgressTool();

  // 归档、规则与提醒
  registerArchiveTools();
  registerListRulesTool();
  registerSituationTools();
  registerSaveRuleTool();
  registerDecisionPlanTools();
  registerIgnoreNotificationRuleTool();
  registerAskUserTool();
  registerAskControlTools();
  registerSayTool();
  registerDisplayTools();
  registerStayQuietTool();
  registerProposeProbeTool();
  registerIntakeTools();
  registerWakeTools();
  registerNotifyTool();

  // 材料写入与飞书文档
  registerSourceNoteTools();
  registerWriteFileTool();
  registerSourceImportTools();
  registerRuleExecutionTools();

  // 代码交办、外部检索与跟进
  registerSyncBranchTool();
  registerDelegateCodeTool();
  registerShareReviewTool();
  registerReviewBranchTool();
  registerBranchHistoryTools();
  registerWebSearchTools();
  registerLongTaskTools();
  registerImprovementTools();
  registerCodeSteeringTools();

  // 仓库操作与任务评审
  registerSwitchRunAiTool();
  registerCodeWorkspaceTools();
  registerEnvironmentTools();
  registerTourTool();
  registerRequirementReadTools();
  registerSplitRequirementsTool();
  registerSaveRequirementsTool();
  registerCodeReviewTaskTools();
  registerCodeReviewTools();
  registerTaskPlanTools();
  registerAttachArtifactTool();
  registerReportTestsTool();
  registerSubmitBriefTool();
  registerTaskReportTools();
  registerTaskDispatchTools();
  registerRuleDisputeTool();
  registerReviewPlanTools();
  registerPluginTools();
}

// 等所有工具的参数定义初始化完再登记。导入流程或编码模块也可能先回到工具入口。
registerBuiltInTools();
