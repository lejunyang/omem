import { seqFilter, seqSome } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { getRun } from "../agent/run/runs.ts";
import { chatMessagesOf } from "../asks/notify.ts";
import { extensions } from "../modules/extension-points.ts";
import { ruleRunClaims, singleReply } from "./handling.ts";

/** 指定回复或引用时只算那些消息。整批的结论归本轮能答的消息。 */
export async function requireReply(app: App, runId: string | null, target: { chatId?: string; replyTo?: string; sourceRefs?: string[] } = {}) {
  if (!runId || !singleReply(app)) return [];
  const r = await getRun(app, runId);
  const claims = r.kind === "ask" ? await extensions("watchContexts")[0]?.watchRunClaims(app, r, target) ?? [] : await ruleRunClaims(app, r);
  if (!await seqSome(claims, q => q.lease())) return [];
  const ids = target.replyTo ? [target.replyTo] : await chatMessagesOf(app, target.sourceRefs ?? []);
  const named = claims.filter(q => ids.includes(q.messageId));
  const mine = await seqFilter(named.length ? named : claims, async q => !await q.reclaim());
  if (!mine.length || mine.length < named.length) throw new HttpError(409, "这条消息由别的入口处理");
  return mine;
}
