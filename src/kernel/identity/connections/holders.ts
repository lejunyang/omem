/**
 * Connections held by someone who is not an omem user (docs/v2/restructure/channels.md 2.6): a person a
 * platform knows, who authorized omem for a request of their own (a login provider's `grant`). Their
 * connection is kept under `<provider>:<external id>` instead of a user id. omem user ids are lowercase
 * letters, digits and dashes (core/users.ts createUser), so a colon never names a user.
 *
 * Such a holder gets no notifications (nobody to tell), cannot share the connection and is never listed
 * among the members (connections.ts, connection-sharing.ts).
 */

/** The holder id a connection of this person is kept under. */
export const externalHolderId = (provider: string, externalId: string) => `${provider}:${externalId}`;

/** The connection's holder is a person the platform knows, not an omem user. */
export const isExternalHolder = (userId: string) => userId.includes(":");

/** The platform's id of the holder, when it is this provider's; null otherwise. */
export function externalIdOf(holder: string, provider: string): string | null {
  const prefix = `${provider}:`;
  return holder.startsWith(prefix) && holder.length > prefix.length ? holder.slice(prefix.length) : null;
}
