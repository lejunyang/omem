import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

/** Persisted work that needs this module even though its run kinds and cards belong to the host. */
export const owned: Partial<ModuleManifest> = {
  askHandlers: ["uidesign-brief", "uidesign-proto-confirm"],
  runInputKeys: ["uidesignProto", "uidesignFix"],
};
