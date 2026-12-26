import { seqFind } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run, setKv } from "../../../../core/db.ts";
import { nameForOthers } from "../../../../core/users.ts";
import { HttpError, json, now } from "../../../../core/util.ts";
import { registerAskHandler, setAskResult, type Ask } from "../../../../kernel/asks/asks.ts";
import { notify } from "../../../../kernel/asks/notify.ts";
import { askToSendDirectly, countFrom, inARow, startOver } from "../../../../kernel/asks/send-ladder.ts";
import { decisionMakers } from "../../../../kernel/identity/decisions.ts";
import { audit, can, isOwner } from "../../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { trackingOf } from "../settings.ts";
import { decidedPosts, type Post } from "./posts.ts";
import type { PostKind } from "./schema.ts";

/**
 * 谁来确认，和“以后直接发”（docs/v2/loops/team-tracking.md 5.5）。同一个空间、同一个群、同一种消息连着原样发了
 * `AFTER` 次，问一次以后要不要直接发，点了才改；之后有人回了负面表情或者撤回过一条，就退回先确认，重新数。
 * 哪几种直接发记在 kv：换一台设备发时从头先确认。
 */
const AFTER = 10, DIRECT_ASK = "tracking-direct";
export const KIND_LABEL: Record<PostKind, string> = { status: "整体状态", change: "重要变化", nudge: "推进", hello: "进群后的第一句" };
type Which = Pick<Post, "spaceId" | "kind" | "chatId">;
const PREFIX = "tracking_direct:";
const idOf = (w: Which) => `${w.spaceId}:${w.kind}:${w.chatId}`;
const keysOf = (w: Which) => ({ asked: `tracking_promote:${idOf(w)}`, reset: `tracking_streak_reset:${idOf(w)}` });
export type Direct = { by: string; at: string; chatName: string | null };

/** 能不能确认这个空间的推送：实例主人一直能；他交给了空间管理者的，有“管理团队跟踪”的人也能。 */
export const mayConfirm = async (app: App, spaceId: string, userId: string) => await isOwner(app, userId) || (await trackingOf(app, spaceId)).push.confirm === "managers" && await can(app, userId, "tracking.manage", spaceId);
/** 发给谁看。交给空间管理者时名单上的人都能答，卡片发给第一位。 */
export async function confirmer(app: App, spaceId: string) {
  const host = (await hostAccount(app)).userId;
  if ((await trackingOf(app, spaceId)).push.confirm === "owner") return { userId: host };
  const decision = { action: "capability", capability: "tracking.manage", spaceId } as const;
  return { userId: await seqFind(await decisionMakers(app, decision), async id => !await isOwner(app, id)) ?? host, decision };
}
/** 卡片发出去以后收回来的，管理者就不能再答。 */
export const guard = async (app: App, ask: Ask, ctx: Record<string, unknown>, by: string) => {
  if (!ask.answerers && by !== ask.userId || !await mayConfirm(app, String(ctx.space), by)) throw new HttpError(403, "这几条不归你确认");
};

export const directOf = async (app: App, w: Which) => json<Direct | null>((await one<{ value: string }>(app.db, "select value from kv where key=?", PREFIX + idOf(w)))?.value, null);
/** 一个空间里直接发的几种，设置页列出来，能改回先确认。 */
export async function directsIn(app: App, spaceId: string) {
  const from = `${PREFIX}${spaceId}:`;
  return (await all<{ key: string; value: string }>(app.db, "select key,value from kv where key>=? and key<? order by key", from, `${PREFIX}${spaceId};`)).map(r => {
    const [kind, ...chat] = r.key.slice(from.length).split(":");
    return { spaceId, kind: kind as PostKind, chatId: chat.join(":"), ...JSON.parse(r.value) as Direct };
  });
}

/** 有人原样发了一条以后：够次数就问一次。 */
export async function suggestDirect(app: App, p: Post) {
  if (await directOf(app, p)) return;
  const which: Which = { spaceId: p.spaceId, kind: p.kind, chatId: p.chatId }, group = p.chatName ? `「${p.chatName}」` : "这个群";
  await askToSendDirectly(app, keysOf(p), AFTER, async () => inARow(await decidedPosts(app, p, await countFrom(app, keysOf(p))), x => x.state === "sent" && !x.edited), async () => ({
    ...await confirmer(app, p.spaceId), runId: null, conversationId: null, allowText: false,
    question: `最近 ${AFTER} 条发到${group}的${KIND_LABEL[p.kind]}，你都没改就发了。以后这种直接发吗？\n\n点“直接发”以后不再先给你看，发过的在“待确认的推送”里都查得到。有人回负面表情，或者撤回过一条，就改回先给你看。`,
    options: [{ label: "以后直接发" }, { label: "还是先给我看", style: "default" }],
    ui: { head: { title: "以后直接发吗", subtitle: `${KIND_LABEL[p.kind]} · ${p.chatName ?? "推送的群"}` } },
    context: { handler: DIRECT_ASK, space: p.spaceId, which, chatName: p.chatName },
  }));
}
registerAskHandler(DIRECT_ASK, async (app, ask, ctx) => {
  if (ask.choice !== 0) return;
  const which = ctx.which as Which, by = ask.answeredBy!;
  await setKv(app.db, PREFIX + idOf(which), JSON.stringify({ by, at: now(), chatName: (ctx.chatName as string | null) ?? null } satisfies Direct));
  await audit(app, by, "tracking.direct", which.chatId, { space: which.spaceId, kind: which.kind, on: true });
  await setAskResult(app, ask.id, "以后这种直接发。要改回来，在团队跟踪的设置里点“改回先确认”");
}, guard);

/** 退回先确认，重新数。`why` 给出时告诉确认的人；自己在设置里改回来的不用说。 */
export async function backToConfirm(app: App, w: Which, by: string, why?: string) {
  await startOver(app, keysOf(w));
  const was = await directOf(app, w);
  if (!was) return;
  await run(app.db, "delete from kv where key=?", PREFIX + idOf(w));
  await audit(app, by, "tracking.direct", w.chatId, { space: w.spaceId, kind: w.kind, on: false, ...(why ? { why } : {}) });
  if (why) await notify(app, {
    userId: was.by, urgency: "later", title: `${KIND_LABEL[w.kind]}改回先给你确认`, link: `#/tracking/${encodeURIComponent(w.spaceId)}?tab=posts`,
    body: `发到${was.chatName ? `「${was.chatName}」` : "群里"}的一条${why}，以后这种先给你看，你点了才发。`,
  });
}
export const directBy = async (app: App, d: Direct) => ({ id: d.by, name: await nameForOthers(app, d.by) });
