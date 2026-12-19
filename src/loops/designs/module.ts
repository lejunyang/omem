// The designs module (docs/v2/loops/coding/coding-plan.md): the owner's own design written before coding,
// someone else's technical design assessed, their versions, concerns and confirmation, and the change
// description a delegation without one hands in. The manifest stays thin: the parts in module/ import
// types and constants only. What coding and the flows ask of designs answers synchronously, so it
// registers itself with `extend("designs", …)` in hooks/coding.ts and hooks/flows.ts; those and the
// tools load with the module's code (src/app/module-code.ts). Coding without this module goes on
// without a design (src/loops/coding/extension-points.ts `codeDesigns`).
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";
import { http } from "./module/http.ts";
import { owned } from "./module/owned.ts";

declare module "../../kernel/agent/role-catalog.ts" {
  interface ModuleRoles { "tech-designer": true }
}

declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { design: true }
}

export const designsModule: ModuleManifest = {
  id: "designs",
  requires: ["coding"],
  label: "方案",
  description: "编码前先写方案、评估别人写的技术方案，方案的版本、意见和确认，以及没走方案的交办交的变更说明",
  modelTasks: () => [
    { id: "design:tech-designer", label: "技术方案设计", lane: "P0" },
    { id: "code:tech-designer", label: "编码方案设计", lane: "P0" },
  ],
  adopts: { roles: ["tech-designer"], runKinds: ["design"] },
  roles: [{ name: "tech-designer", file: new URL("./roles/tech-designer.md", import.meta.url), group: "code" }],
  toolGroups: [
    { id: "design", capability: "owner", label: "方案：读、评估别人的方案、确认", doc: "code", tools: ["read_design", "assess_design", "settle_design"] },
  ],
  // submit_design stays in the coding roles' hand-in group (code-handin, tool-help.ts): the designer, the coder's change description.
  toolMarks: { handIn: ["submit_design"] },
  consumers,
  ...data, ...http, ...owned,
};
