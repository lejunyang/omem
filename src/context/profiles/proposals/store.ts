import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";
import { seqFind } from "../../../core/seq.ts";
import { runUser } from "../../../kernel/identity/run-subjects.ts";
import { HttpError, newId, now } from "../../../core/util.ts";
import { isBuiltinRole } from "../../../kernel/agent/prompt/builtin-roles.ts";
import { findAgentSpec } from "../../../kernel/agent/prompt/specs.ts";
import { decisionMakers } from "../../../kernel/identity/decisions.ts";
import { SHARE_ALL, shareWhere, shareSchema, shareChange, offeredVersion, shareDecision } from "../../skills/share/apply.ts";
import { OWNER } from "../../../core/users.ts";
import { contentVersion, fingerprint, mayPropose } from "../../items/choices.ts";

/** The library has one private copy. Managing a profile's summary grants no access to its text or learning history. */
export function canReadProfileDetails(userId: string) {
  return userId === OWNER;
}

/** Pending proposals expire this many days after they were made (or last refined by a review). */
export const PROPOSAL_DAYS = 14;
export function proposalExpiresAt(createdAt: string) {
  return new Date(Date.parse(createdAt) + PROPOSAL_DAYS * 86400_000).toISOString();
}

/** A profile change as an object of the owner's choices: the profile, the kind and the title. */
export const proposalTarget = (p: { target: string; kind: string; title: string }) => `${p.target}:${p.kind}:${fingerprint(p.title)}`;

/**
 * Changes proposed for a profile (agent spec or built-in role), mostly by its review: a new prompt, a
 * skill to write and attach, or settings (tools, skills). They change behaviour for every later
 * run, so prompt/settings changes wait for the owner. A skill change takes effect at once and the
 * owner is told (applyReviewSkill: the owner's standing word for what agents learn). The skill
 * proposals that wait are whole new texts for a skill the owner wrote or edited by hand; the nightly
 * replay tries those out and shows what it found, the owner decides.
 */
export const proposalContent = {
  prompt: z.object({ prompt: z.string().trim().min(1).max(12000) }),
  /** `from`: a member's change to a team skill (save_skill by someone who does not manage skills): they hear what became of it. `attach: false`: adopted, it is not mounted on `target`. */
  skill: z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/), description: z.string().trim().min(1), body: z.string().trim().min(1), attach: z.boolean().optional(), from: z.string().optional() }),
  settings: z.object({ add_tools: z.array(z.string()).default([]), remove_tools: z.array(z.string()).default([]), add_skills: z.array(z.string()).default([]), remove_skills: z.array(z.string()).default([]) }),
  share: shareSchema,
};
export type ProposalKind = keyof typeof proposalContent;
export type SkillShare = z.infer<typeof proposalContent.share>;
export { SHARE_ALL, shareWhere, shareChange };

/** jsonb reorders keys. Hash the stored fields in the same order as createProposal's parsed content. */
export function profileBodyVersion(kind: Exclude<ProposalKind, "share">, body: string) {
  return contentVersion(JSON.stringify(JSON.parse(body), Object.keys(proposalContent[kind].shape)));
}

export function profileExists(app: App, name: string) {
  return isBuiltinRole(name) || !!findAgentSpec(app, name);
}

export async function createProposal(app: App, input: { target: string; kind: ProposalKind; title: string; reason: string; content: unknown; runId: string | null }) {
  if (!profileExists(app, input.target)) throw new HttpError(404, `没有 Agent 档案或内置角色 ${input.target}`);
  const content = proposalContent[input.kind].parse(input.content);
  // Said 不要 to this change of this profile before, and it reads the same (items/choices.ts): not proposed again.
  const share = input.kind === "share" ? proposalContent.share.parse(content) : null;
  const reviewers = share ? await decisionMakers(app, shareDecision(share.to)) : [OWNER];
  for (const userId of reviewers) {
    const said = await mayPropose(app, userId, "profile", proposalTarget(input), share ? offeredVersion(share) : contentVersion(JSON.stringify(content)));
    if (!said.ok) throw new HttpError(409, `${said.why}：同样的改动不再提，内容变了才可以再提`);
  }
  // Names and titles need not be unique. A new offer only replaces the same person's earlier version.
  const writer = async (body: string, runId: string | null) => {
    const from = input.kind === "skill" && JSON.parse(body).from;
    return typeof from === "string" ? from : runUser(app, runId);
  };
  const author = await writer(JSON.stringify(content), input.runId);
  const pending = await all<{ id: string; body: string; run_id: string | null }>(app.db, "select id,body,run_id from profile_proposals where target=? and kind=? and title=? and status='pending'", input.target, input.kind, input.title);
  const same = share ? pending.find(p => {
    const prior = proposalContent.share.safeParse(JSON.parse(p.body));
    return prior.success && prior.data.from === share.from && prior.data.source === share.source && prior.data.to === share.to && prior.data.name === share.name;
  }) : await seqFind(pending, async p => await writer(p.body, p.run_id) === author);
  const id = same?.id ?? newId("pp");
  await run(
    app.db,
    `insert into profile_proposals(id, target, kind, title, body, reason, status, run_id, created_at) values(?,?,?,?,?,?,'pending',?,?)
     on conflict(id) do update set body = excluded.body, reason = excluded.reason, run_id = excluded.run_id, created_at = excluded.created_at, expiry_notice_at = null`,
    id,
    input.target,
    input.kind,
    input.title,
    JSON.stringify(content),
    input.reason,
    input.runId,
    now(),
  );
  return id;
}
