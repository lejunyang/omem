import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { getRun } from "../agent/run/runs.ts";
import { chatMessagesOf } from "../asks/notify.ts";
import { extensions } from "../modules/extension-points.ts";
import { ruleRunClaims, singleReply } from "./handling.ts";

/** 指定回复或引用时只算那些消息。整批的结论归本轮能答的消息。 */
export function requireReply(app: App, runId: string | null, target: { chatId?: string; replyTo?: string; sourceRefs?: string[] } = {}) {
  if (!runId || !singleReply(app)) return [];
  const r = getRun(app, runId);
  const claims = r.kind === "ask" ? extensions("watchContexts")[0]?.watchRunClaims(app, r, target) ?? [] : ruleRunClaims(app, r);
  if (!claims.some(q => q.lease())) return [];
  const ids = target.replyTo ? [target.replyTo] : chatMessagesOf(app, target.sourceRefs ?? []);
  const named = claims.filter(q => ids.includes(q.messageId));
  const mine = (named.length ? named : claims).filter(q => !q.reclaim());
  if (!mine.length || mine.length < named.length) throw new HttpError(409, "这条消息由别的入口处理");
  return mine;
}
