import { seqFilter } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { activeUser, findUser, listUsers, type User } from "../../../core/users.ts";
import { notify, type NotifyInput } from "../../../kernel/asks/notify.ts";
import { PROFILE_PROPOSALS_DECIDE } from "../../../kernel/identity/capabilities.ts";
import type { Decision } from "../../../kernel/identity/decisions.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { canReadProfileDetails } from "./store.ts";

/**
 * Who decides the changes reviews propose for a profile (docs/v2/restructure/proposals.md P5b): the prompt and
 * settings proposals go to everyone holding `profiles.proposals.decide` (src/kernel/identity/capabilities.ts), which
 * a custom role can list or the owner can explicitly grant; `agents.manage` does not imply it. The owner holds it always. They see that one proposal's diff,
 * who proposed it, why and until when, never the rest of the profile or its learning history (canReadProfileDetails).
 * A whole skill text (one the owner wrote by hand, a member's edit of a team skill) stays with `agents.manage`.
 */
export const CAPABILITY_KINDS: readonly string[] = ["prompt", "settings"];
export const decidedByCapability = (kind: string) => CAPABILITY_KINDS.includes(kind);
export const profileDecision = { action: "capability", capability: PROFILE_PROPOSALS_DECIDE, spaceId: null } as const satisfies Decision;

/** A disabled or pending account, a service account, a read-only 访客 or observer never decides, whatever its grants say. */
function eligible(user: User | null): user is User {
  return activeUser(user) && user.kind === "person" && user.role !== "observer" && user.role !== "viewer";
}
export async function decidesProfileChanges(app: App, userId: string) {
  return eligible(await findUser(app, userId)) && await can(app, userId, PROFILE_PROPOSALS_DECIDE);
}
/** Whether this person decides a proposal of this kind: the capability for prompt and settings, `agents.manage` otherwise. */
export async function decidesProfileKind(app: App, userId: string, kind: string) {
  return decidedByCapability(kind) ? await decidesProfileChanges(app, userId) : await can(app, userId, "agents.manage");
}
/** Everyone who decides prompt and settings proposals now, the owner included. */
export async function profileDeciders(app: App): Promise<string[]> {
  return (await seqFilter(await listUsers(app), async u => eligible(u) && await can(app, u.id, PROFILE_PROPOSALS_DECIDE))).map(u => u.id);
}

type Notice = Omit<NotifyInput, "userId">;
/**
 * One notice for each person who decides now. The owner reads the whole profile, so `owner` may quote the review and
 * point at the Agent page (null: nothing for the owner this time, e.g. the morning card lists them); everyone else
 * gets `others`, which names only the proposals and opens the unified detail (null: none of them is theirs to decide).
 */
export async function notifyProfileDeciders(app: App, notices: { owner: Notice | null; others: Notice | null }) {
  const sent: string[] = [];
  for (const userId of await profileDeciders(app)) {
    const notice = canReadProfileDetails(userId) ? notices.owner : notices.others;
    if (!notice) continue;
    await notify(app, { ...notice, userId });
    sent.push(userId);
  }
  return sent;
}
