// The mock module's tools (docs/v2/mocks.md): importing this file registers them.
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { linkSiteTool } from "../sites.ts";
import "./sets.ts";
import { registerProposalKind } from "../../../kernel/proposals/registry.ts";
import { mockChangeProposalKind } from "../proposal-provider.ts";

moduleDef("mocks")(linkSiteTool);
registerProposalKind("mocks", mockChangeProposalKind);
