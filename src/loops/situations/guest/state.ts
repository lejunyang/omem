import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";

type Person = { id: string; name: string; ids: string[]; member: boolean };
/** 还没答的发言：从什么时候开始、最后一条是什么时候、说了什么。`now`：点名问了机器人，不再等。 */
export type Pending = { since: string; last: string; messageId: string; said: string[]; now?: boolean; /** 没答成再试的那次：查到的数据上次已经发过。 */ told?: true };
/** wait：还没答过；answered：访客档案答过了，等新的关键信息；taken：成员接手，主助手跟着。 */
export type GuestStage = {
  stage: "wait" | "answered" | "taken";
  starter?: Person;
  pending?: Pending;
  /** 正在答的那一轮和它答的是哪些话；没答成时放回 pending 再试一次。 */
  run?: { id: string; asked: Pending; /** 先查到的数据已经发过了。 */ told?: true };
  /** 答过的各轮，新的在后。 */
  runs: string[];
  /** 最近一次发出去（或记下来）的答复，和它依据的最后一条消息的时间。 */
  answer?: string;
  until?: string;
  failed?: number;
  /** 第一次答还没写完就被拉进来的成员：答完就交接。 */
  joined?: string;
  taken?: { by: string; how: "joined" | "spoke"; at: string };
};

export async function guestStage(app: App, instanceId: string): Promise<GuestStage | null> {
  const row = await one<{ guest: string | null }>(app.db, "select guest from situation_instances where id=?", instanceId);
  return row?.guest ? JSON.parse(row.guest) as GuestStage : null;
}
export async function saveGuestStage(app: App, instanceId: string, s: GuestStage) {
  await run(app.db, "update situation_instances set guest=? where id=?", JSON.stringify(s), instanceId);
}
/** 这一次还在由访客档案答，主助手先不出面。 */
export async function guestAnswering(app: App, instanceId: string) {
  const s = await guestStage(app, instanceId);
  return !!s && s.stage !== "taken";
}
