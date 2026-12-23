import type { App } from "../../../../core/app.ts";
import { one, setKv } from "../../../../core/db.ts";
import { json, now } from "../../../../core/util.ts";
import { nodeId } from "../../../../kernel/peers/peers.ts";
import { SWITCHES, type Push, type Switch } from "./schema.ts";

/**
 * 推送由哪台设备发。空间设置会随设备同步过去，发消息只能由一台做：在哪台上打开的，就由那台发，和新拉来的定时任务要在
 * 本机启用才跑是一个道理。这里记本机打开的是哪几种、什么时候打开的，存 kv，不随设备走。
 */
const key = (spaceId: string) => `tracking_push_here:${spaceId}`;
type Here = Partial<Record<Switch, string>>;
/** 本机从什么时候开始发这几种；没有的由别的设备发，或者没打开。 */
export const hereSince = (app: App, spaceId: string) => json<Here>(one<{ value: string }>(app.db, "select value from kv where key=?", key(spaceId))?.value, {});
export const nodeHere = nodeId;

/** 刚打开的记到本机，关掉的去掉。 */
export function noteSwitches(app: App, spaceId: string, before: Push, after: Push) {
  const changed = SWITCHES.filter(k => before[k].on !== after[k].on);
  if (!changed.length) return;
  const here = hereSince(app, spaceId), at = now();
  for (const k of changed) if (after[k].on) here[k] = at; else delete here[k];
  setKv(app.db, key(spaceId), JSON.stringify(here));
}
/** 开着的几种改由这台发。原来那台要在它自己那里关掉。 */
export function sendFromHere(app: App, spaceId: string, push: Push) {
  const here = hereSince(app, spaceId), at = now();
  for (const k of SWITCHES) if (push[k].on) here[k] ??= at;
  setKv(app.db, key(spaceId), JSON.stringify(here));
}
