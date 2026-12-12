import { reactive } from "vue";
import { get } from "../../../api";

/**
 * Endpoint IDs (`ep-…`) and the model each one is, from every key's last check: a page that shows a
 * model without a backend's probe at hand still shows a name a person knows.
 */
const state = reactive<{ names: Record<string, string> }>({ names: {} });
let loading: Promise<void> | null = null;

export function loadModelNames(force = false): Promise<void> {
  if (loading && !force) return loading;
  loading = get<{ names: Record<string, string> }>("/api/ai/model-names")
    .then((r) => { state.names = r.names ?? {}; })
    .catch(() => { loading = null; });
  return loading;
}

/** The name to show for a model: the model behind an endpoint ID, else the value itself. */
export function modelLabel(m: string): string;
export function modelLabel(m: string | null | undefined): string | undefined;
export function modelLabel(m: string | null | undefined) {
  if (!m) return m ?? undefined;
  void loadModelNames();
  return state.names[m] ?? m;
}
