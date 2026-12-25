/**
 * An account's quota and its models' load as the quota view gives them (src/kernel/agent/accounts/quota.ts `quotaView`;
 * `GET /api/agents/load` quota[], `GET /api/ai/policy` backends[].quota, a member's own account), and the
 * few words the pages say about them (docs/v2/kernel/ai-models.md “软额度与模型负载”). Pure.
 *
 * A soft quota can be used up and still be used, at a lower queue priority. `loadOnly`: the backend reports
 * no quota (TraeX), only the load of its models. Load is
 * per model; a reading older than `loadMaxAgeMinutes` comes with null values and `loadStale`, and is
 * then shown as nothing rather than as an old number.
 */
export type ModelLoad = { model: string; loadPercent: number | null; queueSize: number | null; outQpm: number | null; totalQpm: number | null };
export type QuotaWindowView = { name: string; used: number; model?: string; resetsIn?: string; perDayLeft?: number };
export type QuotaView = {
  source?: string; plan: string | null; readAt: string | null; windows: QuotaWindowView[];
  /** Absent from an older server. */
  soft?: boolean; loadOnly?: boolean; loads?: ModelLoad[]; loadReadAt?: string | null; loadStale?: boolean;
  avoid?: string; error?: string;
};

/** A soft quota with a window used up: still usable, only queued after others. */
export const softSpent = (q: Pick<QuotaView, "soft" | "windows"> | null | undefined) => !!q?.soft && q.windows.some((w) => w.used >= 100);

/** The loads worth a line: a stale reading has none to show. */
export const freshLoads = (q: Pick<QuotaView, "loads" | "loadStale"> | null | undefined): ModelLoad[] => (q && !q.loadStale ? (q.loads ?? []).filter((l) => l.loadPercent !== null || l.queueSize !== null) : []);

/** “负载 33%”, with the queue when there is one (“负载 92% · 排队 40”). */
export function loadText(l: ModelLoad): string {
  const parts = [l.loadPercent !== null ? `负载 ${Math.round(l.loadPercent)}%` : "负载未知"];
  if (l.queueSize) parts.push(`排队 ${l.queueSize}`);
  return parts.join(" · ");
}

/** The full numbers of one model's reading, for the hover. */
export function loadHint(l: ModelLoad): string {
  return [
    l.loadPercent !== null && `负载 ${l.loadPercent}%`,
    l.queueSize !== null && `排队 ${l.queueSize}`,
    l.outQpm !== null && `出 ${l.outQpm} 次/分`,
    l.totalQpm !== null && `总 ${l.totalQpm} 次/分`,
  ].filter(Boolean).join(" · ");
}

/** One model's fresh load (names compared without case), for a badge beside the backend's name. */
export function loadFor(q: QuotaView | null | undefined, model: string | undefined): ModelLoad | null {
  if (!model) return null;
  const m = model.toLowerCase();
  return freshLoads(q).find((l) => l.model.toLowerCase() === m && l.loadPercent !== null) ?? null;
}
