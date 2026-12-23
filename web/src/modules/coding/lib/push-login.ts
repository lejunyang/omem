/**
 * The Git login a delegation started with a space role is pushed with (src/loops/coding/branch/delegation-remote.ts):
 * its initiator's own. `mine`: the viewer is that person, `text` says to them what is missing. Null on a branch: this machine's Git.
 */
export type PushLogin = { by: string; mine: boolean; host: string; state: "ready" | "missing" | "renewing" | "no-plugin" | "no-sandbox"; kind?: string; text: string };

/** The account page, starting that login as it opens. */
export const loginPage = (l: PushLogin) => ({ path: "/account", query: { login: l.kind } });
