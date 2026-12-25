/**
 * What sent a run that nobody asked for in a conversation, and in whose words: the messages a rule fired on
 * (loops/rules), those someone wrote to the owner (loops/mentions), the item whose flow moves on (docs/v2/context/recall.md).
 */
export type SetOff = {
  /** What was reported, kept for later ones put alike; "" when the run's task is all there is. */
  problem: string;
  /** Where the likes of it keep coming from: the rule (`rule:<id>`), the item a flow moves on (`item:<id>`). */
  origin: string | null;
};

export function setOff(kind: string | undefined, input: Record<string, unknown>): SetOff {
  const rule = (input.rule as { id?: string } | undefined)?.id, triggers = (input.triggers as { problem?: string }[] | undefined) ?? [];
  return {
    problem: typeof input.problem === "string" ? input.problem : [...new Set(triggers.map((t) => t.problem ?? "").filter(Boolean))].join("\n").slice(0, 1200),
    origin: kind === "agent" && rule ? `rule:${rule}` : kind === "flow-stage" && typeof input.itemId === "string" ? `item:${input.itemId}` : null,
  };
}
