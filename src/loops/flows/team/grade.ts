import type { App } from "../../../core/app.ts";
import { addItemEvent, getItem } from "../../../context/items/store.ts";
import { tierIdOf, tierOf } from "../../../context/items/tracking/classify.ts";
import { advanceNow } from "../engine/advance.ts";
import { host, serial } from "../engine/state.ts";
import { itemFlow } from "../store.ts";
import { startByTier } from "./start-asks.ts";
import { applyStages } from "./steps.ts";

/**
 * 事项的级别变了（docs/v2/loops/team-tracking.md 6.2）：在走的流程，没开始的阶段按新级别增减，不换流程；
 * 还没有过流程的，团队开了自动开始就按这一级的流程走，算事项主人开始的，他没同意过的先问他（start-asks.ts）。
 */
export async function followTier(app: App, itemId: string) {
  if (await itemFlow(app, itemId)) return serial(app, itemId, async () => {
    const f = (await itemFlow(app, itemId))!, item = await getItem(app, itemId);
    if (f.endedAt || !f.changes) return;
    const label = (await tierOf(app, item))?.label ?? await tierIdOf(app, itemId);
    const { gone } = await applyStages(app, f, f.changes, host, `这件事是「${label}」，按级别加上这一段`, false);
    if (gone.length) await addItemEvent(app, itemId, "stage", `这件事是「${label}」，按级别去掉还没开始的：${gone.map((s) => s.name).join("、")}`, "host");
    await advanceNow(app, itemId, "级别变了");
  });
  await startByTier(app, itemId);
}
