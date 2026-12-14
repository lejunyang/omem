// Permanent providers load here; module providers register with their own implementation.
import { registerPermanentProposalKinds } from "../kernel/proposals/registry.ts";
import { skillShareProposalKind } from "../context/skills/proposals/provider.ts";
import { skillPublishProposalKind } from "../context/skills/proposals/promotion.ts";
import { skillHintProposalKind } from "../context/skills/proposals/hints.ts";
import { memoryPromotionProposalKind } from "../context/memory/proposals/provider.ts";
import { wikiPromotionProposalKind } from "../context/wiki/proposals/provider.ts";
import { metricPromotionProposalKind } from "../context/metrics/proposals/provider.ts";
import { sourceShareProposalKind } from "../context/sources/shared/provider.ts";
import { profileProposalKind } from "../context/profiles/proposals/provider.ts";
import { itemUpdateProposalKind } from "../context/items/changes/proposal-provider.ts";
import { distillNominationProposalKind } from "../context/wiki/distill/proposal-provider.ts";
import { policyProposalKind } from "../kernel/agent/prompt/policy-proposal-provider.ts";
import { historyProposalKind } from "../loops/improve/proposals/history.ts";

registerPermanentProposalKinds(() => [skillShareProposalKind, skillPublishProposalKind, skillHintProposalKind, memoryPromotionProposalKind, wikiPromotionProposalKind, metricPromotionProposalKind, sourceShareProposalKind, profileProposalKind,
  itemUpdateProposalKind, distillNominationProposalKind, policyProposalKind, historyProposalKind]);
