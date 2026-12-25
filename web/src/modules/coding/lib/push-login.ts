/**
 * The Git login a delegation started with a space role is pushed with (src/loops/coding/branch/delegation-remote.ts):
 * its initiator's own, or the owner's lent to them (`lent` names the owner, always ready; `credentials.ownerGit`). `mine`: the viewer is
 * that person, `text` says to them what is missing. Null on a branch: this machine's Git.
 */
export type PushLogin = { by: string; mine: boolean; host: string; state: "ready" | "missing" | "renewing" | "no-plugin" | "no-sandbox"; kind?: string; text: string; lent?: string };

/** Whose Git a push goes out on, for the sentence about it: “用你自己的 Git ”, “用小林的 Git（提交署你的名）”; empty for this machine's. */
export const pushAccount = (l: PushLogin | null | undefined) =>
  !l ? "" : l.lent ? `用${l.lent}的 Git（提交署${l.mine ? "你" : l.by}的名）` : `用${l.mine ? "你" : l.by}自己的 Git `;

/** The account page, starting that login as it opens. */
export const loginPage = (l: PushLogin) => ({ path: "/account", query: { login: l.kind } });
