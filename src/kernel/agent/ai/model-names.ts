import { allProfiles, listedModelsOf, type Config } from "../../../core/config.ts";
import { dbTurn, one, run, type Db } from "../../../core/db.ts";

/**
 * The one place a model ID becomes the name a person reads, and a backend ID its name. Every display
 * (pages through `/api/ai/model-names` and the `modelLabel` fields, cards, commands, notices) goes
 * through here; `ai-keys.ts modelDisplayName` is this `modelLabel`.
 *
 * Where names come from:
 * - an endpoint ID (`ep-…`): the listed model it answered as, from the keys' model cache (ai-keys.ts);
 * - an ID a backend's probe named (Doubao's numeric IDs): kept in kv `model-names`, so a restart, a
 *   command-line process or a fresh App shows the name before any backend is probed again.
 */
const KV_KEY = "model-names";
/** How long another process's writes may go unseen: the CLI and the service share the database. */
const FRESH_MS = 30_000;

let bound: { db: Db; config: Config } | null = null;
/** Names learned while no database is bound (a unit test, a one-off module use): kept in memory only. */
const unbound = new Map<string, string>();
let memo: { db: Db; at: number; names: Record<string, string> } | null = null;
let endpointNames: () => Record<string, string> = () => ({});

/** The App's database and settings: set once per App (core/app.ts), like the key directory. */
export function useModelNames(app: { db: Db; config: Config }) {
  bound = app;
  memo = null;
  backendMemo = null;
}
/** Endpoint IDs and the model each answered as (ai-keys.ts, which reads the model cache). */
export function useEndpointNames(f: () => Record<string, string>) {
  endpointNames = f;
}

async function stored(): Promise<Record<string, string>> {
  if (!bound) return Object.fromEntries(unbound);
  if (memo && memo.db === bound.db && Date.now() - memo.at < FRESH_MS) return memo.names;
  let names: Record<string, string> = {};
  const { db } = bound, before = memo;
  try {
    const v = JSON.parse((await one<{ value: string }>(db, "select value from kv where key = ?", KV_KEY))?.value ?? "{}");
    if (v && typeof v === "object") names = v;
  } catch {}
  // Written or bound to another library while it was read: that one counts.
  if (memo === before && bound?.db === db) memo = { db, at: Date.now(), names };
  return names;
}

/** Names a backend's probe gave its model IDs (loops/improve/probe.ts): written to kv when one is new or changed. */
export async function rememberModelNames(names: Record<string, string> | undefined) {
  const fresh = Object.entries(names ?? {}).filter(([id, name]) => name && name !== id);
  if (!fresh.length) return;
  const to = bound;
  if (!to) {
    for (const [id, name] of fresh) unbound.set(id, name);
    return;
  }
  await dbTurn(async () => {
    const now = await stored();
    if (fresh.every(([id, name]) => now[id] === name)) return;
    const next = { ...now, ...Object.fromEntries(fresh) };
    const value = JSON.stringify(next);
    if (!(await run(to.db, "update kv set value = ? where key = ?", value, KV_KEY)).changes) await run(to.db, "insert into kv(key, value) values(?, ?)", KV_KEY, value);
    memo = { db: to.db, at: Date.now(), names: next };
  });
}

/** Every model ID with a name of its own: endpoints, then probed names. */
export async function modelNameTable(): Promise<Record<string, string>> {
  return { ...await stored(), ...endpointNames() };
}

/**
 * The name to show for a model. A key's backend (`codex@ark`) looks in that key's endpoints first;
 * then every key's endpoints, then the probed names; an ID nobody named shows as itself.
 */
export async function modelLabel(model: string | null | undefined, backend?: string | null): Promise<string> {
  if (!model) return model ?? "";
  const at = backend ? backend.indexOf("@") : -1;
  const own = at > 0 ? listedModelsOf(backend!.slice(at + 1))?.endpoints?.[model] : undefined;
  return own ?? endpointNames()[model] ?? (await stored())[model] ?? model;
}

let backendMemo: { config: Config; at: number; names: Map<string, string> } | null = null;

