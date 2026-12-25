import { computed, inject, onBeforeUnmount, provide, ref, watch, type InjectionKey, type Ref } from "vue";
import { ownerCalled } from "../../../lib/owner-name";
import { get, put } from "../../../api";
import { state, toast } from "../../../store";
import { accessKey, setSettingsSections, settingsSections } from "../../../lib/caps";
import { saveRefusal, type SettingsSections } from "./settings-access";
import { network } from "../../agent/lib/network-status";
import { detectProbe, probes as shared, reportsModels, seedProbe, type Probe } from "../../agent/lib/probes";
import { readCatalogue, useSources } from "../../agent/lib/member-sources";
import { findSource, modelsFor, runtimes, sourceOptions, type Catalogue } from "../../agent/lib/member-source-options";
import { modelLabel } from "../../agent/lib/model-names";

/**
 * What the settings tabs share (views/Settings.vue provides it, each tab in views/settings/ injects it):
 * the configuration as the server returned it, the installed backends, and one way to save a part of
 * the configuration (`PUT /api/settings`, which says when a change needs a restart).
 */
export type Profile = { id: string; name?: string; transport: string; command: string; args: string[]; model?: string; effort?: string; installed: boolean; install?: string; installable?: boolean; networkReason?: string | null; peer?: unknown; source?: string; pluginBackend?: { memberModelSource?: string; plugin: string; name: string; available: boolean; reason?: string };
  /** `false` for someone who may only look: `probe` is the cached result, and the backend is never asked. */
  canProbe?: boolean; probe?: Probe | null };
/** A plugin's backend the configuration still names after the plugin went (`unavailableBackends`). */
export type UnavailableBackend = { id: string; name?: string; pluginBackend: { memberModelSource?: string; plugin?: string; name: string; reason?: string } };
export type ModelSource = { via: "local" | "osdk" | "hub"; path?: string; syncing?: boolean; error?: string; osdk: boolean; known: boolean; cached?: boolean; size?: string };
/** `rerank` of `GET /api/settings` (src/context/search/rerank.ts `rerankStatus`); for a cloud API `state` and `error` are its last call's. */
export type RerankStatus = { enabled: boolean; model: string | null; state: "idle" | "loading" | "ready" | "failed"; error: string; calls: number; timeouts: number; cut?: number; lastMs: number; passive?: { turns: number; partial: number; missed: number }; processes?: { loaded: number; rssMb: number | null }; source?: ModelSource | null; provider?: string | null; kind?: string; lastError?: string | null };

/** What `PUT /api/settings` answers: the configuration, what waits for a restart, a warning about the routing guidance. */
export type SaveResult = { config: any; restart?: string[]; guidanceWarning?: string };

export type SettingsCtx = {
  config: Ref<any>;
  profiles: Ref<Profile[]>;
  unavailableBackends: Ref<UnavailableBackend[]>;
  home: Ref<string>;
  rerank: Ref<RerankStatus | null>;
  embeddingSource: Ref<ModelSource | null>;
  load: () => Promise<void>;
  /** Who may see and change what here (`GET /api/settings/sections`), handed on to lib/caps.ts. */
  loadSections: () => Promise<void>;
  /** The owner's display name, for “只有 ×× 能改” (`ownerName` in `/api/me`, lib/owner-name.ts). */
  ownerName: Readonly<Ref<string>>;
  /** The server's answer (null when refused, already said in a toast): `guidanceWarning` and the like ride on it. */
  saveConfig: (partial: Record<string, unknown>, note?: string) => Promise<SaveResult | null>;
};

const KEY: InjectionKey<SettingsCtx> = Symbol("settings");

export function provideSettings(): SettingsCtx {
  const config = ref<any>(null);
  const profiles = ref<Profile[]>([]);
  const unavailableBackends = ref<UnavailableBackend[]>([]);
  const home = ref("");
  const rerank = ref<RerankStatus | null>(null);
  const embeddingSource = ref<ModelSource | null>(null);
  const ownerName = computed(() => ownerCalled(state.me));
  let generation = 0;
  onBeforeUnmount(() => { ++generation; });
  watch(accessKey, () => {
    ++generation;
    config.value = rerank.value = embeddingSource.value = null;
    profiles.value = [];
    unavailableBackends.value = [];
    home.value = "";
  }, { flush: "sync" });
  async function loadSections() {
    const n = generation, viewer = accessKey();
    // The areas could not be read: the page falls back to the old permissions (lib/caps.ts).
    const sections = await get<SettingsSections>("/api/settings/sections").catch(() => null);
    if (n === generation && viewer === accessKey()) setSettingsSections(sections);
  }
  async function load() {
    const n = generation;
    // Someone else gets only the areas they may see: the parts left out stay missing.
    const s = await get<{ config: any; agents?: Profile[]; unavailableBackends?: UnavailableBackend[]; home?: string; rerank?: RerankStatus; embeddingSource?: ModelSource | null }>("/api/settings");
    if (n !== generation) return;
    embeddingSource.value = s.embeddingSource ?? null;
    config.value = s.config;
    rerank.value = s.rerank ?? null;
    profiles.value = s.agents ?? [];
    unavailableBackends.value = s.unavailableBackends ?? [];
    home.value = s.home ?? "";
    network.policies = s.config.agents?.networkPolicies ?? [];
  }
  async function saveConfig(partial: Record<string, unknown>, note = "已保存") {
    const n = generation;
    try {
      const r = await put<SaveResult>("/api/settings", partial);
      if (n !== generation) return null;
      config.value = r.config;
      if (r.restart?.length) toast(`${note}。${r.restart.join("、")}要重启服务后才生效（omem service restart）`, "info");
      else toast(note, "ok");
      return r;
    } catch (e) {
      if (n !== generation) return null;
      toast(saveRefusal((e as Error).message, settingsSections(), ownerName.value), "error");
      return null;
    }
  }
  const ctx = { config, profiles, unavailableBackends, home, rerank, embeddingSource, load, loadSections, ownerName, saveConfig };
  provide(KEY, ctx);
  return ctx;
}

