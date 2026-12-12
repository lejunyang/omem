// The design module's tools (docs/v2/loops/ui-design.md): importing this file registers them.
import "./spec.ts";
import "./protos.ts";
import "./checks.ts";
import "./canvas.ts";
// Handlers that register themselves for an extension point load with the tools.
import "../fix-runs.ts";
// The implementations behind the manifest's synchronous hooks (module/bound.ts).
import "../module/bind.ts";
import { registerProposalKind } from "../../../kernel/proposals/registry.ts";
import { uiDesignSpecProposalKind } from "../module/proposal-provider.ts";

registerProposalKind("uidesign", uiDesignSpecProposalKind);
