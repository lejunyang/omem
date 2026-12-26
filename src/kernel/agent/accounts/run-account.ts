import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { modelDisplayName } from "../ai/ai-keys.ts";
import { one, run } from "../../../core/db.ts";
import { runUser } from "../../identity/run-subjects.ts";
import { OWNER, userName } from "../../../core/users.ts";
import { accountEntryFor, accountState, selectedMemberAccount } from "./accounts.ts";
import { sourceOf } from "../backends/capacity.ts";
import { selectedCredential } from "../credentials/credentials.ts";
import { machineLoginUser } from "./machine-login.ts";
import { accountOf } from "../sandbox/sandbox.ts";

/**
 * Whose AI account a run uses, recorded with its backend and model (runs.ai.account) and shown with the run.
 * `holder`: the person whose login it is (the owner, the member themselves, or the member a credential is
 * borrowed from); `login`: the account name a login check saw, when it said one; `borrowed`: the requester
 * is not the holder; `reason`: why that account was chosen (a member's runs); `key`: a shared API key, no
 * one's login; `name`: a member holder's name then (the page names the owner itself). Runs on another
 * device (`peer`) or omem's cloud backend say nothing: the account is not here.
 */
export type RunAccount = { holder: string; name?: string; login?: string; borrowed?: boolean; reason?: string; key?: true; shared?: true };

export async function runAccount(app: App, profile: AgentProfile, userId: string): Promise<RunAccount | undefined> {
  if (profile.peer) return undefined;
  if (profile.transport === "doubao") {
    // The Doubao authorization is the run's person's, unless work in a member's space chose theirs (space-payer.ts).
    const chosen = selectedMemberAccount(profile);
    if (!chosen || chosen.holder === userId) return undefined;
    return { holder: chosen.holder, ...(chosen.holder !== OWNER ? { name: await userName(app, chosen.holder) } : {}), borrowed: true, reason: chosen.reason };
  }
  if (profile.keyRef) return { holder: OWNER, key: true };
  const choice = selectedMemberAccount(profile);
  if (choice?.backgroundShared) return { holder: choice.holder, shared: true, reason: choice.reason };
  const use = selectedCredential(profile);
  const own = accountOf(profile);
  const holder = use?.holder ?? own?.userId ?? choice?.holder ?? OWNER;
  let login: string | undefined;
  if (use) login = (await one<{ account_name: string | null }>(app.db, "select account_name from credential_holds where user_id = ? and kind = ?", use.holder, use.kind))?.account_name ?? undefined;
  else if (own) {
    const entry = accountEntryFor(app, profile);
    login = entry ? (await accountState(app, own.userId, entry.id)).user : undefined;
  } else login = await machineLoginUser(app, sourceOf(profile));
  return {
    holder,
    ...(holder !== OWNER ? { name: await userName(app, holder) } : {}),
    ...(login ? { login } : {}),
    ...(holder !== userId ? { borrowed: true } : {}),
    ...(choice?.reason ? { reason: choice.reason } : {}),
  };
}

/** Whose quota a run on this profile spends. An unborrowed cloud authorization belongs to the caller; a peer keeps its own account private. */
export const payerOf = async (app: App, profile: AgentProfile, userId: string, account?: Awaited<ReturnType<typeof runAccount>>) =>
  (account ?? await runAccount(app, profile, userId))?.holder ?? (!profile.peer && profile.transport === "doubao" ? userId : null);

/** Keep the payer and the primary model together, even when a later review uses another account. */
export async function recordRunAI(app: App, runId: string | null, profile: AgentProfile, replace: boolean) {
  if (!runId) return;
  const userId = await runUser(app, runId);
  const account = await runAccount(app, profile, userId);
  const payerId = await payerOf(app, profile, userId, account);
  const modelName = profile.model ? await modelDisplayName(profile.model) : undefined;
  const ai = JSON.stringify({ profile: profile.id, model: profile.model ?? undefined, ...(modelName && modelName !== profile.model ? { modelName } : {}), effort: profile.effort ?? undefined, ...(account ? { account } : {}) });
  if (replace) await run(app.db, "update runs set ai=?, profile_id=?, payer_id=? where id=?", ai, profile.id, payerId, runId);
  else await run(app.db, `update runs set ai=coalesce(ai,?), profile_id=coalesce(profile_id,?),
    payer_id=case when ai is null then ? else payer_id end where id=?`, ai, profile.id, payerId, runId);
}
