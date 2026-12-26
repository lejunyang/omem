// Who a channel's own settings name (docs/v2/restructure/channels-config.md §2.3, L1b-10): the owner's id written
// in the channel's configuration, and the id the channel's main bot reaches a person by. Both are read from the
// stored settings and identities, with no network and no writes, so the core asks the registered handler also
// while the channel's module is off (registeredExtensions, not the module-gated extensions).
import type { App } from "../../../core/app.ts";
import { registeredExtensions } from "../../modules/extension-points.ts";

/** What a channel's settings say about an external id: whose it is, in which of its applications, and of what kind. */
export type ConfiguredIdentity = { userId: string; appId?: string | null; kind?: "login" | "alias" };

export type ConfiguredChannelIdentity = {
  channel: string;
  /**
   * The person the channel's settings name by exactly this external id (the owner's id on the main bot), or
   * null. `ownerUserId` is the installation's owner, looked up by the caller; never matched by name or group.
   */
  resolve(app: App, externalId: string, ownerUserId: string): ConfiguredIdentity | null;
  /** The id the channel's main bot reaches this person by, from their recorded identities; undefined without one. */
  directId?(app: App, userId: string): string | undefined | Promise<string | undefined>;
};

declare module "../../modules/extension-points.ts" {
  interface ExtensionPoints {
    configuredChannelIdentity: ConfiguredChannelIdentity;
  }
}

/** The channel's handler, whether or not its module is on; null when no loaded code registered one. */
export const configuredChannelIdentityOf = (channel: string): ConfiguredChannelIdentity | null =>
  registeredExtensions("configuredChannelIdentity").find((r) => r.handler.channel === channel)?.handler ?? null;

/** The id the channel's main bot reaches a person by (a Feishu open_id in its app); undefined without one or without the channel's code. */
export const channelDirectId = async (app: App, channel: string, userId: string): Promise<string | undefined> =>
  await configuredChannelIdentityOf(channel)?.directId?.(app, userId);
