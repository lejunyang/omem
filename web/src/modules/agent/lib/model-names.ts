import { reactive } from "vue";
import { get } from "../../../api";

/**
 * The one way a page shows a model or a backend (src/kernel/agent/ai/model-names.ts on the server):
 * every model ID with a name (endpoint IDs `ep-…`, the numeric IDs a backend's probe named) and every
 * backend's name, loaded once per tab. A response that already carries `modelLabel` is shown as sent.
 */
const state = reactive<{ names: Record<string, string>; backends: Record<string, string> }>({ names: {}, backends: {} });
let loading: Promise<void> | null = null;

export function loadModelNames(force = false): Promise<void> {
  if (loading && !force) return loading;
  loading = get<{ names: Record<string, string>; backends?: Record<string, string> }>("/api/ai/model-names")
    .then((r) => {
      state.names = { ...state.names, ...r.names };
      state.backends = r.backends ?? {};
    })
    .catch(() => { loading = null; });
  return loading;
}

/** Names a probe the page just ran gave (a backend checked again): shown before the table is loaded again. */
export function noteModelNames(names: Record<string, string> | null | undefined) {
  for (const [id, name] of Object.entries(names ?? {})) if (name && name !== id) state.names[id] = name;
}

/** The name to show for a model: the model behind an endpoint ID, the name a probe gave an ID, else the ID itself. */
export function modelLabel(m: string, backend?: string | null): string;
export function modelLabel(m: string | null | undefined, backend?: string | null): string | undefined;
export function modelLabel(m: string | null | undefined, _backend?: string | null) {
  if (!m) return m ?? undefined;
  void loadModelNames();
  return state.names[m] ?? m;
}

/** The name to show for a backend (an agent profile's ID): it says how it runs (“Codex (ACP)”, “Codex (CLI)”). */
export function backendLabel(b: string): string;
export function backendLabel(b: string | null | undefined): string | undefined;
export function backendLabel(b: string | null | undefined) {
  if (!b) return b ?? undefined;
  void loadModelNames();
  return state.backends[b] ?? b;
}

/** One model on one backend, as a filter lists it: `<backend> · <model>`, the run list's filter value. */
export function modelOption(m: string, backend?: string | null) {
  const label = modelLabel(m, backend);
  return backend ? { value: `${backend} · ${m}`, label, backend, backendLabel: backendLabel(backend) } : { value: m, label };
}

type ShownAi = { profile?: string | null; backendLabel?: string | null; model?: string | null; modelLabel?: string | null; modelName?: string | null; effort?: string | null };

/**
 * “后端 · 模型 · 强度” for a recorded or chosen AI, the backend and the model by name (“Codex (CLI) · GPT 6.2 Sol”).
 * The names the server sent win; else this table, then the name a run recorded where it ran (`modelName`), then the ID.
 */
export function aiLine(ai: ShownAi | null | undefined, sep = " · ") {
  if (!ai) return "";
  const known = ai.model ? modelLabel(ai.model, ai.profile) : "";
  const model = ai.modelLabel || (known !== ai.model ? known : ai.modelName || known);
  return [ai.backendLabel || backendLabel(ai.profile), model, ai.effort].filter(Boolean).join(sep);
}
