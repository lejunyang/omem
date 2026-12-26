import { seqFlatMap } from "../../../../core/seq.ts";
import { dbTurn } from "../../../../core/db.ts";
import type { App } from "../../../../core/app.ts";
import { listSpaces } from "../../../../core/spaces.ts";
import { channelOf } from "../../../../kernel/channels/registry.ts";
import { talkingHours } from "../../members/ask-people.ts";
import { lapseUnanswered } from "../../members/unanswered.ts";
import { CHANNEL } from "../report-chats.ts";
import { trackingOf } from "../settings.ts";
import { changesDue, noteFinished } from "./changes.ts";
import { lapseWaiting, present } from "./confirm.ts";
import { hereSince } from "./here.ts";
import { nudgesDue } from "./nudge.ts";
import { statusChanged, statusDue } from "./status.ts";

const active = new WeakMap<App, Promise<void>>();
/**
 * 定时 tracking-push（../module.ts）：每 5 分钟一轮，紧跟着读单子和算提醒的那一轮。先收拾没人处理的，再看各空间今天该说
 * 什么，最后合成给人看的卡。没到钟点、不是工作日的只记下变化，不拟也不发。
 */
export function pushRound(app: App, at = new Date()): Promise<void> {
  const running = active.get(app);
  if (running) return running;
  const p = dbTurn(async () => {
    if (!channelOf(app, CHANNEL)) return;
    await lapseWaiting(app, at);
    const spaces = await seqFlatMap(await listSpaces(app), async s => { const { push } = await trackingOf(app, s.id), here = await hereSince(app, s.id); return Object.keys(here).length ? [{ id: s.id, push, here }] : []; });
    for (const s of spaces) if (s.push.change.on) await noteFinished(app, s.id, at);
    if (!await talkingHours(app, at)) return;
    if (spaces.some(s => s.push.nudge.on && s.here.nudge)) await lapseUnanswered(app, at.getTime());
    for (const s of spaces) {
      const one = async (what: string, work: () => Promise<void>) => work().catch(e => console.warn(`[omem] 空间 ${s.id} 的${what}这一轮没做成：${(e as Error).message}`));
      if (s.push.status.on && s.here.status) await one("整体状态", async () => { await statusDue(app, s.id, at); await statusChanged(app, s.id, at); });
      if (s.push.nudge.on && s.here.nudge) await one("推进", () => nudgesDue(app, s.id, at));
    }
    await changesDue(app, at);
    await present(app, at);
  }).finally(() => { if (active.get(app) === p) active.delete(app); });
  active.set(app, p);
  return p;
}
