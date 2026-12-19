import { z } from "zod";
import { stableJson } from "../../core/util.ts";

// Source-declared population for this exact dimension, never the number of points in an aggregate.
export const windowPolicy = z.strictObject({
  dims: z.record(z.string().min(1).max(40), z.string().max(120)).refine(d => Object.keys(d).length <= 8),
  threshold: z.number().finite(), when: z.enum(["at-least", "at-most"]),
  minSamples: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  minutes: z.union([z.literal(1), z.literal(5), z.literal(15), z.literal(30), z.literal(60)]),
});
export type WindowPolicy = z.output<typeof windowPolicy>;
export type FixedWindowLease = { slot: string; generation: string; since: number; carry?: Episode; live(): boolean; policy: WindowPolicy };
type Sample = { dims?: Record<string, string>; value: number; sampleCount?: number };
export type Episode = {
  episodeOpen: boolean; marks: number;
  // Local evidence only; not an outbox or permission to send.
  lastMark: { from: string; to: string; revision: number } | null;
};
export type Projection = Episode & { result: "unknown" | "normal" | "breached"; reason?: string };
export function projectWindow(policy: WindowPolicy, prev: Episode | undefined, status: string,
  window: { from: string; to: string }, revision?: number, samples?: Sample[]): Projection {
  const base = { episodeOpen: prev?.episodeOpen ?? false, marks: prev?.marks ?? 0, lastMark: prev?.lastMark ?? null };
  if (status !== "complete") return { ...base, result: "unknown", reason: status };
  const sample = samples?.find(s => stableJson(s.dims ?? {}) === stableJson(policy.dims));
  if (!sample || sample.sampleCount === undefined || sample.sampleCount < policy.minSamples)
    return { ...base, result: "unknown", reason: !sample ? "dimension-missing" : sample.sampleCount === undefined ? "population-unknown" : "insufficient-samples" };
  if (!(policy.when === "at-least" ? sample.value >= policy.threshold : sample.value <= policy.threshold))
    return { ...base, result: "normal", episodeOpen: false };
  return { result: "breached", episodeOpen: true, marks: base.marks + (base.episodeOpen ? 0 : 1),
    lastMark: !base.episodeOpen && revision !== undefined ? { ...window, revision } : base.lastMark };
}
