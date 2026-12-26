import type { App } from "../../../core/app.ts";
import { credentialCommand } from "../credentials/credential-outcome.ts";
import { credentialHold, credentialRefreshPending, usableCredential } from "../credentials/credentials.ts";
import { sandboxSupport } from "../sandbox/sandbox.ts";
import { gitHost } from "./git-host.ts";

/** Whether this person can reach the remote: `missing` is their own login, the last two are this machine's. */
export type GitLogin = { host: string; state: "ready" | "missing" | "renewing" | "no-plugin" | "no-sandbox"; kind?: string; name?: string };
/** Null: a path on this machine, which takes no login. */
export async function gitLogin(app: App, userId: string, address: string): Promise<GitLogin | null> {
  const host = gitHost(address);
  if (!host) return null;
  const method = credentialCommand("git", ["push", address])?.method;
  if (!method) return { host, state: "no-plugin" };
  const login = { host, kind: method.kind, name: method.name };
  if (!sandboxSupport().ok) return { ...login, state: "no-sandbox" };
  if (await usableCredential(app, userId, method.kind)) return { ...login, state: "ready" };
  return { ...login, state: credentialRefreshPending(userId, method, await credentialHold(app, userId, method.kind)) ? "renewing" : "missing" };
}
