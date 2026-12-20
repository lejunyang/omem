import { computed, ref, shallowRef, watch } from "vue";
import { get, put } from "../../../api";
import { state } from "../../../store";
import { findSource, modelsFor, sourceOptions, type Catalogue, type MemberSource, type ModelDefault, type Runtime } from "./member-source-options";

const sources = ref<MemberSource[]>([]);
const status = ref<"idle" | "loading" | "ready" | "error">("idle");
const version = ref(0);
let pending: Promise<void> | undefined;
let listRequest = 0;
// Share only concurrent reads; a later visit or explicit refresh rechecks the member's entitlement.
const reads = new Map<string, Promise<Catalogue>>();
export function readCatalogue(sourceId: string, force = false) {
  const previous = reads.get(sourceId);
  if (previous && !force) return previous;
  const req = get<Catalogue>("/api/ai/member-sources/" + encodeURIComponent(sourceId) + "/models")
    .finally(() => { if (reads.get(sourceId) === req) reads.delete(sourceId); });
  reads.set(sourceId, req);
  return req;
}
// Never retain one member's catalogue across sign-in, even while a slow request is in flight.
watch(() => state.me?.id, () => {
  listRequest++; reads.clear(); pending = undefined; sources.value = []; status.value = "idle"; version.value++;
}, { flush: "sync" });
export async function loadSources(force = false) {
  if (!state.me?.id) return;
  if (!force && pending) return pending;
  if (!force && status.value === "ready") return;
  if (force) reads.clear();
  const n = ++listRequest;
  status.value = "loading";
  pending = get<{ sources: MemberSource[] }>("/api/ai/member-sources")
    .then(r => { if (n === listRequest) { sources.value = r.sources; status.value = "ready"; } })
    .catch(() => { if (n === listRequest) status.value = "error"; })
    .finally(() => { if (n === listRequest) pending = undefined; });
  return pending;
}
export function useSources(refreshOnEntry = false) {
  if (refreshOnEntry && status.value === "ready") void loadSources(true);
  watch(() => state.me?.id, id => { if (id) void loadSources(); }, { immediate: true });
  return { sources, status, loadSources };
}
export async function saveSource(source: MemberSource, key: "enabled" | Runtime, value: boolean) {
  const flags = { codex: source.runtimes.codex.enabled, claude: source.runtimes.claude.enabled };
  if (key !== "enabled") flags[key] = value;
  await put("/api/ai/member-sources/" + encodeURIComponent(source.id), { enabled: key === "enabled" ? value : source.enabled, runtimes: flags });
  await loadSources(true);
}
export async function saveSourceDefault(id: string, runtime: Runtime, defaults: ModelDefault | null) {
  const user = state.me?.id;
  const result = await put<{ defaults: ModelDefault | null }>(
    "/api/ai/member-sources/" + encodeURIComponent(id) + "/defaults", { runtime, defaults });
  if (user !== state.me?.id) return;
  const source = sources.value.find(s => s.id === id);
  if (source) source.runtimes[runtime].defaults = result.defaults ?? undefined;
}
export function useSourceModels(backend: () => string | undefined) {
  useSources();
  const binding = computed(() => findSource(sources.value, backend()));
  const catalogue = shallowRef<Catalogue>();
  const phase = ref<"idle" | "loading" | "ready" | "error">("idle");
  const revision = ref(0);
  watch(() => [state.me?.id, binding.value?.source.id, binding.value?.source.enabled, binding.value && binding.value.source.runtimes[binding.value.runtime].enabled, version.value, revision.value, status.value] as const,
    async ([member, id, enabled, runtimeEnabled, , tick, directory], before, cleanup) => {
      let current = true; cleanup(() => { current = false; });
      catalogue.value = undefined; phase.value = "idle";
      if (!member || !id || !enabled || !runtimeEnabled || directory !== "ready") return;
      phase.value = "loading";
      try {
        const next = await readCatalogue(id, !!before && tick !== before[5]);
        if (current) { catalogue.value = next; phase.value = "ready"; }
      } catch { if (current) phase.value = "error"; }
    }, { immediate: true, flush: "sync" });
  const list = computed(() => binding.value ? modelsFor(binding.value, catalogue.value) : []);
  const message = computed(() => {
    if (!binding.value) return "";
    if (!binding.value.source.enabled) return "模型来源未启用";
    if (!binding.value.source.runtimes[binding.value.runtime].enabled) return "此运行方式未启用";
    if (status.value === "error" || phase.value === "error") return "无法读取模型列表，请重试";
    if (phase.value !== "ready") return "正在读取你的模型…";
    if (!catalogue.value?.authenticated) return "请先在账号页连接自己的凭据";
    return list.value.length ? "" : "你的账号在此运行方式下暂无可用模型";
  });
  const needsCredential = computed(() => phase.value === "ready" && catalogue.value?.authenticated === false);
  return { binding, message, needsCredential, list, phase, refresh: () => { if (status.value === "error") void loadSources(true); else revision.value++; }, options: (current: string | undefined, empty: string) => sourceOptions(list.value, current, empty) };
}
