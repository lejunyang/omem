import { z } from "zod";
import type { MetricWindowResult } from "../../packages/plugin-sdk/server.ts";
const MAX_RESPONSE = 256 * 1024;
const maxSlots = 720;
export const maxMinutes = 60;
const selector = z.strictObject({
  metric: z.string().regex(/^[a-zA-Z_:][a-zA-Z0-9_:]{0,119}$/),
  labels: z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/).refine(k => !k.startsWith("__")),
    z.string().min(1).max(120).regex(/^[^\u0000-\u001f\u007f]+$/u)).refine(labels => Object.keys(labels).length > 0 && Object.keys(labels).length <= 8),
  everySeconds: z.union([z.literal(5), z.literal(10), z.literal(15), z.literal(20), z.literal(30), z.literal(60)]),
  aggregate: z.enum(["min", "max", "mean", "last"]),
});
export const querySchema = selector;
type Query = z.infer<typeof selector>;
const partial = { status: "partial", revision: 0 } as const;
const missing = { status: "missing", revision: 0 } as const;
type Window = { from: string; to: string };
export function queryRequest(q: Query, w: Window) {
  const from = Date.parse(w.from), to = Date.parse(w.to), step = q.everySeconds * 1000;
  const width = to - from;
  if (!(width > 0 && width <= maxMinutes * 60_000 && from % step === 0 && width % step === 0)) return null;
  const labels = Object.keys(q.labels).sort().map(k => `${k}=${JSON.stringify(q.labels[k])}`).join(",");
  // Prometheus range selectors are (time-width,time] with millisecond timestamps. Evaluate one ms
  // before the end to read exactly [from,to), without step evaluation, interpolation, or lookback fill.
  const query = `${q.metric}{${labels}}[${width / 1000}s]`;
  const params = new URLSearchParams({ query, time: new Date(to - 1).toISOString(), timeout: "5s", limit: "2" });
  return { path: "api/v1/query?" + params, from, to, step };
}
const matrix = z.object({
  status: z.literal("success"),
  warnings: z.array(z.string()).max(0).optional(),
  infos: z.array(z.string()).max(0).optional(),
  data: z.object({ resultType: z.literal("matrix"), result: z.array(z.object({
    metric: z.record(z.string(), z.string()),
    values: z.array(z.tuple([z.number().finite(), z.string().max(64)])).max(maxSlots).optional(),
    histograms: z.array(z.unknown()).max(0).optional(),
  })).max(2) }),
});
const decimal = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
export function measurement(payload: unknown, q: Query, w: Window, timing: { from: number; to: number; step: number }): MetricWindowResult {
  const got = matrix.safeParse(payload);
  if (!got.success) return partial;
  const result = got.data.data.result;
  if (!result.length) return missing;
  const series = result[0];
  if (result.length !== 1 || series.metric.__name__ !== q.metric ||
    Object.entries(q.labels).some(([k, v]) => series.metric[k] !== v)) return partial;
  const values = series.values ?? [];
  if (!values.length) return missing;
  const { from, to, step } = timing;
  if (values.length !== (to - from) / step) return partial;
  const points = Array<number>(values.length);
  let lastAt = -Infinity;
  for (const [seconds, value] of values) {
    const time = Math.round(seconds * 1000), n = Number(value);
    const slot = Math.floor((time - from) / step);
    if (time < from || time >= to || points[slot] !== undefined || !decimal.test(value) || !Number.isFinite(n)) return partial;
    points[slot] = n; lastAt = Math.max(time, lastAt);
  }
  const value = q.aggregate === "last" ? points.at(-1)!
    : q.aggregate === "max" ? Math.max(...points) : q.aggregate === "min" ? Math.min(...points)
      : points.reduce((sum, p) => sum + p / points.length, 0);
  if (!Number.isFinite(value)) return partial;
  // A stable complete set of raw scrape slots, NOT proof that every underlying business event exists.
  // Prometheus does not expose a monotonic source revision; do not rewrite a previously sealed window.
  return { status: "complete", revision: 0, coveredFrom: w.from, coveredThrough: w.to, dataAt: new Date(lastAt).toISOString(),
    samples: [{ value, sampleCount: points.length }] };
}
export async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Prometheus 请求失败");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let output = "", size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE) throw new Error("Prometheus 返回过大");
      output += decoder.decode(value, { stream: true });
    }
    return JSON.parse(output + decoder.decode());
  } finally { await reader.cancel().catch(() => undefined); }
}
