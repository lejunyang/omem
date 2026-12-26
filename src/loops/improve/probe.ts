import { doubaoRunCredential } from "../../adapters/backends/doubao/doubao-auth.ts";

import { withNetworkPolicy } from "../../kernel/agent/egress/network-policy.ts";
import type { AgentProfile } from "../../core/config.ts";
import { commandExists } from "../../kernel/agent/host/spawn.ts";
import { runAcp } from "../../kernel/agent/acp/run-acp.ts";
import { probeDoubaoCli } from "../../adapters/backends/doubao/doubao-cli.ts";
import { all, dbTurn, one, run, tx, type Db } from "../../core/db.ts";
import type { App } from "../../core/app.ts";
import { allProfiles, listedModelsOf } from "../../core/config.ts";
import { rememberModelNames } from "../../kernel/agent/ai/ai-keys.ts";
import { OWNER } from "../../core/users.ts";
import { sessionCleanup } from "../../kernel/agent/session/session-cleanup.ts";
import { accountFor } from "../../kernel/agent/accounts/accounts.ts";
import { accountOf } from "../../kernel/agent/sandbox/sandbox.ts";
import { doubaoCliModelSource, doubaoModels } from "../../adapters/backends/doubao/doubao.ts";
import { sameModel } from "../../kernel/agent/backends/models.ts";
import type { AgentEvent, AgentRequest } from "../../kernel/agent/types.ts";

/**
 * The models and effort levels an ACP backend actually offers. Probes open
 * and close one short session and are cached in kv (backends change rarely;
 * probe again with /model refresh or setup "检测模型").
 */
export type ProbeInfo = {
  at: string;
  agent: string;
  models: string[];
  /** Every effort level any model offers (the union of effortsByModel when the agent reports per model). */
  efforts: string[];
  /** Levels per model; a model with [] has no effort setting. Absent when the agent does not tell. */
  effortsByModel?: Record<string, string[]>;
  /** The agent's permission modes (ACP); whether it has a full-access one decides 完全访问. */
  modes?: string[];
  /** The name to show for a model whose value means nothing to a person (an endpoint ID → the model behind it). */
  modelNames?: Record<string, string>;
  /** A key's model: what it takes besides text (image, video, audio), from the key's listing. */
  inputsByModel?: Record<string, string[]>;
  /** The agent's own words about each model (description, _meta), when it gives any. */
  modelNotes?: Record<string, string>;
  /**
   * Models that are gone under their old ID but still listed under another one: old ID → the ID listed now.
   * Found when a probe replaces the last (saveProbe): the old ID's display name is a new ID (TraeX 0.221
   * started listing its models by display name, so Doubao-Seed-Evolving became Seed-Evolving).
   */
  renamed?: Record<string, string>;
  error?: string;
};

/** Thinking levels from weakest to strongest, as backends name them. */
const LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
/**
 * A level a model lacks, mapped onto the ones it has: the next stronger one (medium on a model with
 * none / low / high / max thinks at high, not at whatever the backend defaults to), else the strongest
 * below. A name outside the known scale, or no list: unchanged.
 */
export function fitEffort(wanted: string | undefined, levels: readonly string[]): string | undefined {
  if (!wanted || !levels.length || levels.includes(wanted)) return wanted;
  const rank = LEVELS.indexOf(wanted);
  if (rank < 0) return wanted;
  const known = levels.filter((l) => LEVELS.includes(l)).sort((a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b));
  return known.find((l) => LEVELS.indexOf(l) > rank) ?? known.at(-1) ?? wanted;
}

/** Effort levels for one model: its own when the probe knows them, else every known level. */
export function effortsFor(probe: ProbeInfo | null | undefined, model?: string | null): string[] {
  if (!probe) return [];
  const by = probe.effortsByModel;
  if (by && model) {
    const key = Object.keys(by).find((k) => k === model) ?? Object.keys(by).find((k) => k.toLowerCase() === model.toLowerCase());
    if (key) return by[key];
  }
  return probe.efforts;
}

