import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/identity/channel-ids/channel-points.ts";
import { larkMainIds, larkOpenIdOf } from "../identity/open-id.ts";

/**
 * Who the Feishu settings name (kernel/identity/channel-ids/channel-points.ts): the owner by exactly the main
 * bot's `ownerOpenId`, recorded as the owner's alias in that app when first seen (core/users.ts
 * `ensureConfiguredIdentity`), and the open_id the main bot reaches a person by. The core asks these with the
 * module off too: they read the stored settings and identities only, post nothing and reach no network.
 *
 * The extra bots' `ownerOpenId` is not answered here: a message to one of them finds its person directly
 * (bot/lark-bots.ts `botSender`), and stored messages read it through the history semantics (L1b-3), so the
 * owner's ids that `resolveIdentity` knows stay what they were.
 */
extend("lark", "configuredChannelIdentity", {
  channel: "lark",
  resolve(app, externalId, ownerUserId) {
    const { appId, ownerOpenId } = larkMainIds(app);
    return ownerOpenId !== null && ownerOpenId === externalId ? { userId: ownerUserId, appId, kind: "alias" } : null;
  },
  directId: larkOpenIdOf,
});
