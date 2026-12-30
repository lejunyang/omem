import type { App } from "../../../../core/app.ts";
import { all, one, run } from "../../../../core/db.ts";
import { json, newId, now, zonedParts } from "../../../../core/util.ts";
import { nodeId } from "../../../../kernel/peers/peers.ts";
import type { PostKind } from "./schema.ts";

/** 往群里发的每一条，存在 `team_posts`（kernel/db/migrations/0311.ts）。读写都在这里。 */
export type PostItem = {
  itemId: string;
  /** 这一件在这条里说的那句；推进是问他的话，重要变化是那一行。 */
  text: string;
  /** 说的是哪一次：同一次说过、或者说了不发的，不再提。 */
  key: string;
  /** 推进：找谁，和回答记到哪里要用的几样。 */
  userId?: string; lastProgressAt?: string; title?: string; lineId?: string | null; runId?: string | null;
};
/** 发出去以后：谁在群里回应了、有人回了负面表情、被撤回、更新不了了。 */
export type Outcome = { reply?: { by: string; at: string }; disliked?: string; recalled?: string; stuck?: string };
export type PostState = "gathering" | "held" | "waiting" | "sending" | "sent" | "dropped" | "lapsed" | "failed";
export type Post = {
  id: string; spaceId: string; kind: PostKind; chatId: string; chatName: string | null; day: string; items: PostItem[]; why: string; text: string;
  snapshot: Record<string, unknown>; state: PostState; reason: string | null; node: string; askId: string | null; messageId: string | null;
  /** 谁确认的；没有提问（`askId`）的是直接发的，写的是当初点了“直接发”的人。 */
  decidedBy: string | null; edited: boolean; outcome: Outcome; createdAt: string; decidedAt: string | null; sentAt: string | null;
};
type Row = {
  id: string; space_id: string; kind: PostKind; chat_id: string; chat_name: string | null; day: string; items: string; why: string; text: string; snapshot: string;
  state: PostState; reason: string | null; node: string; ask_id: string | null; message_id: string | null; decided_by: string | null; edited: number; outcome: string;
  created_at: string; decided_at: string | null; sent_at: string | null;
};
const toPost = (r: Row): Post => ({
  id: r.id, spaceId: r.space_id, kind: r.kind, chatId: r.chat_id, chatName: r.chat_name, day: r.day, items: json(r.items, []), why: r.why, text: r.text, snapshot: json(r.snapshot, {}),
  state: r.state, reason: r.reason, node: r.node, askId: r.ask_id, messageId: r.message_id, decidedBy: r.decided_by, edited: !!r.edited, outcome: json(r.outcome, {}),
  createdAt: r.created_at, decidedAt: r.decided_at, sentAt: r.sent_at,
});

export const todayIn = (app: App, at: Date) => zonedParts(at, app.config.timezone).date;

/** 新的一条。`id` 给出时是固定的：两台设备各自拟过的，同步以后还是一条。 */
export async function addPost(app: App, p: Pick<Post, "spaceId" | "kind" | "chatId" | "day" | "text" | "why"> & Partial<Pick<Post, "id" | "chatName" | "items" | "snapshot">> & { state?: "gathering" | "held" }): Promise<Post> {
  const id = p.id ?? newId("tp"), at = now();
  await run(app.db, `insert into team_posts(id,space_id,kind,chat_id,chat_name,day,items,why,text,snapshot,state,node,created_at,updated_at) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, p.spaceId, p.kind, p.chatId, p.chatName ?? null, p.day, JSON.stringify(p.items ?? []), p.why, p.text, JSON.stringify(p.snapshot ?? {}), p.state ?? "held", nodeId(app), at, at);
  return (await getPost(app, id))!;
}
export const getPost = async (app: App, id: string) => { const r = await one<Row>(app.db, "select * from team_posts where id=?", id); return r ? toPost(r) : null; };

/** 改一条；`from` 给出时只在它还是这几种状态时改，改没改到由返回值说。 */
export async function setPost(app: App, id: string, patch: Partial<Omit<Post, "id" | "spaceId" | "kind" | "chatId" | "node" | "createdAt">>, from?: PostState[]): Promise<boolean> {
  const old = await getPost(app, id);
  if (!old || from && !from.includes(old.state)) return false;
  const p = { ...old, ...patch };
  return (await run(app.db, `update team_posts set day=?,chat_name=?,items=?,why=?,text=?,snapshot=?,state=?,reason=?,ask_id=?,message_id=?,decided_by=?,edited=?,outcome=?,decided_at=?,sent_at=?,updated_at=? where id=? and state=?`,
    p.day, p.chatName, JSON.stringify(p.items), p.why, p.text, JSON.stringify(p.snapshot), p.state, p.reason, p.askId, p.messageId, p.decidedBy, Number(p.edited), JSON.stringify(p.outcome), p.decidedAt, p.sentAt, now(), id, old.state)).changes === 1;
}

/** 这台设备提的、还在这一步的；别的设备同步过来的不管。 */
export const mine = async (app: App, state: PostState) => (await all<Row>(app.db, "select * from team_posts where state=? and node=? order by created_at,id", state, nodeId(app))).map(toPost);
/** 一个空间从 `since` 起的，新的在前。 */
export const postsSince = async (app: App, spaceId: string, since: string) => (await all<Row>(app.db, "select * from team_posts where space_id=? and created_at>=? order by created_at desc,id desc", spaceId, since)).map(toPost);
/** 所有空间从 `since` 起的推进。 */
export const nudgesSince = async (app: App, since: string) => (await all<Row>(app.db, "select * from team_posts where kind='nudge' and created_at>=? order by created_at desc", since)).map(toPost);
/** 一个群这一天的。 */
export const postsOfDay = async (app: App, chatId: string, day: string) => (await all<Row>(app.db, "select * from team_posts where chat_id=? and day=? order by created_at desc", chatId, day)).map(toPost);
/** 同一个空间、同一个群、同一种，答过的，新的在前。 */
export const decidedPosts = async (app: App, p: Pick<Post, "spaceId" | "kind" | "chatId">, since: string) => (await all<Row>(app.db, `select * from team_posts where space_id=? and kind=? and chat_id=? and ask_id is not null
  and state in ('sent','dropped') and decided_at>? order by decided_at desc,id desc limit 100`, p.spaceId, p.kind, p.chatId, since)).map(toPost);
/** 这一条消息（或者它回复的那条）是不是这里发的。 */
export const postByMessage = async (app: App, messageId: string, or = messageId) => {
  const r = await one<Row>(app.db, "select * from team_posts where message_id in (?,?) limit 1", messageId, or);
  return r ? toPost(r) : null;
};
/** 有没有发过什么：没有的话群里的每条消息都不用来对。 */
export const anySent = async (app: App) => !!await one(app.db, "select 1 from team_posts where state='sent' limit 1");
