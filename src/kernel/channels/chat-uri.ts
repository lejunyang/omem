/**
 * The Feishu chat a chat source's address is of: `lark:<chatId>` (live), `lark:<chatId>@<month>` and
 * `…@<month>~2` (put aside as history, channels/lark-chat-roll.ts, or fetched by a history backfill).
 * Null for anything else.
 */
export function chatOfUri(uri: string | null | undefined): string | null {
  return uri ? /^lark:(oc_[^@]+)/.exec(uri)?.[1] ?? null : null;
}
