import "./module-code.ts";
import { registerProfileChangeTools } from "../loops/improve/tools/proposals.ts";
import { registerLearningTools, registerLearningProgress } from "../loops/learn/tools/index.ts";
import { registerSuperviseReportTool, registerLongTaskTools } from "../loops/supervise/tools/long-tasks.ts";
import { registerRepositoryTools } from "../loops/coding/tools/spaces.ts";
import { registerAccessTools } from "../kernel/tools/access.ts";
import { registerSourceSearchTools, registerSourceScanTools, registerRecallTool } from "./tools/search.ts";
import { registerPeerTools } from "../kernel/tools/peers.ts";
import { registerSourceOutlineTool, registerAttentionTools } from "../context/sources/tools/catalog.ts";
import { registerFindSymbolTool } from "../loops/coding/tools/search.ts";
import { registerConversationTools } from "../context/items/tools/conversations.ts";
import { registerAgentProfileTools } from "../loops/improve/tools/profiles.ts";
import { registerAiPolicyTools } from "./tools/ai-policy.ts";
import { registerDelegationTools } from "./tools/delegation.ts";
import { registerSkillReadTools, registerShareSkillTool } from "../context/skills/tools/library.ts";
import { registerOrganizeSkillsTool, registerSaveSkillTool } from "./tools/skills.ts";
import { registerBrowserTools } from "../adapters/remote/tools/browser.ts";
import { registerPageReadTools, registerWikiLeadTools, registerPageWriteTools, registerGenerateWikiTool } from "../context/wiki/tools/pages.ts";
import { registerListItemsTool } from "../context/items/tools/list.ts";
import { registerRunHistoryTools } from "./tools/runs.ts";
import { registerChatTurnTools, registerTakeOverRunTool, registerSayTool } from "../loops/chat/tools/turn.ts";
import { registerReviewReplyOutcomesTool } from "../loops/improve/tools/outcomes.ts";
import { registerCollectEvalCaseTool } from "./tools/evaluation.ts";
import { registerNominateDistillTool } from "../loops/rules/tools/wiki.ts";
import { registerMemoryTools } from "../context/memory/tools/notes.ts";
import {
  registerAttachObjectTool, registerFlowTools, registerSubmitItemStepTool, registerFlowStartTool,
  registerReadFlowObjectTool, registerReadFlowReviewsTool, registerAskMemberProgressTool,
} from "../loops/flows/tools/objects.ts";
import { registerStudyTools } from "./tools/studies.ts";
import { registerNoteItemChangeTool, registerFlowStageTools, registerSubmitFlowReconcileTool } from "./tools/flows.ts";
import { registerMeetingOutcomesTool } from "../loops/improve/tools/meetings.ts";
import { registerWorkLineTools } from "../context/items/tools/lines.ts";
import { registerItemSyncTool, registerSettleItemsTool, registerItemRepairTools } from "../context/items/tools/manage.ts";
import { registerItemUpdateTool, registerReadItemTool } from "./tools/items.ts";
import {
  registerRefreshItemNotificationTool, registerLarkSendTool, registerLarkReactTool, registerLarkCardTool,
  registerRequestCommandApprovalTool, registerLarkFileAndWatchTools, registerLarkInviteTool,
  registerLarkChatCreateTool, registerLarkKnowledgeTools, registerLarkDocumentTools, registerLarkChatHistoryTool,
  registerLarkCommandTools, registerRetryCodeProgressTool, registerLarkAdministrationTools,
} from "../adapters/channels/lark/tools/index.ts";
import { registerProposeItemUpdateTool, registerItemProposalTools } from "../context/items/tools/proposals.ts";
import { registerFindingTools } from "../loops/flows/tools/findings.ts";
import { registerImageTools } from "../kernel/tools/images.ts";
import { registerMentionTools } from "../loops/mentions/tools/replies.ts";
import { registerMeetingSuggestTool } from "../loops/intake/tools/meetings.ts";
import { registerMetricTools } from "../loops/intake/tools/metrics.ts";
import { registerSubmitPlaybookTool } from "./tools/playbook.ts";
import { registerArchiveTools } from "../context/sources/tools/archive.ts";
import {
  registerListRulesTool, registerIgnoreNotificationRuleTool, registerProposeProbeTool,
  registerRuleExecutionTools,
} from "../loops/rules/tools/manage.ts";
import { registerSituationTools } from "../loops/situations/tools/manage.ts";
import { registerSaveRuleTool } from "./tools/rules.ts";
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
import { registerWikiPlanTools } from "../context/wiki/tools/plan.ts";
import { registerCodeWorkspaceTools, registerCodeReviewTaskTools } from "../loops/coding/tools/workspace.ts";
import { registerRequirementReadTools, registerSaveRequirementsTool } from "../context/items/tools/requirements.ts";
import { registerSplitRequirementsTool } from "../loops/coding/tools/requirements.ts";
import { registerCodeReviewTools } from "./tools/coding/review.ts";
import { registerTaskPlanTools, registerReportTestsTool, registerTaskReportTools, registerRuleDisputeTool } from "./tools/coding/tasks.ts";
import { registerAttachArtifactTool, registerSubmitBriefTool, registerTaskDispatchTools, registerReviewPlanTools } from "../loops/coding/tools/tasks.ts";
import { registerDesignDraftTools } from "./tools/coding/design.ts";
import { registerDesignReviewTools } from "../loops/designs/tools/read.ts";
import { registerPluginTools } from "../kernel/tools/plugins.ts";

