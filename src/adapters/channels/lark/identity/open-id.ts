import type { App } from "../../../../core/app.ts";
import { identitiesOf } from "../../../../core/users.ts";
import { rawModuleSection } from "../../../../kernel/modules/config.ts";

/**
 * The main bot's two ids from the stored Feishu settings: its application and the owner's open_id in it. Read
 * from the section as it is (`rawModuleSection`), each field checked by hand, so the core can ask
 * (hooks/identity.ts) while the module is off; a missing or malformed field counts as not set.
 */
export function larkMainIds(app: Pick<App, "config">): { appId: string | null; ownerOpenId: string | null } {
  const raw = rawModuleSection(app, "lark");
  const section = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  return { appId: text(section.appId), ownerOpenId: text(section.ownerOpenId) };
}

/**
 * A user's open_id in the specified app, by default the main bot's. Aliases recorded without an app are
 * the bot's: `omem user add --lark` and the bot's own events. Other apps' open_ids do not work there.
 */
export async function larkOpenIdOf(app: App, userId: string, forApp?: string): Promise<string | undefined> {
  const { appId } = larkMainIds(app);
  const target = forApp ?? appId;
  return (await identitiesOf(app, userId)).find((i) => i.channel === "lark" && i.kind === "alias" && (i.app_id || appId) === target)?.external_id;
}

/** Names may have spaces and brackets. Leave the display name, not the app-scoped id. */
export const MENTION_WITH_ID = /@([^@\n]{1,60}?)\((ou_[0-9a-f]{32})\)/g;
export const withoutOpenIds = (s: string) => s.replace(MENTION_WITH_ID, "@$1");

/** The bot event may still contain a positional mention without a display name. */
export const readableQuote = (text: string) => withoutOpenIds(text).replace(/@_user_\d+/g, "@成员");
