import type { App } from "../../core/app.ts";
import { localStamp } from "../../core/util.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";
import type { Metric, MetricChange } from "./metrics.ts";

/**
 * A metric went past its threshold, or came back within it, with a new figure (recordPoints): what the
 * rules are told. `side` and `good` are where it stands past the threshold, or stood before it came back.
 */
export type MetricMove = {
  turn: "crossed" | "back"; metricId: string; name: string; spaceId: string; itemId?: string; runId?: string;
  /** The time of the figure as kept, and as a person reads it. */
  at: string; day: string;
  dims: string; side: "up" | "down"; good: boolean | null; value: number; usual: number; percent: number | null; text: string;
};

declare module "../../kernel/modules/extension-points.ts" {
  /** Whether something was done about it, so that the owner is not told of it a second time. */
  interface ExtensionPoints { metricMoved: (app: App, move: MetricMove) => Promise<boolean> }
}

/** Hand it over and wait. `off`: the change that was past the threshold. */
export async function handMove(app: App, m: Metric, p: { turn: MetricMove["turn"]; at: string; wholeDay: boolean; dims: Record<string, string>; now: MetricChange; off: MetricChange; text: string; itemId?: string; runId: string | null }): Promise<boolean> {
  const move: MetricMove = {
    turn: p.turn, metricId: m.id, name: m.name, spaceId: m.spaceId, ...(p.itemId ? { itemId: p.itemId } : {}), ...(p.runId ? { runId: p.runId } : {}),
    at: p.at, day: p.wholeDay ? p.at.slice(0, 10) : localStamp(p.at, app.config.timezone),
    dims: Object.entries(p.dims).map(([k, v]) => `${k}=${v}`).join(","), side: p.off.value > p.off.base! ? "up" : "down", good: p.off.good,
    value: p.now.value, usual: p.now.base!, percent: p.now.rel === null ? null : Math.round(Math.abs(p.now.rel) * 1000) / 10, text: p.text,
  };
  let taken = false;
  for (const hand of extensions("metricMoved")) try {
    taken = await hand(app, move) || taken;
  } catch (e) {
    console.warn(`[omem] 指标「${m.name}」的变化没有交给规则：${(e as Error).message}`);
  }
  return taken;
}
