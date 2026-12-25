import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import type { Notification } from "../../kernel/asks/notify.ts";
import { json, webLink } from "../../core/util.ts";
import { runUser } from "../../kernel/identity/run-subjects.ts";
import type { MentionInfo } from "./channel.ts";
import { mentionChannel, mentionChannels } from "./channel.ts";
import { citationUrl, prefetchLarkPositions } from "../../kernel/channels/citations.ts";

/**
 * Where a 有人找你 reminder leads (docs/v2/loops/mentions.md “提醒的样子”): the message itself (in Feishu,
 * the chat at that message) and — when the assistant looked into it — what it found. The channel draws
 * the reminder's card with the two as buttons (MentionChannel.reminderCard); a reminder with a reply to
 * send or a decision to make has its own card and carries the same two as a line of links.
 */

type RunRow = { id: string; kind: string; input: string };

/** The citation of the message a run is about: a mention run's newest message, a handling's or a fast look's `mention`. */
async function originRef(app: App, r: RunRow): Promise<string | null> {
  const input = json<{ channel?: string; messageIds?: string[]; mention?: MentionInfo }>(r.input, {});
  if (input.mention) return input.mention.refs?.at(-1) ?? null;
  if (r.kind !== "mention" || !input.messageIds?.length) return null;
  try {
    return (await mentionChannel(input.channel).messages(app, await runUser(app, r.id), input.messageIds)).at(-1)?.ref ?? null;
  } catch {
    return null;
  }
}

export type MentionLinks = {
  /** The message itself, where its channel opens it (Feishu: the chat at that message); null when it has no such address. */
  origin: string | null;
  /** What the assistant looked up (the run's page), when it looked and the web address is set. */
  background: string | null;
  ref: string | null;
};

/** Where a 有人找你 run's reminder leads; null for any other run. */
export async function mentionLinks(app: App, runId: string | null | undefined): Promise<MentionLinks | null> {
  if (!runId) return null;
  const r = await one<RunRow>(app.db, "select id, kind, input from runs where id = ?", runId);
  if (!r) return null;
  // A handling or a fast look carries `mention` (who looks for the owner, in which chat); the triage run is of kind mention.
  const about = r.kind === "mention" || (r.input.includes('"mention"') && Array.isArray(json<{ mention?: { messageIds?: unknown } }>(r.input, {}).mention?.messageIds));
  if (!about) return null;
  const ref = await originRef(app, r);
  const page = r.kind === "mention" ? "" : webLink(app, `#/runs/${runId}`);
  return { ref, origin: ref ? await citationUrl(app, ref) : null, background: /^https?:/.test(page) ? page : null };
}

export const ORIGIN_TEXT = "打开原消息";
export const BACKGROUND_TEXT = "看助手查到的";

/** The two as a line of links, for a card whose buttons answer something. */
export function mentionLinkList(l: MentionLinks | null): { text: string; url: string }[] {
  return [...(l?.origin ? [{ text: ORIGIN_TEXT, url: l.origin }] : []), ...(l?.background ? [{ text: BACKGROUND_TEXT, url: l.background }] : [])];
}

/** Before a card is built: the cited message's place in its chat, when it was kept without one (one read-only call). */
export async function prepareMentionOrigin(app: App, runId: string | null | undefined) {
  const ref = (await mentionLinks(app, runId))?.ref;
  if (ref) await prefetchLarkPositions(app, [`[${ORIGIN_TEXT}](${ref})`]).catch(() => {});
}

/** A reminder's card, drawn by the channel the message came from; null when the notification is not a 有人找你 one. */
export async function mentionNotificationCard(app: App, n: Notification, images: unknown[] = []): Promise<Record<string, unknown> | null> {
  const l = await mentionLinks(app, n.runId);
  if (!l || !n.runId) return null;
  const input = json<{ channel?: string; mention?: { channel?: string } }>((await one<{ input: string }>(app.db, "select input from runs where id = ?", n.runId))?.input ?? "{}", {});
  // The channel is not here (its module is off): no card of its own.
  const channel = mentionChannels().find((c) => c.id === (input.mention?.channel ?? input.channel ?? "lark"));
  const links = mentionLinkList(l).map((x) => ({ ...x, origin: x.text === ORIGIN_TEXT }));
  return await channel?.reminderCard?.(app, n, links, images) ?? null;
}
