// The extension point of the `agent` run handler (src/agents/jobs.ts): a module whose runs are agent
// turns of its own (the design module's prototyper) marks them with a key in the run's input.
import type { RunContext } from "../../agents/runs.ts";

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    /** A `kind: "agent"` run whose input has `inputKey` is the module's turn: `run` handles it instead of the assistant. */
    agentTurns: { inputKey: string; run(ctx: RunContext): Promise<Record<string, unknown> | void> };
  }
}