/**
 * Every backend's name by ID, from the settings (the configured, built-in, key and plugin backends). The
 * name says how it runs (“Codex (ACP)”, “Codex (CLI)”): the same model through two backends reads apart.
 */
export function backendNameTable(): Record<string, string> {
  if (!bound) return {};
  if (!backendMemo || backendMemo.config !== bound.config || Date.now() - backendMemo.at >= FRESH_MS) {
    const names = new Map<string, string>();
    try {
      for (const p of allProfiles(bound.config)) if (p.name) names.set(p.id, p.name);
    } catch {}
    backendMemo = { config: bound.config, at: Date.now(), names };
  }
  return Object.fromEntries(backendMemo.names);
}

/** The name to show for a backend (an agent profile's ID); an unknown one shows as its ID. */
export function backendLabel(backend: string | null | undefined): string {
  if (!backend) return backend ?? "";
  return backendNameTable()[backend] ?? backend;
}

/** One model on one backend, as a filter or a statistic lists it: the same model through two backends is two options. */
export type ModelOption = { value: string; label: string; backend?: string; backendLabel?: string };
/** `<backend> · <model>` is the value the run filter takes (web runs list `AI_SEP`). */
export const MODEL_OPTION_SEP = " · ";

/**
 * A run's model by name: this device's name, else the name the run recorded where it ran (`ai.modelName`,
 * a run pulled from another device whose probe named it), else the ID.
 */
export async function recordedModelLabel(model: string, backend?: string | null, saved?: string | null): Promise<string> {
  const label = await modelLabel(model, backend);
  return label !== model ? label : saved || label;
}

/** `saved`: the name runs of this model recorded (`ai.modelName`), for a model this device has no name for. */
export async function modelOption(model: string, backend?: string | null, saved?: string | null): Promise<ModelOption> {
  const label = await recordedModelLabel(model, backend, saved);
  if (!backend) return { value: model, label };
  return { value: `${backend}${MODEL_OPTION_SEP}${model}`, label, backend, backendLabel: backendLabel(backend) };
}

/** A recorded `ai` (a run's, a review's): its model's and backend's names beside the IDs. */
export async function withModelLabel<T extends { profile?: string | null; model?: string | null; modelName?: string } | null | undefined>(ai: T): Promise<T> {
  if (!ai) return ai;
  return {
    ...ai,
    ...(ai.model ? { modelLabel: await recordedModelLabel(ai.model, ai.profile, ai.modelName) } : {}),
    ...(ai.profile ? { backendLabel: backendLabel(ai.profile) } : {}),
  };
}

/**
 * “后端 · 模型 · 强度” for a recorded or chosen AI, the backend and the model by name (“Codex (CLI) · GPT 6.2 Sol”):
 * the same model through two backends reads apart. The web's `aiLine` is the same.
 */
export async function aiLine(ai: { profile?: string | null; model?: string | null; modelName?: string | null; effort?: string | null } | null | undefined, sep = " · "): Promise<string> {
  if (!ai) return "";
  return [backendLabel(ai.profile), ai.model && await recordedModelLabel(ai.model, ai.profile, ai.modelName), ai.effort].filter(Boolean).join(sep);
}

/**
 * A recorded AI kept as one line of text (a quality audit's writer and checker): “<backend> · <model>”, IDs only,
 * as records keep them. `aiTextLabel` reads it back by name for a page.
 */
export function aiText(ai: { profile?: string | null; model?: string | null } | null | undefined): string {
  return [ai?.profile, ai?.model].filter(Boolean).join(MODEL_OPTION_SEP);
}

/**
 * An AI kept as text (`aiText`), the backend and the model by name: “Codex (CLI) · GPT 6.2 Sol”. Older lines that
 * already had the model's name read the same; a lone part is a backend when one goes by that ID, else a model.
 */
export async function aiTextLabel(text: string | null | undefined): Promise<string> {
  if (!text) return "";
  const [first, ...rest] = text.split(MODEL_OPTION_SEP);
  if (!rest.length) return Object.hasOwn(backendNameTable(), first) ? backendLabel(first) : await modelLabel(first);
  return aiLine({ profile: first, model: rest[0], effort: rest.slice(1).join(MODEL_OPTION_SEP) || undefined });
}
