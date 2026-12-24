import type { AgentProfile } from "../../config/agent.ts";
import type { KeyLimits } from "../../config/key-limits.ts";

/**
 * How much context a session on a rate-limited API key may carry (docs/v2/kernel/ai-key-limits.md §3).
 *
 * Every model call sends the whole context again and the provider counts all of it, cached or not, so a
 * key's tokens per minute decide how large a context is worth carrying: at 500K a minute, calls of 160K
 * leave three a minute for everything on the key. Backends would only compact near their model's window.
 */
export type KeyBudget = {
  /** Compact once the context reaches this many tokens. */
  compactAt: number;
  /** How often one session may be compacted; full again after that, the work moves on to a new session. */
  times: number;
};
type Minute = { rpm?: number; tpm?: number };

/** The key's caps for one model: the model's own row over the key's. */
export function minuteLimits(limits: KeyLimits | undefined, model: string | undefined): Minute | undefined {
  if (!limits) return;
  const specific = model !== undefined && limits.models && Object.hasOwn(limits.models, model) ? limits.models[model] : undefined;
  const rpm = specific?.rpm ?? limits.rpm, tpm = specific?.tpm ?? limits.tpm;
  if (rpm !== undefined || tpm !== undefined) return { rpm, tpm };
}

/** Left to omem: four calls of this size fit in a minute, but never so low that the instructions and the task alone nearly fill it. */
const SHARE = 4, LEAST = 100_000;
export const COMPACT_TIMES = 3;
/** A threshold this close to the model's window adds nothing to what the backend does by itself. */
const OF_WINDOW = 0.9;

/** Null: the key has no token cap (or the owner turned this off), so the backend decides by itself as before. */
export function keyBudget(profile: Pick<AgentProfile, "keyLimits" | "model">, window?: number): KeyBudget | null {
  const limits = profile.keyLimits, tpm = minuteLimits(limits, profile.model)?.tpm;
  if (!limits || !tpm || limits.compactAt === 0) return null;
  const compactAt = limits.compactAt ?? Math.max(LEAST, Math.round(tpm / SHARE));
  if (window && compactAt >= window * OF_WINDOW) return null;
  return { compactAt, times: limits.compactTimes ?? COMPACT_TIMES };
}
