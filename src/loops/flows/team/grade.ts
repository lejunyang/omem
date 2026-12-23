import type { App } from "../../../core/app.ts";
import { addItemEvent, getItem, isClosed } from "../../../context/items/store.ts";
import { tierIdOf, tierOf } from "../../../context/items/tracking/classify.ts";
import { trackingOf } from "../../../context/items/tracking/settings.ts";
import { startFlow } from "../engine.ts";
import { advanceNow } from "../engine/advance.ts";
import { host, serial } from "../engine/state.ts";
import { itemFlow } from "../store.ts";
import { applyStages } from "./steps.ts";

/**
 * 事项的级别变了（docs/v2/loops/team-tracking.md 6.2）：在走的流程，没开始的阶段按新级别增减，不换流程；
 * 还没有过流程的，团队开了自动开始就按这一级的流程走，算事项主人开始的。
 */
export async function followTier(app: App, itemId: string) {
  if (itemFlow(app, itemId)) return serial(app, itemId, async () => {
    const f = itemFlow(app, itemId)!, item = getItem(app, itemId);
    if (f.endedAt || !f.changes) return;
    const label = tierOf(app, item)?.label ?? tierIdOf(app, itemId);
    const { gone } = applyStages(app, f, f.changes, host, `这件事是「${label}」，按级别加上这一段`, false);
    if (gone.length) addItemEvent(app, itemId, "stage", `这件事是「${label}」，按级别去掉还没开始的：${gone.map((s) => s.name).join("、")}`, "host");
    await advanceNow(app, itemId, "级别变了");
  });
  const item = getItem(app, itemId), tier = tierOf(app, item);
  if (!tier || isClosed(item.status) || !trackingOf(app, item.spaceId).autoFlow) return;
  try {
    const { flow } = await startFlow(app, itemId, tier.flow, { actor: "host", userId: item.userId });
    addItemEvent(app, itemId, "stage", `这件事是「${tier.label}」，按级别开始了流程「${flow!.name}」`, "host");
  } catch (e) {
    addItemEvent(app, itemId, "stage", `这件事是「${tier.label}」，没能按级别开始流程：${(e as Error).message}`, "host");
    app.emit({ type: "changed", entity: "item", id: itemId, spaceId: item.spaceId });
  }
}