/** `probe:<profile>`, and `probe:<profile>@acct:<user>` for one user's own account (plans differ: so may the models). */
const probeKey = (profileId: string, userId?: string) => `probe:${profileId}${userId ? `@acct:${userId}` : ""}`;

export async function cachedProbe(app: Pick<App, "db">, profileId: string, userId?: string): Promise<ProbeInfo | null> {
  const row = await one(app.db, "select value from kv where key = ?", probeKey(profileId, userId)) as { value: string } | undefined;
  if (!row) return null;
  try {
    const probe = withKeyListing(profileId, JSON.parse(row.value) as ProbeInfo);
    await rememberModelNames(probe.modelNames);
    return probe;
  } catch {
    return null;
  }
}

/**
 * A third party's key (`<backend>@<key>`): what each endpoint ID is, its levels and inputs come from
 * the key's listing as it is now. An endpoint checked after the probe was cached is named too.
 */
function withKeyListing(profileId: string, p: ProbeInfo): ProbeInfo {
  const at = profileId.indexOf("@");
  if (at < 0 || !p.models?.length) return p;
  const listed = listedModelsOf(profileId.slice(at + 1));
  if (!listed?.endpoints) return p;
  const info = listed.info ?? {};
  const names = { ...p.modelNames }, levels = { ...p.effortsByModel }, inputs = { ...p.inputsByModel };
  let changed = false;
  for (const m of p.models) {
    const served = listed.endpoints[m];
    if (!served) continue;
    const of = info[m] ?? info[served];
    if (names[m] !== served) { names[m] = served; changed = true; }
    if (of?.efforts?.length && !levels[m]?.length) { levels[m] = of.efforts; changed = true; }
    if (of?.inputs?.length && !inputs[m]?.length) { inputs[m] = of.inputs; changed = true; }
  }
  if (!changed) return p;
  const efforts = p.effortsByModel ? [...new Set([...p.efforts, ...Object.values(levels).flat()])] : p.efforts;
  return { ...p, efforts, modelNames: names, ...(p.effortsByModel ? { effortsByModel: levels } : {}), ...(Object.keys(inputs).length ? { inputsByModel: inputs } : {}) };
}

/** Read cached model choices in one key-index lookup, without starting accounts or backends. */
export async function cachedProbeViews(app: App, ids: string[], userId: string) {
  const keys = ids.flatMap(id => userId === OWNER ? [probeKey(id)] : [probeKey(id), probeKey(id, userId)]);
  const rows = new Map((await all<{ key: string; value: string }>(app.db,
    "select key,value from kv where key in (select value from json_each(?))", JSON.stringify(keys))).map(r => [r.key, r.value]));
  const cloud = new Set(allProfiles(app.config).filter(p => p.transport === "doubao").map(p => p.id));
  return new Map(ids.map(id => {
    const raw = rows.get(probeKey(id, userId === OWNER ? undefined : userId)) ?? (cloud.has(id) && userId !== OWNER ? undefined : rows.get(probeKey(id)));
    let p: ProbeInfo | null = null;
    try { p = raw ? withKeyListing(id, JSON.parse(raw) as ProbeInfo) : null; } catch {}
    return [id, p ? { at: p.at, models: p.models, efforts: p.efforts, effortsByModel: p.effortsByModel, ...(p.modelNames ? { modelNames: p.modelNames } : {}) } : null];
  }));
}

export async function saveProbe(app: Pick<App, "db">, profileId: string, probe: ProbeInfo, userId?: string) {
  const row = await one<{ value: string }>(app.db, "select value from kv where key = ?", probeKey(profileId, userId));
  let before: ProbeInfo | null = null;
  try { before = row ? JSON.parse(row.value) as ProbeInfo : null; } catch {}
  probe = withRenames(before, probe);
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value=excluded.value", probeKey(profileId, userId), JSON.stringify(probe));
  await rememberModelNames(probe.modelNames);
  if (probe.modelNames && Object.keys(probe.modelNames).length) await nameRunModels(app, probe.modelNames);
}

