import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import type { Notification } from "../../kernel/asks/notify.ts";
import { json, webLink } from "../../core/util.ts";
import type { MentionInfo } from "./channel.ts";
import { mentionChannel } from "./channel.ts";
import { citationUrl, prefetchLarkPositions, resolveCitationsSync } from "../../kernel/channels/citations.ts";
import { buildCard, type CardBlock, type CardButton } from "../../adapters/channels/lark/messages/lark-send.ts";

/**
 * The Feishu card of a 有人找你 reminder (docs/v2/loops/mentions.md “提醒的样子”): what the reminder says,
 * then a button that opens the message itself in Feishu (the chat at that message), and — when the
 * assistant looked into it — one for what it found. A reminder with a reply to send or a decision to
 * make has its own card (mention-reply.ts, lark-asks.ts) and carries the same two as a line of links.
 */

type RunRow = { kind: string; input: string };

/** The citation of the message a run is about: a mention run's newest message, a handling's or a fast look's `mention`. */
function originRef(app: App, r: RunRow): string | null {
  const input = json<{ channel?: string; messageIds?: string[]; mention?: MentionInfo }>(r.input, {});
  if (input.mention) return input.mention.refs?.at(-1) ?? null;
  if (r.kind !== "mention" || !input.messageIds?.length) return null;
  try {
    return mentionChannel(input.channel).messages(app, input.messageIds).at(-1)?.ref ?? null;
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
export function mentionLinks(app: App, runId: string | null | undefined): MentionLinks | null {
  if (!runId) return null;
  const r = one<RunRow>(app.db, "select kind, input from runs where id = ?", runId);
  if (!r) return null;
  // A handling or a fast look carries `mention` (who looks for the owner, in which chat); the triage run is of kind mention.
  const about = r.kind === "mention" || (r.input.includes('"mention"') && Array.isArray(json<{ mention?: { messageIds?: unknown } }>(r.input, {}).mention?.messageIds));
  if (!about) return null;
  const ref = originRef(app, r);
  const page = r.kind === "mention" ? "" : webLink(app, `#/runs/${runId}`);
  return { ref, origin: ref ? citationUrl(app, ref) : null, background: /^https?:/.test(page) ? page : null };
}

export const ORIGIN_TEXT = "打开原消息";
export const BACKGROUND_TEXT = "看助手查到的";

/** The two as a line of links, for a card whose buttons answer something. */
export function mentionLinkList(l: MentionLinks | null): { text: string; url: string }[] {
  return [...(l?.origin ? [{ text: ORIGIN_TEXT, url: l.origin }] : []), ...(l?.background ? [{ text: BACKGROUND_TEXT, url: l.background }] : [])];
}

/** The line of links as a card block; none when there is nothing to open. */
export function mentionLinkBlock(l: MentionLinks | null): CardBlock[] {
  const links = mentionLinkList(l);
  return links.length ? [{ element: { tag: "markdown", content: links.map((x) => `[${x.text} →](${x.url})`).join("　　"), text_size: "notation" } }] : [];
}

/** Before a card is built: the cited message's place in its chat, when it was kept without one (one read-only call). */
export async function prepareMentionOrigin(app: App, runId: string | null | undefined) {
  const ref = mentionLinks(app, runId)?.ref;
  if (ref) await prefetchLarkPositions(app, [`[${ORIGIN_TEXT}](${ref})`]).catch(() => {});
}

/** A reminder's card, or null when the notification is not a 有人找你 one. */
export function mentionNotificationCard(app: App, n: Notification, images: CardBlock[] = []) {
  const l = mentionLinks(app, n.runId);
  if (!l) return null;
  const buttons: CardButton[] = [
    ...(l.origin ? [{ text: ORIGIN_TEXT, url: l.origin, style: "primary" as const }] : []),
    ...(l.background ? [{ text: BACKGROUND_TEXT, url: l.background }] : []),
  ];
  return buildCard({
    title: n.title,
    ...(n.tone ? { color: n.tone === "warning" ? "orange" as const : "green" as const } : {}),
    blocks: [
      { markdown: resolveCitationsSync(app, n.body, n.runId ? { runId: n.runId } : {}) || " " },
      ...images,
      ...(buttons.length ? [{ buttons }] : []),
    ],
  });
}
