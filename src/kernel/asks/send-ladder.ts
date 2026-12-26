import type { App } from "../../core/app.ts";
import { one, setKv } from "../../core/db.ts";
import { now } from "../../core/util.ts";
import { createAsk, type Ask } from "./asks.ts";

/**
 * “先给人看，连着原样发了几次以后问一次要不要直接发，有人不满意就退回来重新数”：有人找你的回复（loops/mentions/reply-ladder.ts）
 * 和团队跟踪的推送（context/items/tracking/push/）用同一套数法。这里只管从什么时候数起、数到几、隔多久能再问；
 * 直接发这一档存在哪、谁能改、怎么退，由各自定。
 */
export type LadderKeys = { /** kv：上次问的时间。 */ asked: string; /** kv：从什么时候重新数。 */ reset: string };

/** 只看最近这么久的；问过一次以后这么久不再问。 */
const WINDOW_DAYS = 60, ASK_AGAIN_DAYS = 30, DAY = 86_400_000;
const kv = async (app: App, key: string) => (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value;

export async function countFrom(app: App, keys: Pick<LadderKeys, "reset">) {
  const window = new Date(Date.now() - WINDOW_DAYS * DAY).toISOString(), reset = await kv(app, keys.reset);
  return reset && reset > window ? reset : window;
}
export const startOver = (app: App, keys: Pick<LadderKeys, "reset">, at = now()) => setKv(app.db, keys.reset, at);

/** 从最近一次往回数，连着几次都算数；新的在前。 */
export function inARow<T>(latestFirst: readonly T[], counts: (x: T) => boolean) {
  const end = latestFirst.findIndex(x => !counts(x));
  return end < 0 ? latestFirst.length : end;
}

/** 够 `after` 次了、近一个月没问过，就问一次；`after` 是 0 的从不问。 */
export async function askToSendDirectly(app: App, keys: LadderKeys, after: number, streak: () => number | Promise<number>, ask: () => Parameters<typeof createAsk>[1] | Promise<Parameters<typeof createAsk>[1]>): Promise<Ask | null> {
  if (!after || await streak() < after) return null;
  const last = Date.parse(await kv(app, keys.asked) ?? "");
  if (Number.isFinite(last) && Date.now() - last < ASK_AGAIN_DAYS * DAY) return null;
  await setKv(app.db, keys.asked, now());
  return createAsk(app, await ask());
}
