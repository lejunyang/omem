// The code of the built-in modules that registers itself when loaded: their tools, and the
// implementations behind what their manifests are asked synchronously (a module's tools/index.ts).
// Loaded wherever a data directory is opened (core/app.ts) and wherever the tools are (agents/tools.ts),
// so the manifests themselves can stay thin (src/app/module-list.ts).
import { dbAfter } from "../core/db.ts";
import { bringIn, bringInNow, bringLine, dropFile, keptMarks } from "../context/sources/filter/intake.ts";
import { sayApplies } from "../context/sources/filter/judged.ts";
import { fileSource } from "../context/sources/filter/share.ts";
import { recordDirectLines } from "../context/sources/intake/direct-lines.ts";
import "./context-code.ts";
import "./first-look.ts";
import "./wake-scripts.ts";
import { extend } from "../kernel/modules/extension-points.ts";
import { contextActive } from "../kernel/modules/context-state.ts";
import { findDocumentCopy } from "../context/sources/store.ts";
import { chooseScope, keepPrivate } from "../context/sources/intake/capture-scope.ts";
import { restoreReading } from "../context/sources/jobs/ingest.ts";
import { ingestKindPlan, ingestPlan, ingestChatIds, resolvePlanChat } from "../context/sources/ingest-plan.ts";
import { docHomingPlanSource } from "../context/sources/intake/doc-homing.ts";
import { heartbeatPlan } from "../loops/supervise/heartbeat-plan.ts";
import { notifyKnownPlan } from "../kernel/asks/owner-notification-knowledge.ts";
import { mentionScenesFor, triagePlan } from "../loops/mentions/triage.ts";
import { itemPlan } from "../context/items/work/auto.ts";
import { followPlan, followScenesFor, stepAskPlan } from "../loops/flows/follow/plans.ts";
import { meetingPlan } from "../loops/improve/meeting-outcomes.ts";
import { ruleNoticeStop } from "../loops/improve/behavior-changes.ts";
import { groupUserCount } from "../context/sources/intake/chat-copies.ts";
import { chatPeople } from "../context/sources/run-context.ts";
import "../loops/flows/ports/item-heartbeat.ts";
import "../loops/flows/ports/imported-objects.ts";
import "../loops/flows/requests/asks.ts";
import { flowExistsFor } from "../loops/flows/definitions.ts";
import { flowsUsed } from "../loops/flows/team/habits.ts";
import { flowReviewProposalKind, flowTemplateProposalKind } from "../loops/flows/team/template-proposal.ts";
import { watchStandardProposalKind } from "../loops/intake/watch-standard.ts";
import { itemsFollowing } from "../loops/flows/follow/sources.ts";
import { watchContext } from "../loops/chat/owner-now.ts";
import { listenReason } from "../loops/intake/listen.ts";
import { rulesNaming } from "../loops/rules/store.ts";
import { situationReason } from "../loops/situations/instances.ts";
import "../loops/situations/guest/stage.ts";
import "../loops/situations/guest/steps.ts";
import "../loops/supervise/bind.ts";
import "./proposal-code.ts";
import "../loops/intake/tools/metrics.ts";
import "../loops/insights/tools/usage.ts";
import "../loops/intake/watch-contexts.ts";
import "../loops/learn/tools/index.ts";
import "../loops/mocks/tools/index.ts";
import "../loops/uidesign/tools/index.ts";
import "../loops/rules/channel-events.ts";
import "../loops/designs/hooks/flows.ts";
import "../loops/studies/hooks/flows.ts";
import "./tools/studies.ts";
import "../context/profiles/proposals/apply.ts";
import "../context/erasure/devices.ts";
import "../adapters/channels/lark/tools/index.ts";
import "../adapters/remote/emulator/tools/index.ts";
import "../adapters/remote/queries/tools/index.ts";
import "../adapters/channels/lark/hooks/index.ts";
import "../loops/designs/hooks/coding.ts";
import "../loops/coding/environment/approvals.ts";
import "../loops/designs/tools/read.ts";
import "./tools/coding/design.ts";
import "../context/memory/tools/notes.ts";
import "./tools/search.ts";
import "../context/memory/proposals/provider.ts";
import "../context/memory/module/bind.ts";
import "../context/work/module/bind.ts";
import "../context/skills/tools/library.ts";
import "./tools/skills.ts";
import "./http/skills.ts";
import "../context/wiki/module/bind.ts";
// The items module (src/context/items/module.ts): its tools register themselves, the item page's routes bind.
import "../context/items/tools/manage.ts";
import "../context/items/tools/proposals.ts";
import "./http/items.ts";
// 团队跟踪（src/context/items/tracking/module.ts）：进群要问人的几张卡，重启以后还能接着答。
import "../context/items/tracking/groups/asks.ts";
import "../context/items/notice-send/execute.ts";
import "./notice-send.ts";
import "./card-actions.ts";
// 要发到群里的卡、新出现的提醒、群里的回应和负面表情（push/）。
import "../context/items/tracking/push/round.ts";
import "../context/items/tracking/push/outcome.ts";
// 上游做完时在下游记一条（plan/links.ts），拆完以后的“这几件分给你”（breakdown/assign.ts）。
import "../context/items/tracking/plan/links.ts";
import "../context/items/tracking/breakdown/assign.ts";
// The lines module (src/context/items/lines/module.ts): its three tools register themselves.
import "../context/items/tools/lines.ts";
import "../context/items/tools/breakdown.ts";
import { registerPageReadTools, registerWikiLeadTools, registerPageWriteTools, registerGenerateWikiTool } from "../context/wiki/tools/pages.ts";
import { registerWikiOrganizationTools } from "../context/wiki/tools/organize.ts";
import { registerWikiPlanTools } from "../context/wiki/tools/plan.ts";
import { registerWikiOutlineTools } from "../context/wiki/tools/outline.ts";
import { wikiOutlineProposalKind } from "../context/wiki/outline/proposal.ts";
import { registerNominateDistillTool } from "../loops/rules/tools/wiki.ts";
import { registerProposalKind } from "../kernel/proposals/registry.ts";
import { captureSentenceProposalKind } from "../adapters/channels/lark/personal/misjudged.ts";
import { wikiPromotionProposalKind } from "../context/wiki/proposals/provider.ts";
import { distillNominationProposalKind } from "../context/wiki/distill/proposal-provider.ts";
import { trackingStandardProposalKind } from "../context/items/tracking/signals/dispute.ts";
import "../context/topics/tools/definitions.ts";
import { watchProposal } from "../context/topics/maintenance/proposal.ts";
import { recordProposal } from "../context/topics/records/proposal.ts";
import { topicProposal } from "../context/topics/proposal.ts";
import { commitmentKind } from "../context/items/commitments/proposal.ts";
import { trackingTuneProposalKind } from "../context/items/tracking/effects/tune.ts";
import { lineBreakdownProposalKind } from "../context/items/tracking/breakdown/proposal.ts";

