import { computed, ref, watch } from "vue";
import { accessKey, hasCap, moduleOn } from "../../../lib/caps.js";
import { bilingual as t } from "../../../lib/bilingual.js";

type Totals = {
  runs: number; reportedRuns: number;
  inputTokens: number | null; outputTokens: number | null; totalTokens: number | null;
};
export type Usage = {
  scope: "self" | "all"; from: string; to: string; timezone: string; canViewAll: boolean;
  totals: Totals;
  daily: (Totals & { day: string })[];
  models: (Totals & { model: string })[];
  members?: (Totals & { name: string })[];
};
function dateParam(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value) ? value : "";
}

/** Only scope and dates cross the API boundary, including on old report links. */
export function useUsage(route: { query: Record<string, unknown> }, request: (url: string) => Promise<Usage>) {
  const report = ref<Usage>();
  const error = ref("");
  const retry = ref(0);
  const denied = ref(false);
  const canViewAll = computed(() => !!accessKey() && hasCap("insights.all.view") && !denied.value);
  const scope = computed(() => route.query.scope === "all" && canViewAll.value ? "all" : "self");
  const from = computed(() => dateParam(route.query.from));
  const to = computed(() => dateParam(route.query.to));
  watch([scope, from, to, retry, accessKey, () => moduleOn("insights")], async ([requested, start, end], _, onCleanup) => {
    let current = true;
    onCleanup(() => { current = false; });
    report.value = undefined;
    error.value = "";
    if (!accessKey() || !moduleOn("insights")) return;
    if (start && end && start > end) {
      error.value = t("开始日期不能晚于结束日期。", "The start date must be on or before the end date.");
      return;
    }
    const params = new URLSearchParams({ scope: requested });
    if (start) params.set("from", start);
    if (end) params.set("to", end);
    try {
      const r = await request(`/api/insights/usage?${params}`);
      if (!current) return;
      if (requested === "all" && !r.canViewAll) { denied.value = true; return; }
      if (r.scope !== requested) throw new Error(t("返回的统计范围不符。", "Unexpected usage scope."));
      denied.value = !r.canViewAll;
      report.value = r;
    } catch (e) {
      if (!current) return;
      if (requested === "all" && (e as { status?: number }).status === 403) denied.value = true;
      else error.value = (e as Error).message;
    }
  }, { immediate: true });
  return { scope, canViewAll, from, to, report, error, retry };
}