/** The same, or null outside the settings page (a card shown on the account page too). */
export const settingsContext = (): SettingsCtx | null => inject(KEY, null);

export function useSettings(): SettingsCtx {
  const ctx = inject(KEY);
  if (!ctx) throw new Error("settings context missing");
  return ctx;
}

type ProbeData = { agent: string; models: string[]; efforts: string[]; effortsByModel?: Record<string, string[]>; modelNames?: Record<string, string>; error?: string; at?: string };

/** The installed backends and what each offers (models, effort levels): the pickers of several tabs use them. */
export function useBackends(profiles: Ref<Profile[]>) {
  const installedProfiles = computed(() => profiles.value.filter((p) => p.installed));
  const { sources, status } = useSources();
  const scoped = (id?: string) => !!profiles.value.find(p => p.id === id)?.pluginBackend?.memberModelSource || !!findSource(sources.value, id);
  // Share the personal catalogue with the model pickers. Missing means loading, null means failed.
  const catalogues = ref<Record<string, Catalogue | null>>({});
  const memberBackends = computed(() => sources.value.flatMap(source => source.enabled
    ? runtimes.filter(runtime => source.runtimes[runtime].enabled).map(runtime => {
        const id = source.runtimes[runtime].backend;
        return { id, binding: { source, runtime }, profile: profiles.value.find(p => p.id === id),
          catalogue: status.value === "error" ? null : catalogues.value[source.id] };
      })
    : []));
  const active = computed(() => sources.value.filter(s => s.enabled && Object.values(s.runtimes).some(r => r.enabled && installedProfiles.value.some(p => p.id === r.backend))));
  watch(() => [state.me?.id, status.value, active.value] as const, async ([user, ready, list], _, cleanup) => {
    let current = true; cleanup(() => { current = false; }); catalogues.value = {};
    if (!user || ready !== "ready") return;
    await Promise.all(list.map(async s => {
      try { const result = await readCatalogue(s.id);
        if (current) catalogues.value[s.id] = result;
      } catch { if (current) catalogues.value[s.id] = null; }
    }));
  }, { immediate: true, flush: "sync" });
  const profileOptions = computed(() => installedProfiles.value.map((p) => ({ value: p.id, label: p.name ?? p.id, hint: p.networkReason ?? p.id })));
  // Shared with the profile forms (lib/probes.ts): a backend is asked once per tab unless refreshed.
  const probes = computed(() => {
    const out: Record<string, { loading?: boolean; error?: string; data?: ProbeData }> = {};
    for (const id of new Set([...Object.keys(shared.data), ...Object.keys(shared.pending)])) {
      const d = shared.data[id] as ProbeData | undefined;
      out[id] = { loading: !!shared.pending[id], ...(d?.error ? { error: d.error } : d ? { data: d } : {}) };
    }
    return out;
  });
  /** Effort levels for a model on a backend: per model when the probe knows them, else all levels. */
  function effortsOf(profileId: string | undefined, model?: string | null): string[] {
    const d = probes.value[profileId ?? ""]?.data;
    if (scoped(profileId) || !d) return [];
    if (d.effortsByModel && model && model in d.effortsByModel) return d.effortsByModel[model];
    return d.efforts;
  }
  function modelOptionsFor(profileId: string | undefined, key: "model" | "effort", current?: string, model?: string) {
    if (scoped(profileId) && key === "model") {
      const binding = findSource(sources.value, profileId);
      return sourceOptions(binding ? modelsFor(binding, catalogues.value[binding.source.id] ?? undefined) : [], current, "跟随默认");
    }
    const offered = (key === "model" ? probes.value[profileId ?? ""]?.data?.models : effortsOf(profileId, model ?? profiles.value.find((x) => x.id === profileId)?.model)) ?? [];
    const list = current && !offered.includes(current) ? [current, ...offered] : offered;
    return [{ value: "", label: "跟随默认" }, ...list.map((v) => ({ value: v, label: key === "model" ? modelLabel(v, profileId) : v }))];
  }
  /** Backends that can report their models and effort levels. */
  const probeable = (p: Profile) => !scoped(p.id) && reportsModels(p.transport);
  /**
   * Read cached probes (or probe once) for every installed ACP agent so the dropdowns can fill. Someone
   * who may only look gets the cached results with the list (`canProbe: false`): nothing is asked.
   */
  async function loadProbes() {
    for (const p of installedProfiles.value) if (!scoped(p.id) && p.canProbe === false) seedProbe(p.id, p.probe);
    await Promise.all(installedProfiles.value.filter((p) => p.canProbe !== false && probeable(p) && !probes.value[p.id]).map((p) => detectProbe(p.id, false)));
  }
  return { installedProfiles, memberBackends, profileOptions, probes, scoped, effortsOf, modelOptionsFor, loadProbes };
}

/** A whole number typed into an input, held between `min` and `max`; `fallback` when it is not a number. */
export function intIn(e: Event, min: number, max: number, fallback: number) {
  const n = Number((e.target as HTMLInputElement).value);
  return Number.isFinite(n) && (e.target as HTMLInputElement).value.trim() !== "" ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}
