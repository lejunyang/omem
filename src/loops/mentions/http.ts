import { dbRead } from "../../core/db.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { App } from "../../core/app.ts";
import { findUser } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { selfMentionSchema } from "../../kernel/config/setting-levels.ts";
import { accountProblem } from "../../context/items/members/member-routine.ts";
import { channelDirectId } from "../../kernel/identity/channel-ids/channel-points.ts";
import { isOwner } from "../../kernel/identity/permissions.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { memberMentions, setMemberMentions } from "../../kernel/runs/mention-settings.ts";

export function registerMentionRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  // 有人找你, listed last on the rules page: the default for messages looking for the owner that no rule took.
  server.get("/api/mentions", async (req) => dbRead(async () => {
    const { mentionUsage } = await import("./mentions.ts");
    const c = app.config.mentions, { userId } = await hostAccount(app);
    // What became of the drafted replies lately, and what the owner did themselves; theirs alone to see.
    const replies = await isOwner(app, who(req)) ? await repliesOf(app, userId) : null;
    return { enabled: c.enabled, p2p: c.p2p, delayMinutes: c.delayMinutes, perDay: c.perDay, today: await mentionUsage(app, userId), replies };
  }));
  // 还是继续拟 from the settings page: drafts again for a kind of chat whose drafts rest (mentions/reply-ladder.ts), one's own.
  server.post("/api/mentions/reply-rest/end", async (req) => {
    const kind = (req.body as { kind?: string } | undefined)?.kind;
    if (kind !== "group" && kind !== "p2p") throw new HttpError(400, "kind 只能是 group 或 p2p");
    return { ended: await (await import("./reply-ladder.ts")).endReplyRest(app, who(req), "lark", kind) };
  });
  // A member's own (docs/v2/loops/mentions.md “每个人自己的”): the owner's are the settings page's.
  server.get("/api/mentions/mine", (req) => dbRead(() => memberView(app, who(req))));
  server.put("/api/mentions/mine", async (req) => {
    const set = selfMentionSchema.safeParse(req.body);
    if (!set.success) throw new HttpError(400, `参数不对：${set.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`);
    await setMemberMentions(app, who(req), set.data);
    return memberView(app, who(req));
  });
}

/** With the kinds of chat whose drafts rest for now, the person having answered those themselves (mentions/reply-ladder.ts). */
async function repliesOf(app: App, userId: string) {
  return { ...await (await import("./reply-learn.ts")).replyStats(app, userId), rests: await (await import("./reply-ladder.ts")).replyRests(app, userId) };
}

/** What a member's page shows: their values, what each falls back to, which are their own, and what does not work for them and why. */
async function memberView(app: App, userId: string) {
  if (await isOwner(app, userId)) throw new HttpError(400, "本人的在 设置 → 代你回复 → 有人找你 里看");
  const { mentionUsage } = await import("./mentions.ts");
  const { allow, perDay } = app.config.mentions.members;
  const { values, defaults, own } = await memberMentions(app, userId);
  return {
    allow, limits: perDay, values, defaults, own: Object.keys(own), today: await mentionUsage(app, userId),
    unavailable: {
      ...(await channelDirectId(app, "lark", userId) ? {} : { lark: "还没有关联飞书账号，机器人认不出 @ 的是你" }),
      ...((await findUser(app, userId))?.settings.larkCapture?.p2p ? {} : { p2p: "你没有打开私聊采集，机器人看不到你的私聊" }),
      read: "机器人看不到你读没读过，已读的消息也会提醒",
      replyP2p: "私聊里机器人不在场，不能替你回；要说的话会写在提醒里",
    },
    // Whether an AI can look into it for them now; without one they still get the short reminder.
    ai: await accountProblem(app, userId),
    replies: await repliesOf(app, userId),
  };
}
