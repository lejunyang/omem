import type { App } from "../../../../core/app.ts";
import { identitiesOf } from "../../../../core/users.ts";

/**
 * The main bot's two ids from the stored Feishu settings: its application and the owner's open_id in it. Read
 * from the section as it is, each field checked by hand, so the core can ask (hooks/identity.ts) while the
 * module is off; a missing or malformed field counts as not set. (The shared reader for a module's section,
 * `rawModuleSection`, is L1b-5's; this switches to it once that is in.)
 */
export function larkMainIds(app: Pick<App, "config">): { appId: string | null; ownerOpenId: string | null } {
  const raw = (app.config as Record<string, unknown>).lark;
  const section = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  return { appId: text(section.appId), ownerOpenId: text(section.ownerOpenId) };
}

/**
 * A user's open_id in the main bot's app (what the bot sends to). Aliases recorded without an app are
 * the bot's: `omem user add --lark` and the bot's own events. Other apps' open_ids do not work there.
 */
export function larkOpenIdOf(app: App, userId: string): string | undefined {
  const { appId } = larkMainIds(app);
  return identitiesOf(app, userId).find((i) => i.channel === "lark" && i.kind === "alias" && (!i.app_id || i.app_id === appId))?.external_id;
}
