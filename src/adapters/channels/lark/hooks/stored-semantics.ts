import type { App } from "../../../../core/app.ts";
import { OWNER } from "../../../../core/users.ts";
import { rawModuleSection } from "../../../../kernel/modules/config.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/stored-semantics.ts";
import { larkMainIds } from "../identity/open-id.ts";
import { DEFAULT_SIGNATURE } from "../module/config.ts";

/**
 * What stored Feishu history means (kernel/channels/stored-semantics.ts): whom the settings name by which open_id,
 * and which of the owner's messages `/ai` and the replies sent as the owner wrote (they end with
 * `commands.signature`). Read from the section as the settings hold it (`rawModuleSection`), each field checked by
 * hand, so the readers of history get the same answer with the module off; a missing or malformed field counts as
 * not set, and a missing or malformed signature as the default one. Messages the bots sent themselves are in
 * `lark_sent`; the readers that leave those out ask that table, not this hook.
 */
const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** The text `/ai` and the replies sent as the owner end with, trimmed; empty when the owner set it to nothing. */
function signature(app: Pick<App, "config">): string {
  const value = record(record(rawModuleSection(app, "lark"))?.commands)?.signature;
  return (typeof value === "string" ? value : DEFAULT_SIGNATURE).trim();
}

extend("lark", "storedChannelSemantics", {
  channel: "lark",
  ownerIds(app, userId) {
    const owner = userId === OWNER;
    const bots = record(rawModuleSection(app, "lark"))?.bots;
    const extra = (Array.isArray(bots) ? bots : []).flatMap((entry) => {
      const bot = record(entry);
      const id = bot?.ownerOpenId;
      if (!bot || typeof id !== "string" || !id) return [];
      // Whose assistant the bot is: the user it names, or, naming none, the installation's owner (as its schema reads it).
      return (bot.userId === undefined ? owner : bot.userId === userId) ? [id] : [];
    });
    // The main bot's `ownerOpenId` is the installation's owner's; an extra bot's never stands in for it.
    return { primary: owner ? larkMainIds(app).ownerOpenId : null, extra };
  },
  isSyntheticOwnerMessage(app, { text, markAt }) {
    const mark = signature(app);
    if (!mark) return false;
    return markAt === "end" ? text.trimEnd().endsWith(mark) : text.includes(mark);
  },
});
