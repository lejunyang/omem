import { allProfiles, listedModelsOf, type AgentProfile, type Config } from "../../../core/config.ts";

/**
 * Agent CLIs spell model names inconsistently (GPT-Sol-6.1 vs gpt-6.1-sol).
 * Match case-insensitively after stripping everything except letters, digits
 * and dots, then by progressively looser normalized forms. Probe options are
 * preferred over free text when they are available.
 */
export function normalizeModel(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").replace(/-+/g, "-");
}

/** Review exclusions use literal fragments so a family name covers its versioned models.
 * An unnamed or automatic backend default cannot be checked against an active exclusion. */
export function reviewModelAllowed(model: string | null | undefined, excluded?: readonly string[]): boolean {
  if (!excluded?.length) return true;
  const name = model?.trim().toLowerCase();
  return !!name && name !== "auto" && name !== "default" && !excluded.some(fragment => name.includes(fragment.toLowerCase()));
}

/** OpenAPI cannot pin a model; a keyed endpoint can also have a known underlying model name. */
export function reviewProfileAllowed(profile: AgentProfile, excluded?: readonly string[]) {
  if (!excluded?.length) return true;
  if (profile.transport === "doubao" || !reviewModelAllowed(profile.model, excluded)) return false;
  const served = profile.keyRef && profile.model ? listedModelsOf(profile.keyRef)?.endpoints?.[profile.model] : undefined;
  return !served || reviewModelAllowed(served, excluded);
}

export function requireReviewModel(model: string | null | undefined, excluded?: readonly string[]) {
  if (!reviewModelAllowed(model, excluded)) throw new Error(`编码评审的模型限制不允许使用 ${model || "未指定的默认模型"}`);
}

/** The offered ID first, then the display name, using the same matching for cached and live choices. */
export function resolveModelChoice(typed: string, values: string[], names: Map<string, string>, excluded?: readonly string[]) {
  const byValue = resolveModelOption(typed, values);
  const name = byValue.matched ? null : resolveModelOption(typed, [...names.keys()]);
  const chosen = name?.matched ? { value: names.get(name.value)!, matched: true } : byValue;
  if (chosen.matched && excluded?.length) {
    requireReviewModel(chosen.value, excluded);
    for (const [label, id] of names) if (id === chosen.value) requireReviewModel(label, excluded);
  }
  return chosen;
}

/** Very loose key for fuzzy matching: letters and digits only. */
function loose(value: string): string {
  return normalizeModel(value).replace(/[^a-z0-9]/g, "");
}

/** Whether a user-typed name names one of the offered values (any normalization level). */
export function modelMatches(typed: string, offered: string): boolean {
  const n = normalizeModel(typed);
  const o = normalizeModel(offered);
  if (n === o || loose(typed) === loose(offered)) return true;
  // Token set: exact equality ("gpt-sol-6.1" vs "gpt-6.1-sol") or the typed
  // tokens are a subset that still names a model family (a letter token) and a
  // version. "sol 6.1" matches "gpt-6.1-sol"; bare "6.1" does not.
  const t = new Set(tokens(n));
  const f = new Set(tokens(o));
  if (t.size === f.size && [...t].every((x) => f.has(x))) return true;
  const names = [...t].filter((x) => /[a-z]/.test(x));
  return t.size < f.size && names.length > 0 && [...t].every((x) => f.has(x));
}
function tokens(n: string) {
  return n.split(/[.-]/).filter(Boolean);
}

/** The same name up to case and separators: no guessing from shared words. */
export function sameModel(a: string, b: string): boolean {
  return a === b || normalizeModel(a) === normalizeModel(b) || loose(a) === loose(b);
}

/**
 * Offered models that look like `value` under another name, best first: one name inside the other at
 * its start or end (a vendor prefix dropped or added, Doubao-Seed-Evolving → Seed-Evolving), else
 * the most shared words when at least half of all the words are shared. A suggestion, not a choice.
 */
export function similarModels(value: string, offered: readonly string[], max = 2): string[] {
  const v = loose(value);
  const inside = offered.filter((o) => {
    const l = loose(o);
    const [short, long] = l.length < v.length ? [l, v] : [v, l];
    return short.length >= 5 && short !== long && (long.startsWith(short) || long.endsWith(short));
  });
  if (inside.length) return inside.slice(0, max);
  const t = new Set(tokens(normalizeModel(value)));
  return offered
    .map((o) => {
      const f = new Set(tokens(normalizeModel(o)));
      const shared = [...t].filter((x) => f.has(x));
      const words = shared.some((x) => /[a-z]/.test(x));
      return { o, score: words ? shared.length / new Set([...t, ...f]).size : 0 };
    })
    .filter((x) => x.score >= 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map((x) => x.o);
}

/**
 * Resolve a user-typed model against the values an agent actually offers.
 * Returns the offered spelling when matched (so the API gets what it expects),
 * or the typed value unchanged when nothing fits — the caller decides whether
 * that is an error or a request to try the agent's default.
 */
export function resolveModelOption(typed: string, offered: string[]): { value: string; matched: boolean } {
  if (offered.includes(typed)) return { value: typed, matched: true };
  const normalized = normalizeModel(typed), compact = loose(typed);
  const hit = offered.find(o => normalizeModel(o) === normalized)
    ?? offered.find(o => loose(o) === compact)
    ?? offered.find(o => modelMatches(typed, o));
  return hit ? { value: hit, matched: true } : { value: typed, matched: false };
}

/**
 * Resolve model/effort for a role run: roleModels[role][profile.id] first,
 * then the profile's own values. Used together with {@link resolveModelOption}
 * against the probed options so names like GPT-Sol-6.1 land on gpt-6.1-sol.
 */
export function resolveRoleProfile(app: { config: Config }, profile: AgentProfile, role: string): AgentProfile {
  const override = app.config.agents.roleModels?.[role]?.[profile.id];
  const own = override ? { ...profile, model: override.model ?? profile.model, effort: override.effort ?? (override.model && override.model !== profile.model ? undefined : profile.effort) } : profile;
  const source = !own.model && SHARED_MODELS[profile.transport];
  const sibling = source && allProfiles(app.config).find(p => p.transport === source && !p.peer);
  if (!sibling) return own;
  const theirs = resolveRoleProfile(app, sibling, role);
  return theirs.model ? { ...own, model: theirs.model, effort: own.effort ?? theirs.effort } : own;
}
/**
 * Backends that read another backend's model table: with no model of their own for a role, they take
 * the one the owner set there. The Doubao OpenAPI and the Doubao CLI on this machine are one account
 * and one table (docs/v2/adapters/doubao-cloud-backend.md 4.1); runDoubao maps the name to its ID.
 */
const SHARED_MODELS: Partial<Record<AgentProfile["transport"], AgentProfile["transport"]>> = { doubao: "doubao-cli" };