extend("sources", "peerRebuildText", async app => {
  const index = await (await import("../context/search/text-index.ts")).textIndex(app);
  for (const kind of ["chunk", "page", "memory", "requirement"] as const) await index.rebuild(kind);
});

extend("agent", "sandboxAssets", async (app, scope) => {
  const { readProcess } = await import("../context/search/read-process.ts");
  return readProcess(app, "sandbox").request({ op: "sandbox-assets", scope }, 30_000);
});

extend("lines", "groupAnswers", {
  enabled: app => app.config.work.teamLines.ask !== "off" && contextActive("lines"),
  take: async (app, answer) => (await import("../context/items/members/team-line-replies.ts")).answerTeamLineReply(app, answer),
});

// 追加材料排队时，同步问各环节这个人正在跟什么。
extend("items", "ingestItemsFollowing", itemsFollowing);
extend("flows", "tierFlowExists", flowExistsFor);
extend("flows", "flowsUsed", flowsUsed);
extend("flows", "beginFlow", async (...args) => (await import("../loops/flows/requests/begin.ts")).beginFlow(...args));
extend("flows", "tierChanged", (app, itemId) => void import("../loops/flows/team/grade.ts").then((m) => dbAfter(() => m.followTier(app, itemId))).catch((e) => console.warn(`[omem] 事项 ${itemId} 的流程没有跟着级别变：${(e as Error).message}`)));
extend("flows", "waitsOver", (app, itemId) => void import("../loops/flows/team/start-asks.ts").then((m) => dbAfter(() => m.startByTier(app, itemId))).catch((e) => console.warn(`[omem] 事项 ${itemId} 等的都做完了，流程没有开始：${(e as Error).message}`)));
extend("items", "ingestWatchContext", watchContext);
extend("items", "ingestFollow", async (...args) => (await import("../loops/flows/follow/index.ts")).ingestFollow(...args));
extend("intake", "ingestChatWatch", listenReason);
extend("rules", "ingestRulesNaming", rulesNaming);
extend("situations", "ingestChatWatch", situationReason);
extend("sources", "ingestLinked", restoreReading);
extend("sources", "documentCopy", findDocumentCopy);
extend("sources", "captureScopes", { keepPrivate, chooseScope });
extend("sources", "materialIntake", { bringIn, bringInNow, bringLine, dropFile, keptMarks, recordDirectLines, file: fileSource, sayApplies });
extend("sources", "groupUserCount", groupUserCount);
extend("sources", "chatPeople", chatPeople);
extend("sources", "decisionPlan", {
  task: ingestPlan.task, plan: () => ingestPlan, proposer: "ingest", label: "群里的新消息要不要细读", chatIds: ingestChatIds, resolveChat: resolvePlanChat,
  about: "群消息攒成一批后，先答几道题，再定要不要让模型从头细读、记事实和待办。都答不是的那批只存着，照样能搜到。",
  outcomes: { no: "不细读，只存着", yes: "细读" },
});
extend("sources", "decisionPlan", ingestKindPlan);
// 普通巡检和材料一起常驻，关闭简报与长任务后仍会运行。
extend("sources", "decisionPlan", { ...heartbeatPlan, resolveChat: resolvePlanChat });
extend("asks", "decisionPlan", notifyKnownPlan);
extend("asks", "noticeStop", ruleNoticeStop);
extend("sources", "decisionPlan", docHomingPlanSource);
extend("mentions", "decisionPlan", { ...triagePlan, resolveChat: resolvePlanChat });
extend("items", "decisionPlan", itemPlan);
extend("flows", "decisionPlan", followPlan);
extend("flows", "decisionPlan", stepAskPlan);
extend("improve", "decisionPlan", meetingPlan);
// 成员能自己定门槛的，各模块说现在在不在替他判。后台要替谁建事项都先判一次，不看别的开关。关注那一处在 loops/intake/watch-contexts.ts。
extend("mentions", "judgedFor", mentionScenesFor);
extend("items", "judgedFor", () => ["item"]);
extend("flows", "judgedFor", followScenesFor);

// The wiki module (src/context/wiki/module.ts): its tools in the order the core had them, and its three proposal kinds.
registerPageReadTools();
registerNominateDistillTool();
registerWikiLeadTools();
registerPageWriteTools();
registerGenerateWikiTool();
registerWikiPlanTools();
registerWikiOrganizationTools();
registerWikiOutlineTools();
registerProposalKind("wiki", wikiPromotionProposalKind);
registerProposalKind("wiki", distillNominationProposalKind);
registerProposalKind("wiki", wikiOutlineProposalKind);
// 团队跟踪（src/context/items/tracking/module.ts）：说“不对”攒够了，提议改提醒的标准。
registerProposalKind("items", commitmentKind);
registerProposalKind("topics", topicProposal);
registerProposalKind("topics", recordProposal);
registerProposalKind("topics", watchProposal);
registerProposalKind("tracking", trackingStandardProposalKind);
registerProposalKind("tracking", trackingTuneProposalKind);
registerProposalKind("tracking", lineBreakdownProposalKind);
registerProposalKind("lark", captureSentenceProposalKind);
registerProposalKind("flows", flowTemplateProposalKind);
registerProposalKind("flows", flowReviewProposalKind);
registerProposalKind("intake", watchStandardProposalKind);