/**
 * The renames a new probe shows against the last one, added to those already known: a model the last probe
 * listed that the new one does not, whose display name then is a model the new one lists. A rename whose
 * new ID is gone again follows the next rename, or is dropped.
 */
function withRenames(before: ProbeInfo | null, probe: ProbeInfo): ProbeInfo {
  if (probe.error || !probe.models.length) return probe;
  const listed = (name: string) => probe.models.find((m) => sameModel(m, name));
  const fresh: Record<string, string> = {};
  if (before && !before.error)
    for (const old of before.models) {
      const name = before.modelNames?.[old];
      const to = !listed(old) && name ? listed(name) : undefined;
      if (to && !sameModel(to, old)) fresh[old] = to;
    }
  const renamed: Record<string, string> = {};
  for (const [old, to] of Object.entries({ ...before?.renamed, ...probe.renamed })) {
    const now = listed(to) ?? fresh[Object.keys(fresh).find((k) => sameModel(k, to)) ?? ""];
    if (now && !listed(old) && !sameModel(now, old)) renamed[old] = now;
  }
  Object.assign(renamed, fresh);
  return Object.keys(renamed).length ? { ...probe, renamed } : (({ renamed: _, ...rest }) => rest)(probe);
}

/**
 * The ID `value` is listed under now when it was renamed: from the probe's renames, the display name the
 * probe gave it, or the name a run once recorded for it (`run-model-names`), when that name is offered.
 */
