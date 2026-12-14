import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

/**
 * Persisted work that needs this module though its kinds belong to the host. Cards: confirming an own
 * design before coding (work.ts). An assessment's own run (`design`) is this module's run kind. The
 * runs that name a design keep going without it: a delegation codes without one (its first round no
 * longer waits), a branch review held against one splits by the requirement points, and a flow stage
 * that makes one is blocked by the flow (flows/ports/object-ports.ts `producedObjects`).
 */
export const owned: Partial<ModuleManifest> = {
  askHandlers: ["design-confirm"],
};
