import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { json, now } from "../../core/util.ts";
import { extend } from "../../kernel/modules/extension-points.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { watchBatchLimit, watchBatchUsesPrefilter } from "./listen-triage.ts";
import { listenMeetingHead } from "./listen-meetings.ts";
import { listenRunInput, mayListen, memberKnobs, ownWatchRun, requireObservable, teamLookPlan } from "./listen-member.ts";
import { followProblemMessages } from "./listen-problems.ts";
import { prepareWatchBatch, watchDeepLimit, watchRunClaims } from "./watch-trial.ts";
import { adoptChat, chatListened, contextByIdOrName, contextsOfChat, expireContexts, getContext, itemContext, LISTEN_CHANNEL, listContexts, saveContext } from "./listen.ts";

/** 巡检预查也要看持续跟进的活动实例，已经开始收尾的除外。 */
async function watchesAnyChat(app: App, userId: string, chats: string[]) {
  const at = now();
  const contexts = await all<{ chats: string }>(app.db,
    `select chats from listen_contexts where user_id=? and kind in ('place','item') and status='active'
      and (expires_at is null or expires_at>?)`, userId, at);
  if (contexts.some(c => json<string[]>(c.chats, []).some(chat => chats.includes(chat)))) return true;
  return moduleEnabled("situations") && (await all<{ chat_id: string }>(app.db,
    `select s.chat_id from situation_instances s join listen_contexts c on c.id=s.context_id
      where s.user_id=? and s.status='active' and s.closing_run is null and s.chat_id is not null
        and c.user_id=? and c.kind='situation' and c.status='active' and (c.expires_at is null or c.expires_at>?)`,
    userId, userId, at)).some(r => chats.includes(r.chat_id));
}

const watchContexts = {
  ownWatchRun, requireObservable, memberKnobs,
  teamLookPlan, contextsOfChat, listContexts, getContext, contextByIdOrName, itemContext, saveContext, adoptChat,
  followProblemMessages, expireContexts, watchesAnyChat, chatListened, prepareWatchBatch, watchDeepLimit, watchRunClaims, watchBatchLimit,
  contextName: async (app: App, id: string) => (await one<{ name: string }>(app.db, "select name from listen_contexts where id = ?", id))?.name ?? id,
  // 从会话入口加载时，这两个常量要等模块初始化完才能读。
  get channel() { return LISTEN_CHANNEL; },
  get runInput() { return listenRunInput; },
};

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    watchContexts: typeof watchContexts;
    meetingBrief: typeof listenMeetingHead;
  }
}

extend("intake", "watchContexts", watchContexts);
extend("intake", "meetingBrief", listenMeetingHead);
// 成员自己的关注里，有会先预筛、又没单独设过严格程度的，才用得上他的门槛（kernel/asks/plans/thresholds.ts）。
extend("intake", "judgedFor", async (app, userId) => await mayListen(app, userId) && (await listContexts(app, { activeOnly: true, userId }))
  .some((c) => watchBatchUsesPrefilter(app, c) && c.knobs.strictness === undefined) ? ["watch"] : []);
