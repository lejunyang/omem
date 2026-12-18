import type { RunKind } from "../../src/kernel/agent/run/run-kinds.ts";

// One old run fingerprint per phase-2c module: use actual runtime ownership, including the shared agent kind.
export const work = {
  flows: { kind: "flow-runner", input: {} },
  coding: { kind: "review", input: {} },
  rules: { kind: "rule-fire", input: {} },
  situations: { kind: "agent", input: { situation: { instanceId: "unused-r3-instance" } } },
  mentions: { kind: "mention", input: {} },
  intake: { kind: "listen-triage", input: {} },
  supervise: { kind: "supervise", input: {} },
} satisfies Record<string, { kind: RunKind; input: Record<string, unknown> }>;

export const loops = Object.keys(work) as (keyof typeof work)[];
// The shared notification/ask machinery is on; rules also closes its dependant, situations.
export const sharedPair = ["rules", "mentions"] as const;
