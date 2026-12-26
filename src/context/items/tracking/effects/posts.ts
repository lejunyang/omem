import { seqMap, seqSome } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { privatelyHeld } from "../../../../kernel/identity/visibility/private.ts";
import { workdaysSince } from "../../../../kernel/runs/work-hours.ts";
import { postsSince, type Post } from "../push/posts.ts";
import { SWITCHES } from "../push/schema.ts";
import { answersSince } from "../push/view.ts";
import { ANSWER_DAYS } from "./limits.ts";
import { movesSince } from "./rows.ts";

export type CountedPost = { post: Post; tags: string[] };

/**
 * 一个空间从 `since` 起拟好的每一条后来怎么样了（docs/v2/loops/team-tracking.md 第 14 节）。标记：
 * - `sent`、`dropped` 说了不发、`lapsed` 当天没处理、`failed` 没发成；还在攒着、等着看的不算；
 * - 发了的：`edited` 改过字，`recalled` 被撤回，`disliked` 有负面表情，`heard` 有人回应，`due` 已经看得出有没有人回应。
 * 推进的回应是 2 个工作日内他答了、有人在群里回了，或者那件需求有了新进展；另外两种只数得到有没有人在群里回它。
 */
export async function countPosts(app: App, spaceId: string, since: string, at: Date): Promise<CountedPost[]> {
  const posts = (await postsSince(app, spaceId, since)).filter(p => p.kind !== "hello" && ["sent", "dropped", "lapsed", "failed"].includes(p.state));
  const held = await privatelyHeld(app, "item", posts.flatMap(p => p.items.map(i => i.itemId)));
  const moved = await movesSince(app, spaceId, since), answered = posts.some(p => p.kind === "nudge" && p.state === "sent") ? await answersSince(app, Date.parse(since)) : new Map<string, string>();
  return seqMap(posts.filter(p => !p.items.length || p.items.some(i => !held.has(i.itemId))), async p => {
    if (p.state !== "sent") return { post: p, tags: [p.state] };
    const { reply } = p.outcome, asks = p.kind === "nudge", sent = p.sentAt!;
    const heard = !asks ? !!reply : answered.has(p.id) || !!reply && await workdaysSince(app, sent, reply.at) <= ANSWER_DAYS || await seqSome(p.items, i => moved(i.itemId, sent, ANSWER_DAYS));
    return { post: p, tags: ["sent", ...(p.edited ? ["edited"] : []), ...(p.outcome.recalled ? ["recalled"] : []), ...(p.outcome.disliked ? ["disliked"] : []), ...(heard ? ["heard"] : []), ...(heard || !asks || await workdaysSince(app, sent, at) > ANSWER_DAYS ? ["due"] : [])] };
  });
}
/** 能单独开关的三种，各自的那几条。 */
export const byKind = (posts: CountedPost[]) => SWITCHES.map(kind => ({ kind, posts: posts.filter(p => p.post.kind === kind) }));
