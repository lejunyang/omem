import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";

// Agent collection runs share the host's "agent" kind with other work.
export const owned: Partial<ModuleManifest> = {
  runInputKeys: ["metricCollect"],
};
