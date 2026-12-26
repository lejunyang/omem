import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import { HttpError, now, truncate } from "../../../core/util.ts";
import { isBuiltinRole, updateRoleMeta } from "../../../kernel/agent/prompt/builtin-roles.ts";
import { findAgentSpec, findSkill, saveAgentSpec, saveSkill, skillEditedByOwner, skillHeld } from "../../../kernel/agent/prompt/specs.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { beforeBehavior, noteBehavior, type ReviewRef } from "../behavior-changes.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { OWNER } from "../../../core/users.ts";
import { contentVersion, mayPropose, recordChoice } from "../../../context/items/choices.ts";
import { createProposal, profileBodyVersion, profileExists, proposalContent, proposalTarget } from "../../../context/profiles/proposals/store.ts";
import { attachSkills } from "../../../context/profiles/proposals/apply.ts";

type Actor = Pick<ToolContext, "app" | "runId" | "actor" | "shadow">;
/** Said on a proposal that would have taken effect by itself, had the skill not been the owner's own text. */
export const OWNER_EDITED = "这个技能你自己改过，没有直接换，等你定。";

/**
 * A profile review's skill change, in use at once: the skill is saved as the active version (a
 * commit in the library, so it can be read back and restored), mounted on the profile, kept as an
 * applied proposal for the profile's history, and the owner is told through the notice of a
 * behaviour change (agents/behavior-changes.ts): what differs, why, 撤回 for some days. Not for a
 * skill whose text is the owner's own (specs.ts skillEditedByOwner): that one stays a proposal (`waits`).
 * With the skills module off nothing is written, nor kept as a proposal: the skill catalog is closed.
 */
export async function applyReviewSkill(ctx: Actor, input: { target: string; title: string; reason: string; content: unknown; effect?: string; why?: string }, opts: { quiet?: boolean } = {}) {
  const { app } = ctx;
  if (!moduleEnabled("skills")) throw new HttpError(409, "技能模块已关闭，技能的改动不生效：打开技能模块后再提");
  if (!profileExists(app, input.target)) throw new HttpError(404, `没有 Agent 档案或内置角色 ${input.target}`);
  const s = proposalContent.skill.parse(input.content);
  const said = await mayPropose(app, OWNER, "profile", proposalTarget({ ...input, kind: "skill" }), contentVersion(JSON.stringify(s)));
  if (!said.ok) throw new HttpError(409, `${said.why}：同样的改动不再做，内容变了才可以`);
  // Taken back from its notice, whoever had made it (behavior-changes.ts).
  const taken = await mayPropose(app, OWNER, "skill", s.name, contentVersion(s.body.trim()));
  if (!taken.ok) throw new HttpError(409, `本人 ${taken.at.slice(0, 10)} 撤回过技能 ${s.name} 的这类改动：一个月内不再做同样的`);
  const prev = findSkill(app, s.name);
  // Switched off by the owner: a review does not rewrite it back into use.
  if (prev && skillHeld(app, s.name)) throw new HttpError(409, `本人停用了技能 ${s.name}，复盘不改它`);
  // The text there is the owner's own hand: a review's whole new text does not replace it by itself. It waits as a proposal that says why.
  if (prev && await skillEditedByOwner(app, s.name)) {
    const reason = input.reason.includes(OWNER_EDITED) ? input.reason : `${OWNER_EDITED}\n\n${input.reason}`.trim();
    const id = await createProposal(app, { target: input.target, kind: "skill", title: input.title, reason, content: s, runId: ctx.runId });
    return { id, askId: null, name: s.name, created: false, mounted: [] as string[], waits: OWNER_EDITED };
  }
  const skill = { kind: "skill", id: s.name } as const;
  const before = await beforeBehavior(ctx, skill);
  await saveSkill(app, { name: s.name, description: s.description, body: s.body, status: "active", runId: ctx.runId }, "agent");
  const { target } = input;
  const id = await createProposal(app, { target, kind: "skill", title: input.title, reason: input.reason, content: s, runId: ctx.runId });
  const profile = { kind: isBuiltinRole(target) ? "role" : "agent", id: target } as const;
  const prior = await beforeBehavior(ctx, profile);
  let mounted = false;
  const add = (skills: string[]) => (skills.includes(s.name) ? skills : ((mounted = true), [...skills, s.name]));
  if (profile.kind === "role") updateRoleMeta(app, target, (m) => ({ ...m, skills: add(m.skills) }), "agent");
  else { const next = add(findAgentSpec(app, target)!.skills); if (mounted) saveAgentSpec(app, { name: target, skills: next }, "agent"); }
  const notice = { reviews: [{ id, target, mounted }], quiet: opts.quiet };
  await run(app.db, "update profile_proposals set status = 'applied', resolved_at = ?, resolved_by = 'review' where id = ?", now(), id);
  const effect = `${(input.effect?.trim() || input.title.trim()).replace(/([^。！？.!?）)])$/, "$1。")}${mounted ? `\n\n已挂到「${target}」。` : ""}`;
  const words = { change_effect: effect, change_reason: input.why };
  let askId = await noteBehavior(ctx, skill, s.name, before, words, [], notice);
  // The same text as before, newly mounted: the mount is what changed.
  if (!askId && mounted) askId = await noteBehavior(ctx, profile, target, prior,
    { change_effect: `「${target}」以后可以用技能「${s.name}」。`, change_reason: input.why }, [], notice);
  return { id, askId: askId ?? null, name: s.name, created: !prev, mounted: mounted ? [target] : [], waits: null as string | null };
}

/**
 * A whole new text for a skill whose text is the owner's own hand, from a run that was not acting on
 * the owner's word (save_skill in a nightly tidy-up, a rule's handling): kept as the one proposal
 * waiting for that skill and profile, which a later such write refines. Adopted, it is mounted on `target`.
 */
export async function holdSkillForOwner(app: App, input: { target: string; name: string; description: string; body: string; effect?: string; why?: string; runId: string | null }) {
  const title = truncate((input.effect?.trim() || input.description).replace(/\s+/g, " ").trim(), 160);
  const same = await one<{ id: string; title: string }>(app.db, `select id, title from profile_proposals where status = 'pending' and kind = 'skill' and target = ? and json_extract(body, '$.name') = ? and instr(reason, ?) = 1 order by created_at desc limit 1`, input.target, input.name, OWNER_EDITED);
  const id = await createProposal(app, { target: input.target, kind: "skill", title: same?.title ?? title, reason: [OWNER_EDITED, input.why?.trim()].filter(Boolean).join("\n\n"),
    content: { name: input.name, description: input.description, body: input.body }, runId: input.runId });
  if (same && same.title !== title) await run(app.db, "update profile_proposals set title = ? where id = ?", title, id);
  return id;
}

/** The owner took a review's change back from its notice: the proposals behind it count as declined (the same text is not made again), and what it mounted comes off. */
export async function reviewChangeUndone(app: App, refs: ReviewRef[], skill: string) {
  for (const r of refs) {
    const p = await one<{ target: string; kind: string; title: string; body: string }>(app.db, "select target, kind, title, body from profile_proposals where id = ?", r.id);
    if (p) {
      await run(app.db, "update profile_proposals set status = 'rejected', resolved_at = ?, resolved_by = 'undo' where id = ? and status = 'applied'", now(), r.id);
      await recordChoice(app, { userId: OWNER, kind: "profile", target: proposalTarget(p), version: profileBodyVersion("skill", p.body), choice: "drop", via: "undo" });
    }
    if (!r.mounted) continue;
    try { attachSkills(app, r.target, [], [skill]); } catch { /* the profile is gone */ }
  }
}
