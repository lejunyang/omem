// Permanent providers load here; module providers register with their own implementation.
import { registerProposalKind } from "../kernel/proposals/registry.ts";
import { skillShareProposalKind } from "../context/skills/proposals/provider.ts";
import { skillPublishProposalKind } from "../context/skills/proposals/promotion.ts";
import { profileProposalKind } from "../context/profiles/proposals/provider.ts";
import { itemUpdateProposalKind } from "../context/items/changes/proposal-provider.ts";
import { distillNominationProposalKind } from "../context/wiki/distill/proposal-provider.ts";
import { policyProposalKind } from "../kernel/agent/prompt/policy-proposal-provider.ts";
import { historyProposalKind } from "../loops/improve/proposals/history.ts";

for (const kind of [skillShareProposalKind, skillPublishProposalKind, profileProposalKind,
  itemUpdateProposalKind, distillNominationProposalKind, policyProposalKind, historyProposalKind]) {
  registerProposalKind(null, kind);
}
