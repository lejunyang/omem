import { configSchema } from "../../../core/config.ts";

/**
 * The settings a world carries: what decides how material is read, written up, searched and told to a run. A list of
 * what goes in, so that a key, an address or a device's own setting added later stays out without anyone thinking of it.
 */
const KEPT = [
  "timezone", "language", "modules.disabled", "context.disabled",
  "dream", "ingest", "notes", "quality", "wiki", "citations", "archive",
  "memory.maxChars", "memory.longChars", "memory.lessonFloor", "memory.duplicateThreshold", "memory.review", "memory.passive",
  "embeddings.provider", "embeddings.model", "embeddings.family", "embeddings.dimensions",
  "rerank.enabled", "rerank.provider", "rerank.model", "rerank.top", "rerank.maxTokens", "rerank.timeoutMs", "rerank.passiveThreshold",
  "agents.default", "agents.tiers", "agents.roles", "agents.roleModels", "agents.fallback", "agents.skillSuggest",
  "ai.decision.thresholds",
];
type Section = Record<string, unknown>;

/** Of a saved config.json, whatever version wrote it. A section today's code cannot read is left at its defaults. */
export function keptSettings(raw: Section): Section {
  const out: Section = {}, shape = configSchema.shape as Record<string, { safeParse(v: unknown): { success: boolean; data?: unknown } }>;
  for (const path of KEPT) {
    const [top, ...rest] = path.split(".");
    if (raw[top] === undefined) continue;
    // Read through the schema: a field it does not know, inside a section that is kept whole, does not come along.
    const parsed = shape[top].safeParse(raw[top]);
    let value = parsed.success ? parsed.data : undefined;
    for (const k of rest) value = (value as Section | undefined)?.[k];
    if (value === undefined) continue;
    let at = out;
    for (const k of [top, ...rest].slice(0, -1)) at = (at[k] ??= {}) as Section;
    at[path.split(".").at(-1)!] = value;
  }
  return out;
}

/**
 * The config.json of an assembled world: nothing comes in, nothing goes out, nothing starts by itself. Reranking is off,
 * and vectors are unless a model on this machine is named for them, since either may send the texts to a service.
 */
export function safeConfig(settings: Section, vectors?: string): Section {
  const part = (k: string) => (settings[k] ?? {}) as Section;
  return {
    ...settings,
    host: "localhost",
    modules: { disabled: [...new Set([...((part("modules").disabled as string[] | undefined) ?? []), "lark", "telegram", "onebot"])] },
    embeddings: vectors ? { provider: "local", model: vectors } : { ...part("embeddings"), provider: "none" },
    rerank: { ...part("rerank"), enabled: false, provider: "local" },
    node: {}, backups: [],
  };
}
