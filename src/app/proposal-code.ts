// Permanent providers load here; module providers register with their own implementation.
import { registerPermanentProposalKinds } from "../kernel/proposals/registry.ts";
import { skillShareProposalKind } from "../context/skills/proposals/provider.ts";
import { skillPublishProposalKind } from "../context/skills/proposals/promotion.ts";
import { skillHintProposalKind } from "../context/skills/proposals/hints.ts";
import { metricPromotionProposalKind } from "../context/metrics/proposals/provider.ts";
import { sourceShareProposalKind } from "../context/sources/shared/provider.ts";
import { profileProposalKind } from "../context/profiles/proposals/provider.ts";
import { itemUpdateProposalKind } from "../context/items/changes/proposal-provider.ts";
import { policyProposalKind } from "../kernel/agent/prompt/policy-proposal-provider.ts";
import { historyProposalKind } from "../loops/improve/proposals/history.ts";
import { decisionPlanProposalKind } from "../kernel/asks/plans/proposal.ts";
import { searchPlanProposalKind } from "../context/search/plan/proposal.ts";
import { readingStoreProposalKind } from "../context/sources/intake/reading-store.ts";
import { eraseRequestProposalKind } from "../context/erasure/request.ts";

// memory 的晋升提议由 memory 模块自注册（src/context/memory/proposals/provider.ts）；
// wiki 与提名提议由 wiki 模块经 src/app/module-code.ts 注册；指标仍常驻。
registerPermanentProposalKinds(() => [skillShareProposalKind, skillPublishProposalKind, skillHintProposalKind, metricPromotionProposalKind, sourceShareProposalKind, profileProposalKind,
  itemUpdateProposalKind, policyProposalKind, historyProposalKind, decisionPlanProposalKind, searchPlanProposalKind, readingStoreProposalKind, eraseRequestProposalKind]);
