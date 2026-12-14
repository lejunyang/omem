import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

/**
 * Persisted work that needs this module though its kinds belong to the host. Cards: choosing a round's
 * directions (service.ts), a trial asking for a stronger model (trials.ts), whether to start the next
 * round (auto-follow.ts; its handler is the flow's, src/loops/flows/engine.ts). Runs: a finding's change
 * (fix.ts), a coding delegation whose rounds and reviews carry `studyFindingId`. A trial's own run
 * (`study-trial`) is the flow's: while this module is off it blocks its stage (flows/ports/ledger-ports.ts).
 */
export const owned: Partial<ModuleManifest> = {
  askHandlers: ["study-plan", "study-escalate", "study-next-round"],
  runInputKeys: ["studyFindingId"],
};
