import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { activeUser, findUser } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { isOwner } from "../../kernel/identity/permissions.ts";
import { runReadScope, runUser } from "../../kernel/identity/run-subjects.ts";
import { requireHostRun } from "../../kernel/identity/space-jobs.ts";
import { extend } from "../../kernel/modules/extension-points.ts";
import type {} from "../../kernel/tools/module-hooks.ts";
import { noteHandling, noteVerdict, noteYield } from "../../kernel/runs/handling.ts";
import { mentionSettings } from "../../kernel/runs/mention-settings.ts";
import { mentionChannel, type MentionInfo } from "./channel.ts";

/**
 * Whom a 有人找你 run is for (docs/v2/loops/mentions.md “每个人自己的”): the owner, as always, or a member who
 * turned it on. A member's is asked again before every step that costs or reaches someone, since they
 * may have turned it off, left the group or lost their account since it was queued.
 */
type About = Pick<MentionInfo, "channel" | "chatId" | "chatKind">;

/** Why nothing more may be done for this member about this chat, or null. */
export async function memberStop(app: App, userId: string, m: About): Promise<string | null> {
  if (!activeUser(await findUser(app, userId))) return "这个账号已经不能用了";
  const settings = await mentionSettings(app, userId);
  if (!settings.enabled) return "“有人找你”没有开着";
  if (m.chatKind === "p2p" && !settings.p2p) return "私聊不算在内";
  return await mentionChannel(m.channel).inChat(app, userId, m.chatId) ? null : "已经不在这个会话里了";
}

/** A 有人找你 run (the triage, or a handling): whom it is for and about which chat; null for any other run. */
export async function mentionRun(app: App, runId: string | null | undefined): Promise<{ userId: string; spaceId: string | null; about: About } | null> {
  const row = runId ? await one<{ kind: string; space_id: string | null; input: string }>(app.db, "select kind, space_id, input from runs where id = ?", runId) : null;
  if (!row) return null;
  const input = JSON.parse(row.input) as About & { mention?: About };
  const about = input.mention ?? (row.kind === "mention" ? input : null);
  return about && { userId: await runUser(app, runId!), spaceId: row.space_id, about };
}

/** Why a member's run, or what it wanted to send, stops here; null to go on, and always for the owner's. */
export async function mentionStop(app: App, runId: string | null | undefined): Promise<string | null> {
  const r = await mentionRun(app, runId);
  if (!r || await isOwner(app, r.userId)) return null;
  if (r.spaceId && !(await runReadScope(app, runId!, [r.spaceId])).length) return "已经不能访问这个空间了";
  return memberStop(app, r.userId, r.about);
}

/** The person a 有人找你 run works for, checked now. The owner's goes through the check every use of this machine's own account goes through. */
export async function requireMentionRun(app: App, runId: string) {
  const r = await mentionRun(app, runId);
  if (!r || await isOwner(app, r.userId)) return requireHostRun(app, runId);
  const why = await mentionStop(app, runId);
  if (why) throw new HttpError(403, `${why}：“有人找你”只为这台机器的主人和自己开着它的成员做`);
  return { userId: r.userId, runSpace: r.spaceId };
}

/** The tools a handling hands in with: the owner's, and a member's in their own handling while it may go on. */
const HAND_IN = ["mention_result", "reply_to_asker"];
extend("mentions", "runToolGrants", async (app, userId, runId, tool) => {
  if (await isOwner(app, userId) || !HAND_IN.includes(tool)) return false;
  return (await mentionRun(app, runId))?.userId === userId && !await mentionStop(app, runId);
});
// What was told but not delivered yet (quiet hours, the day's summary) is held to the same.
extend("mentions", "noticeStop", (app, n) => mentionStop(app, n.runId));

/**
 * The record of who handled a message has one row per message and is the owner's: a member's side is not
 * written there, or it would stand for the owner's and a failed rule would hand the message back wrongly.
 */
export async function ledger(app: App, userId: string) {
  const host = await isOwner(app, userId);
  return {
    handled: async (h: Parameters<typeof noteHandling>[1]) => { if (host) await noteHandling(app, h); },
    yielded: async (y: Parameters<typeof noteYield>[1]) => { if (host) await noteYield(app, y); },
    verdict: async (v: Parameters<typeof noteVerdict>[1]) => { if (host) await noteVerdict(app, v); },
  };
}
