// The design module (docs/v2/ui-design.md): specs, briefs, prototypes, checks and the Figma canvas.
import type { ModuleManifest } from "../kernel/modules/manifest.ts";

export const uidesignModule: ModuleManifest = {
  id: "uidesign",
  label: "界面设计",
  description: "设计规范、简报、原型、走查和 Figma 画布",
  plugin: "uidesign",
  toolGroups: [
    { id: "uidesign", capability: "sources.view", label: "界面设计：规范、检查与对照、简报", doc: "uidesign", tools: ["uidesign_spec", "uidesign_spec_propose", "uidesign_lint", "uidesign_probe", "uidesign_check", "uidesign_findings", "uidesign_brief"] },
    { id: "uidesign-proto", capability: "sources.view", label: "界面设计：原型的发起、继续、批注、交版本和转正", doc: "uidesign", tools: ["uidesign_proto_start", "uidesign_proto_continue", "uidesign_proto_status", "uidesign_proto_comments", "uidesign_proto_snapshot", "uidesign_proto_handoff", "uidesign_proto_promote"] },
    // The style-only delegation (fix.ts): the owner, and members the owner gave uidesign.fix on a repository.
    { id: "uidesign-fix", capability: "uidesign.fix", label: "界面设计：只改样式的交办", doc: "uidesign", tools: ["uidesign_fix"] },
    // The caller's own canvas through the omem Figma plugin they paired and have open (figma-plugin/): members use their own.
    { id: "figma-canvas", capability: "sources.view", label: "Figma 画布：经自己开着的 omem 插件读选中、画图、标问题、按原型生成图层", doc: "uidesign", tools: ["figma_canvas_status", "figma_canvas_selection", "figma_canvas_draw", "figma_canvas_annotate", "figma_canvas_from_proto"] },
  ],
  toolMarks: {
    // The design assistant hands in its brief (briefs.ts), the prototyper its versions and delivery note (protos.ts): only their profiles name these.
    handIn: ["uidesign_brief", "uidesign_proto_snapshot", "uidesign_proto_handoff"],
    startsCode: ["uidesign_proto_promote", "uidesign_fix"],
  },
};