export async function renamedModel(app: Pick<App, "db">, known: ProbeInfo | null | undefined, value: string, offered: readonly string[]): Promise<string | null> {
  const recorded = await (async () => { try { return JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = 'run-model-names'"))?.value ?? "{}") as Record<string, string>; } catch { return {}; } })();
  for (const map of [known?.renamed, known?.modelNames, recorded])
    for (const [id, name] of Object.entries(map ?? {})) {
      if (!sameModel(id, value)) continue;
      const hit = offered.find((o) => sameModel(o, name));
      if (hit && !sameModel(hit, value)) return hit;
    }
  return null;
}

/** Every probe's model names, for showing IDs as names from the start (main.ts, once at startup); `backfill` also names old runs. */
export async function loadProbedModelNames(app: Pick<App, "db">, backfill = true) {
  for (const r of await all<{ key: string; value: string }>(app.db, "select key,value from kv where key >= 'probe:' and key < 'probe;'")) {
    let p: ProbeInfo | null = null;
    try { p = JSON.parse(r.value) as ProbeInfo; } catch { continue; }
    if (!p?.modelNames || !Object.keys(p.modelNames).length) continue;
    await rememberModelNames(p.modelNames);
    if (backfill) await nameRunModels(app, p.modelNames);
  }
}

/**
 * Write the model's name next to its ID in runs recorded before the name was known (`ai.modelName`),
 * once per ID and name, whichever backend recorded it (Doubao's CLI and OpenAPI share IDs). Only `ai`
 * changes: a run's times stay, so syncing (pull-data.ts, by those times) does not take the rows again.
 */
export async function nameRunModels(app: Pick<App, "db">, names: Record<string, string>) {
  const doneKey = "run-model-names";
  const done = await (async () => { try { return JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key=?", doneKey))?.value ?? "{}") as Record<string, string>; } catch { return {}; } })();
  const fresh = Object.entries(names).filter(([id, name]) => name && name !== id && done[id] !== name);
  if (!fresh.length) return 0;
  let changed = 0;
  await tx(app.db as Db, async () => {
    for (const [id, name] of fresh) {
      for (const r of await all<{ id: string; ai: string }>(app.db, "select id, ai from runs where ai like ?", `%"model":${JSON.stringify(id)}%`)) {
        let ai: { model?: string; modelName?: string } | null = null;
        try { ai = JSON.parse(r.ai); } catch { continue; }
        if (ai?.model !== id || ai.modelName === name) continue;
        await run(app.db, "update runs set ai = ? where id = ?", JSON.stringify({ ...ai, modelName: name }), r.id);
        changed++;
      }
    }
    await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value=excluded.value", doneKey, JSON.stringify({ ...done, ...Object.fromEntries(fresh) }));
  });
  return changed;
}

/** Local backends may share the installed catalog. A cloud grant has its own model list. */
export async function probeFor(app: App, p: AgentProfile, userId?: string): Promise<ProbeInfo | null> {
  if (p.transport === "doubao") return userId ? await cachedProbe(app, p.id, userId === OWNER ? undefined : userId) : null;
  const a = accountOf(p);
  return (a ? await cachedProbe(app, p.id, a.userId) : null) ?? await cachedProbe(app, p.id);
}

/** Add a live session's confirmed ID to an older cached model catalog. */
export async function recordModelId(app: App, p: AgentProfile, model: string) {
  const known = await probeFor(app, p);
  if (!known || known.error || known.models.includes(model)) return;
  await saveProbe(app, p.id, {
    ...known,
    models: [...known.models, model],
  }, accountOf(p)?.userId);
}

/** The models a user sees for a backend: their own account's when they are logged in to it, else the machine's. */
export async function userProbe(app: App, userId: string | undefined, profileId: string): Promise<ProbeInfo | null> {
  if (userId && userId !== OWNER) {
    const p = allProfiles(app.config).find((x) => x.id === profileId);
    if (p?.transport === "doubao") return cachedProbe(app, profileId, userId);
    if (p && accountOf(await accountFor(app, userId, p))) return await cachedProbe(app, profileId, userId) ?? await cachedProbe(app, profileId);
  }
  return cachedProbe(app, profileId);
}

/** Probe each installed profile of this backend with one user's own account, and keep what it found under that account. */
export async function probeAccount(app: App, userId: string, backend: string) {
  const { accountProfiles } = await import("../../kernel/agent/accounts/accounts.ts");
  for (const p of await accountProfiles(app, userId, backend)) {
    const probe = await probeProfile(p, app, userId);
    if (!probe.error) await saveProbe(app, p.id, probe, userId);
  }
}

type ProbeScope = Pick<AgentRequest, "cwd" | "ownSandbox" | "workspace" | "runId" | "signal">;

/** Probe a profile now (spawns the CLI briefly). A retry during a sandboxed turn stays in its sandbox. */
export async function probeProfile(profile: AgentProfile, ...account: [] | [app: App, userId: string, scope?: ProbeScope]): Promise<ProbeInfo> {
  try {
    const [app, userId, scope] = account;
    return app ? await withNetworkPolicy(app, profile, { signal: scope?.signal, runId: scope?.runId }, (p, signal) => probeOn(p, app, signal, userId, scope)) : await probeOn(profile);
  } catch (e) { return { at: new Date().toISOString(), agent: profile.command, models: [], efforts: [], error: (e as Error).message.slice(0, 300) }; }
}

async function probeOn(profile: AgentProfile, app?: App, signal?: AbortSignal, userId?: string, scope?: ProbeScope): Promise<ProbeInfo> {
  // A third party's key: its models are the key's (config.ts keyedProfiles), not what the agent lists for its
  // vendor, and each model's thinking levels are what the key's listing says (Ark: `effort.supported_levels`).
  // Nothing to start. A model the listing says nothing about (an endpoint ID) gets none: the provider's default.
  if (profile.keyModels) {
    const own = app ? await cachedProbe(app, profile.id.split("@")[0]) : null;
    const info = profile.keyRef ? listedModelsOf(profile.keyRef)?.info ?? {} : {};
    const listed = profile.keyRef ? listedModelsOf(profile.keyRef) : null;
    // An endpoint ID: the levels of the listed model it answered as when checked.
    const of = (m: string) => info[m] ?? info[listed?.endpoints?.[m] ?? ""];
    const effortsByModel = Object.fromEntries(profile.keyModels.map((m) => [m, of(m)?.efforts ?? []]));
    const modelNames = Object.fromEntries(profile.keyModels.flatMap((m) => (listed?.endpoints?.[m] ? [[m, listed.endpoints[m]]] : [])));
    const inputsByModel = Object.fromEntries(profile.keyModels.flatMap((m) => (of(m)?.inputs ? [[m, of(m)!.inputs!]] : [])));
    const efforts = [...new Set(Object.values(effortsByModel).flat())];
    return { at: new Date().toISOString(), agent: profile.name ?? profile.id, models: profile.keyModels, efforts, effortsByModel, modes: own?.modes ?? [],
      ...(Object.keys(modelNames).length ? { modelNames } : {}), ...(Object.keys(inputsByModel).length ? { inputsByModel } : {}),
      ...(profile.keyModels.length ? {} : { error: "这个 key 还没有可用的模型：到 API key 页点“检查”读模型列表，或手动添加模型" }) };
  }
  if (profile.transport === "doubao") {
    const credential = app && userId && await doubaoRunCredential(app, userId, profile, signal);
    if (!app || !credential) return { at: new Date().toISOString(), agent: "豆包 OpenAPI", models: [], efforts: [], error: "重新授权豆包：账号页或 omem doubao auth" };
    const models = await doubaoModels(app.home, credential, undefined, signal, doubaoCliModelSource(app));
    const effortsByModel = Object.fromEntries(models.map(m => [m.id, m.reasoning_efforts]));
    return { at: new Date().toISOString(), agent: "豆包 OpenAPI", models: models.map(m => m.id), efforts: [...new Set(models.flatMap(m => m.reasoning_efforts))], effortsByModel, modelNames: Object.fromEntries(models.map(m => [m.id, m.name])), modelNotes: Object.fromEntries(models.filter(m => m.description).map(m => [m.id, m.description!])), ...(!models.length ? { error: "重新授权豆包以读取模型列表" } : {}) };
  }
  if (profile.transport === "doubao-cli" && commandExists(profile.command))
    try {
      const { models, effortsByModel } = await probeDoubaoCli(profile);
      return { at: new Date().toISOString(), agent: "豆包 CLI", models, efforts: [...new Set(Object.values(effortsByModel).flat())], effortsByModel };
    } catch (e) {
      return { at: new Date().toISOString(), agent: "豆包 CLI", models: [], efforts: [], error: (e as Error).message.slice(0, 300) };
    }
  if (profile.transport !== "acp" || !commandExists(profile.command))
    return { at: new Date().toISOString(), agent: profile.command, models: [], efforts: [], error: "命令行后端报不出可选的模型，可以手填" };
  try {
    // A user's own account: in their account folder (the sandbox mounts the folder it starts in writable).
    const cwd = accountOf(profile)?.home ?? scope?.cwd ?? process.cwd();
    const cleanup = app ? await sessionCleanup(app, profile, { cwd, runId: scope?.runId }, e => { if (e.type === "status") console.log(`[omem] ${e.text}`); }) : undefined;
    const r = await runAcp({ ...profile, model: undefined, effort: undefined }, { app, cwd, cleanup, prompt: "", probe: true, signal,
      runId: scope?.runId, ownSandbox: scope?.ownSandbox, workspace: scope?.ownSandbox ? scope.workspace : undefined }, () => {});
    const opts = r.probe?.options ?? [];
    const modelOpt = opts.find((o) => o.id === "model" || o.category === "model");
    const effortOpt = opts.find((o) => o.id !== "model" && (o.category === "thought_level" || /effort|reasoning/i.test(o.id)));
    const by = r.probe?.effortsByModel;
    const union = by ? [...new Set(Object.values(by).flat())] : [];
    const efforts = union.length ? union : (effortOpt?.values ?? []).filter((v): v is string => typeof v === "string");
    return {
      at: new Date().toISOString(),
      agent: r.probe?.agent ?? profile.command,
      models: (modelOpt?.values ?? []).filter((v): v is string => typeof v === "string"),
      efforts,
      ...(by ? { effortsByModel: by } : {}),
      modes: r.probe?.modes ?? [],
      ...(r.probe?.modelNames ? { modelNames: r.probe.modelNames } : {}),
      ...(r.probe?.modelNotes ? { modelNotes: r.probe.modelNotes } : {}),
    };
  } catch (e) {
    return { at: new Date().toISOString(), agent: profile.command, models: [], efforts: [], error: (e as Error).message.slice(0, 300) };
  }
}

/**
 * Detect a backend's models again because a session did not list the one a run asked for, and save what
 * it lists now (saveProbe, which notes renames). A list clearly shorter than the last is the same
 * cut-down catalog the session got, not what the backend has: not saved, null, and the run waits as before.
 * Runs missing a model at the same time share one detection; a saved one is reused for some minutes.
 */
const redetections = new WeakMap<App | ProbeScope, Map<string, { at: number; done: Promise<ProbeInfo | null>; found?: boolean }>>();
const REDETECT_REUSE_MS = 10 * 60_000, REDETECT_RETRY_MS = 60_000;
export async function redetectModels(app: App, profile: AgentProfile, emitSetup: (e: AgentEvent) => void, scope?: ProbeScope): Promise<ProbeInfo | null> {
  if (profile.keyModels || profile.transport !== "acp") return null;
  const userId = accountOf(profile)?.userId;
  const key = `${profile.id}@${userId ?? ""}`;
  const owner = scope ?? app;
  const mine = redetections.get(owner) ?? new Map();
  redetections.set(owner, mine);
  const last = mine.get(key);
  if (last && (last.found === undefined || Date.now() - last.at < (last.found ? REDETECT_REUSE_MS : REDETECT_RETRY_MS))) return last.done;
  emitSetup({ type: "status", text: `${profile.name ?? profile.id} 这次没有列出指定的模型，先重新检测它的模型列表` });
  const entry: { at: number; done: Promise<ProbeInfo | null>; found?: boolean } = { at: Date.now(), done: Promise.resolve(null) };
  entry.done = dbTurn(async (): Promise<ProbeInfo | null> => {
    const { hostAccount } = await import("../../kernel/identity/space-jobs.ts");
    const before = await cachedProbe(app, profile.id, userId);
    const env = { ...profile.env };
    if (scope) delete env.OMEM_TOKEN;
    const probe = await probeProfile({ ...profile, env, model: undefined, effort: undefined }, app, userId ?? (await hostAccount(app)).userId, scope);
    if (probe.error || !probe.models.length) return null;
    if (before && !before.error && probe.models.length < Math.ceil(distinctModels(before) * 0.8)) return null;
    await saveProbe(app, profile.id, probe, userId);
    return cachedProbe(app, profile.id, userId);
  }).catch(() => null).then((p) => { entry.found = !!p; return p; });
  mine.set(key, entry);
  return entry.done;
}

/** How many models a probe lists, counting once a model also listed under its display name (recordModelId adds those). */
function distinctModels(p: ProbeInfo) {
  const names = Object.entries(p.modelNames ?? {}).filter(([id, name]) => !sameModel(id, name)).map(([, name]) => name);
  const kept: string[] = [];
  for (const m of p.models) if (!kept.some((k) => sameModel(k, m)) && !names.some((n) => sameModel(n, m))) kept.push(m);
  return kept.length;
}
