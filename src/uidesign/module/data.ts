// The design module's instance settings, tables in a pull and command-line commands.
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";

export const data: Partial<ModuleManifest> = {
  pull: {
    tables: [
      // Briefs: the designer's latest answer wins.
      { name: "uidesign_briefs", key: ["id"], newer: "updated_at" },
      // Checks are written once; a finding's latest status wins.
      { name: "uidesign_checks", key: ["id"] },
      { name: "uidesign_findings", key: ["id"], newer: "updated_at" },
      // The workspace, preview and session belong to the device running the prototyper.
      { name: "uidesign_protos", key: ["id"], newer: "updated_at", local: ["holder_run_id", "preview_id", "session_id"] },
      { name: "uidesign_proto_versions", key: ["id"], newer: "updated_at" },
      { name: "uidesign_comments", key: ["id"], newer: "updated_at" },
      // Node pairs between a baseline and a page: the latest edit wins.
      { name: "uidesign_pairs", key: ["id"], newer: "updated_at" },
    ],
    device: ["uidesign_spec_proposals", "uidesign_figma_plugins"],
  },
};
