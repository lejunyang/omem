import { z } from "zod";
import { scenes } from "./scenes.ts";

const flag = z.preprocess(v => v === "true" || v === "1" ? true : v === "false" || v === "0" ? false : v, z.boolean().default(false));
/** Who brought a run about (counting.ts `originOf`): the owner or a member, someone else (guests, 有人找你), omem itself, not recorded. */
export const ORIGINS = ["self", "others", "background", "unknown"] as const;
/**
 * The filters every section shares, in the URL as they are. `backend` is the run's AI backend
 * (`runs.ai.profile`), `model` its model key (counting.ts `modelKey`); `origin` see ORIGINS.
 */
export const insightFilters = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), space: z.string().max(200).optional(), by: z.string().max(200).optional(),
  bot: z.string().max(100).optional(), scene: z.enum(scenes).optional(), profile: z.string().max(200).optional(), model: z.string().max(200).optional(),
  backend: z.string().max(200).optional(), origin: z.enum(ORIGINS).optional(),
  chat: z.string().max(300).optional(), compare: flag, housekeeping: flag,
});
export type Filters = Partial<z.input<typeof insightFilters>>;
/** The filters that pick runs: numbers not kept per run (pages read, nominations, a flow's stages) are not shown under them. */
export const RUN_FILTERS = ["by", "bot", "scene", "profile", "model", "backend", "origin", "chat"] as const;
export const runFiltered = (f: Partial<Record<(typeof RUN_FILTERS)[number], unknown>>) => RUN_FILTERS.some(k => !!f[k]);

/** A section's own filters as the request carries them: `tokens.by=model` is `{ tokens: { by: "model" } }`. */
export type SectionParams = Record<string, Record<string, string>>;
export function sectionParams(query: unknown): SectionParams {
  const out: SectionParams = {};
  if (!query || typeof query !== "object") return out;
  for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
    const m = /^([a-z][\w-]{0,40})\.([a-z][\w-]{0,40})$/.exec(k);
    if (!m || typeof v !== "string" || v.length > 100) continue;
    (out[m[1]] ??= {})[m[2]] = v;
  }
  return out;
}
/** `sections=a,b`: the sections asked for, in no particular order; none means all of them. */
export function sectionList(value: unknown): string[] | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return [...new Set(value.split(",").map(s => s.trim()).filter(s => /^[a-z][\w-]{0,60}$/.test(s)))].slice(0, 40);
}
