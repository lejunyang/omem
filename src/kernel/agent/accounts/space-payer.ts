import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { one } from "../../../core/db.ts";
import { accessibleSpaces, OWNER, personalSpaceId, userName } from "../../../core/users.ts";
import { accountEntryFor, isAiMember, loggedIn, memberAccountChoice, memberAccountPlan, selectedMemberAccount } from "./accounts.ts";
import { doubaoTokenSource } from "../../../adapters/backends/doubao/doubao-auth.ts";
import { excluded } from "../backends/capacity.ts";
import { quotaAvoid, quotaless, quotaOf } from "./quota.ts";
import { isInteractiveKind } from "../run/runs.ts";
import { modelLabel } from "../ai/model-names.ts";

/**
 * Background work the owner's omem does in a member's personal space (整理, 沉淀 and its writing, 复核,
 * 巡检…) is done for that member: it runs on their own AI account first (their login on a backend people
 * log in to, their Doubao authorization). The owner's account takes it only when the run's AI was named
 * (the owner wants that model for it) or the owner's quota on that backend is plentiful
 * (`agents.members.spaceWork.ownerBelow`); a backend nobody logs in to per person (an API key, the owner's
 * Doubao OpenAPI, which has no quota to read) stays usable. The run itself stays the owner's: its tools,
 * scope and permissions do not change. Only when everything it may read is open to the member, so their
 * account never sees what they could not.
 */
export type SpacePayer = { userId: string; name: string };

/** The member a run is done for, or null (not background, not in a member's personal space, or reads beyond what they may). */
export async function spaceWorkPayer(app: App, run: { kind: string; userId: string | null | undefined; spaceId: string | null | undefined }, readable: string[] | null): Promise<SpacePayer | null> {
  if (app.config.agents.members.spaceWork?.own === false) return null;
  if ((run.userId ?? OWNER) !== OWNER || !run.spaceId || isInteractiveKind(run.kind)) return null;
  const owner = (await one<{ owner_id: string }>(app.db, "select owner_id from spaces where id = ?", run.spaceId))?.owner_id;
  if (!owner || owner === OWNER || personalSpaceId(owner) !== run.spaceId || !await isAiMember(app, owner)) return null;
  // Everything the run may read must be open to the member: a null (every space) never is, short of their seeing all.
  const theirs = await accessibleSpaces(app, owner);
  if (theirs !== null && (readable === null || readable.some(id => !theirs.includes(id)))) return null;
  return { userId: owner, name: await userName(app, owner) };
}

/** The highest share of a live quota window used on the owner's account for this backend, or null when unknown. */
async function ownerUsed(app: App, p: AgentProfile): Promise<number | null> {
  const windows = ((await quotaOf(app, p))?.windows ?? []).filter(w => !w.resetsAt || Date.parse(w.resetsAt) > Date.now());
  return windows.length ? Math.max(...windows.map(w => w.usedPercent)) : null;
}

/** The profile on the member's own account, when they have one this backend can use now. */
async function onTheirAccount(app: App, payer: SpacePayer, p: AgentProfile): Promise<AgentProfile | null> {
  if (p.peer || p.keyRef) return null;
  if (p.transport === "doubao") {
    if (!await doubaoTokenSource(app, payer.userId, p)) return null;
    return { ...p, [memberAccountChoice]: { holder: payer.userId, reason: `在 ${payer.name} 的空间，用他自己的豆包授权`, use: "own" } } as AgentProfile;
  }
  const entry = accountEntryFor(app, p);
  if (!entry || !await loggedIn(app, payer.userId, entry.id)) return null;
  const plan = await memberAccountPlan(app, payer.userId, p, true, false, "own");
  if (plan.kind !== "ready") return null;
  const mine = plan.profile;
  if (await excluded(app, mine) || await quotaAvoid(app, mine)) return null;
  const choice = selectedMemberAccount(mine);
  return { ...mine, [memberAccountChoice]: { ...choice, holder: payer.userId, reason: `在 ${payer.name} 的空间，用他自己的 ${entry.name}`, use: "own" } } as AgentProfile;
}

/** Why the owner's account may take this backend for the member's work, or null when it may not. */
export async function ownerMayTakeSpaceWork(app: App, p: AgentProfile, pinned: boolean): Promise<string | null> {
  if (pinned) return "这次运行指定了 AI，用本人的账号";
  if (p.transport === "doubao" || p.keyRef || !accountEntryFor(app, p)) return "不按人算额度的后端";
  if (quotaless(p)) return `本人 ${p.name ?? p.id} 不报额度，不按额度拦`;
  const used = await ownerUsed(app, p);
  const below = app.config.agents.members.spaceWork?.ownerBelow ?? 70;
  if (used === null) return null;
  return used < below ? `本人 ${p.name ?? p.id} 额度充足（已用 ${Math.round(used)}%，低于 ${below}%）` : null;
}

/**
 * The run's candidates (the owner's accounts, in their order) for the member's work: the member's own
 * accounts first, then those of the owner's the rules allow. What was left out and why, for the run's events.
 */
export async function payerCandidates(app: App, payer: SpacePayer, candidates: AgentProfile[], pinned: boolean): Promise<{ list: AgentProfile[]; note: string; skipped: string[] }> {
  const theirs: AgentProfile[] = [], owner: AgentProfile[] = [], skipped: string[] = [];
  const reasons: string[] = [];
  for (const c of candidates) {
    const mine = await onTheirAccount(app, payer, c);
    if (mine) { theirs.push(mine); if (!reasons.length) reasons.push(selectedMemberAccount(mine)!.reason); }
  }
  for (const c of candidates) {
    const why = await ownerMayTakeSpaceWork(app, c, pinned);
    if (why) { owner.push(selectedMemberAccount(c) ? c : { ...c, [memberAccountChoice]: { holder: OWNER, reason: `在 ${payer.name} 的空间，${why}`, use: "owner" } } as AgentProfile); if (!theirs.length && !reasons.length) reasons.push(`${payer.name} 没有能用的自己的账号，${why}`); }
    else skipped.push(`${c.name ?? c.id}${c.model ? ` · ${await modelLabel(c.model, c.id)}` : ""}（本人额度${await ownerUsed(app, c) === null ? "未知" : "不够充足"}）`);
  }
  return { list: [...theirs, ...owner], note: reasons[0] ?? "", skipped };
}