export { toolRuleApprover, larkToolIdentity, ruleLarkMember, runWithLarkIdentity, LARK_TOOL_IDENTITIES } from "../adapters/channels/lark/tools/index.ts";

/** 工具按原顺序交给 Agent。可关闭的模块由 module-code.ts 加载。 */
function registerBuiltInTools() {
  // 长任务、空间与材料
  registerSuperviseReportTool();
  registerRepositoryTools();
  registerAccessTools();
  registerSourceSearchTools();
  registerPeerTools();
  registerSourceOutlineTool();
  registerSourceScanTools();
  registerAttentionTools();
  registerFindSymbolTool();

  // 会话、档案、交办与技能
  registerConversationTools();
  registerAgentProfileTools();
  registerAiPolicyTools();
  registerDelegationTools();
  registerSkillReadTools();
  registerOrganizeSkillsTool();
  registerBrowserTools();
  registerProfileChangeTools();
  registerSaveSkillTool();
  registerShareSkillTool();

  // 知识、运行记录与对话
  registerPageReadTools();
  registerRecallTool();
  registerListItemsTool();
  registerRunHistoryTools();
  registerChatTurnTools();
  registerReviewReplyOutcomesTool();
  registerCollectEvalCaseTool();
  registerNominateDistillTool();
  registerWikiLeadTools();
  registerTakeOverRunTool();
  registerPageWriteTools();
  registerMemoryTools();

  // 流程、研究与事项
  registerAttachObjectTool();
  registerStudyTools();
  registerFlowTools();
  registerNoteItemChangeTool();
  registerSubmitItemStepTool();
  registerMeetingOutcomesTool();
  registerWorkLineTools();
  registerFlowStartTool();
  registerFlowStageTools();
  registerReadFlowObjectTool();
  registerSubmitFlowReconcileTool();
  registerReadFlowReviewsTool();
  registerItemSyncTool();
  registerItemUpdateTool();
  registerSettleItemsTool();
  registerReadItemTool();
  registerItemRepairTools();
  registerRefreshItemNotificationTool();
  registerProposeItemUpdateTool();
  registerFindingTools();
  registerItemProposalTools();

  // 学习、消息与指标
  registerLearningTools();
  registerImageTools();
  registerLearningProgress();
  registerLarkSendTool();
  registerMentionTools();
  registerLarkReactTool();
  registerMeetingSuggestTool();
  registerLarkCardTool();
  registerRequestCommandApprovalTool();
  registerLarkFileAndWatchTools();
  registerMetricTools();
  registerSubmitPlaybookTool();
  registerLarkInviteTool();
  registerLarkChatCreateTool();
  registerAskMemberProgressTool();

  // 归档、规则与提醒
  registerArchiveTools();
  registerListRulesTool();
  registerSituationTools();
  registerSaveRuleTool();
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
  registerLarkKnowledgeTools();
  registerRuleExecutionTools();
  registerLarkDocumentTools();
  registerLarkChatHistoryTool();
  registerLarkCommandTools();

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
  registerRetryCodeProgressTool();
  registerLarkAdministrationTools();

  // Wiki 规划、仓库操作与任务评审
  registerGenerateWikiTool();
  registerSwitchRunAiTool();
  registerWikiPlanTools();
  registerCodeWorkspaceTools();
  registerRequirementReadTools();
  registerSplitRequirementsTool();
  registerSaveRequirementsTool();
  registerCodeReviewTaskTools();
  registerCodeReviewTools();
  registerTaskPlanTools();
  registerAttachArtifactTool();
  registerReportTestsTool();
  registerSubmitBriefTool();
  registerDesignDraftTools();
  registerDesignReviewTools();
  registerTaskReportTools();
  registerTaskDispatchTools();
  registerRuleDisputeTool();
  registerReviewPlanTools();
  registerPluginTools();
}

// 等所有工具的参数定义初始化完再登记。导入流程或编码模块也可能先回到工具入口。
registerBuiltInTools();
