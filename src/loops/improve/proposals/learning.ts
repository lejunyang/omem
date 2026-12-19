import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { HttpError, now, truncate } from "../../../core/util.ts";
import { isBuiltinRole, updateRoleMeta } from "../../../kernel/agent/prompt/builtin-roles.ts";
import { findAgentSpec, findSkill, listSkills, saveAgentSpec, saveSkill, setSkillStatus, skillEditedByOwner, skillHeld, skillWriter } from "../../../kernel/agent/prompt/specs.ts";
import { fileHistory } from "../../../core/git.ts";
import { canAccessRun, runAudience } from "../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { notifyHost } from "../../../kernel/asks/notify.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { beforeBehavior, noteBehavior, UNDO_DAYS, type ReviewRef } from "../behavior-changes.ts";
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
 * `also`: other profiles to mount it on. `quiet`: the caller tells the owner about several at once.
 * With the skills module off nothing is written, nor kept as a proposal: the skill catalog is closed.
 */
export function applyReviewSkill(ctx: Actor, input: { target: string; title: string; reason: string; content: unknown; effect?: string; why?: string }, opts: { proposalId?: string; also?: string[]; quiet?: boolean } = {}) {
  const { app } = ctx;
  if (!moduleEnabled("skills")) throw new HttpError(409, "技能模块已关闭，技能的改动不生效：打开技能模块后再提");
  if (!profileExists(app, input.target)) throw new HttpError(404, `没有 Agent 档案或内置角色 ${input.target}`);
  const s = proposalContent.skill.parse(input.content);
  const said = mayPropose(app, OWNER, "profile", proposalTarget({ ...input, kind: "skill" }), contentVersion(JSON.stringify(s)));
  if (!said.ok) throw new HttpError(409, `${said.why}：同样的改动不再做，内容变了才可以`);
  // Taken back from its notice, whoever had made it (behavior-changes.ts).
  const taken = mayPropose(app, OWNER, "skill", s.name, contentVersion(s.body.trim()));
  if (!taken.ok) throw new HttpError(409, `本人 ${taken.at.slice(0, 10)} 撤回过技能 ${s.name} 的这类改动：一个月内不再做同样的`);
  const prev = findSkill(app, s.name);
  // Switched off by the owner: a review does not rewrite it back into use.
  if (prev && skillHeld(app, s.name)) throw new HttpError(409, `本人停用了技能 ${s.name}，复盘不改它`);
  // The text there is the owner's own hand: a review's whole new text does not replace it by itself. It waits as a proposal that says why.
  if (prev && skillEditedByOwner(app, s.name)) {
    const reason = input.reason.includes(OWNER_EDITED) ? input.reason : `${OWNER_EDITED}\n\n${input.reason}`.trim();
    const id = opts.proposalId ?? createProposal(app, { target: input.target, kind: "skill", title: input.title, reason, content: s, runId: ctx.runId });
    if (opts.proposalId) run(app.db, "update profile_proposals set reason = ? where id = ?", reason, id);
    return { id, askId: null, name: s.name, created: false, mounted: [] as string[], waits: OWNER_EDITED };
  }
  const skill = { kind: "skill", id: s.name } as const;
  const before = beforeBehavior(ctx, skill);
  saveSkill(app, { name: s.name, description: s.description, body: s.body, status: "active", runId: ctx.runId }, "agent");
  const id = opts.proposalId ?? createProposal(app, { target: input.target, kind: "skill", title: input.title, reason: input.reason, content: s, runId: ctx.runId });
  const refs: ReviewRef[] = [];
  let mountNote: { profile: string; before: ReturnType<typeof beforeBehavior> } | null = null;
  for (const profile of [...new Set([input.target, ...(opts.also ?? [])])]) {
    if (!profileExists(app, profile)) continue;
    const prior = beforeBehavior(ctx, { kind: isBuiltinRole(profile) ? "role" : "agent", id: profile });
    let mounted = false;
    const add = (skills: string[]) => (skills.includes(s.name) ? skills : ((mounted = true), [...skills, s.name]));
    if (isBuiltinRole(profile)) updateRoleMeta(app, profile, (m) => ({ ...m, skills: add(m.skills) }), "agent");
    else { const next = add(findAgentSpec(app, profile)!.skills); if (mounted) saveAgentSpec(app, { name: profile, skills: next }, "agent"); }
    refs.push({ id, target: profile, mounted });
    if (mounted) mountNote ??= { profile, before: prior };
  }
  run(app.db, "update profile_proposals set status = 'applied', resolved_at = ?, resolved_by = 'review' where id = ?", now(), id);
  const users = refs.filter((r) => r.mounted).map((r) => `「${r.target}」`);
  const effect = `${(input.effect?.trim() || input.title.trim()).replace(/([^。！？.!?）)])$/, "$1。")}${users.length ? `\n\n已挂到${users.join("、")}。` : ""}`;
  const words = { change_effect: effect, change_reason: input.why };
  let askId = noteBehavior(ctx, skill, s.name, before, words, [], { reviews: refs, quiet: opts.quiet });
  // The same text as before, newly mounted: the mount is what changed.
  if (!askId && mountNote) askId = noteBehavior(ctx, { kind: isBuiltinRole(mountNote.profile) ? "role" : "agent", id: mountNote.profile }, mountNote.profile, mountNote.before,
    { change_effect: `「${mountNote.profile}」以后可以用技能「${s.name}」。`, change_reason: input.why }, [], { reviews: refs, quiet: opts.quiet });
  return { id, askId: askId ?? null, name: s.name, created: !prev, mounted: refs.filter((r) => r.mounted).map((r) => r.target), waits: null as string | null };
}

/**
 * A whole new text for a skill whose text is the owner's own hand, from a run that was not acting on
 * the owner's word (save_skill in a nightly tidy-up, a rule's handling): kept as the one proposal
 * waiting for that skill and profile, which a later such write refines. Adopted, it is mounted on `target`.
 */
export function holdSkillForOwner(app: App, input: { target: string; name: string; description: string; body: string; effect?: string; why?: string; runId: string | null }) {
  const title = truncate((input.effect?.trim() || input.description).replace(/\s+/g, " ").trim(), 160);
  const same = one<{ id: string; title: string }>(app.db, `select id, title from profile_proposals where status = 'pending' and kind = 'skill' and target = ? and json_extract(body, '$.name') = ? and instr(reason, ?) = 1 order by created_at desc limit 1`, input.target, input.name, OWNER_EDITED);
  const id = createProposal(app, { target: input.target, kind: "skill", title: same?.title ?? title, reason: [OWNER_EDITED, input.why?.trim()].filter(Boolean).join("\n\n"),
    content: { name: input.name, description: input.description, body: input.body }, runId: input.runId });
  if (same && same.title !== title) run(app.db, "update profile_proposals set title = ? where id = ?", title, id);
  return id;
}

/** The owner took a review's change back from its notice: the proposals behind it count as declined (the same text is not made again), and what it mounted comes off. */
export function reviewChangeUndone(app: App, refs: ReviewRef[], skill: string) {
  for (const r of refs) {
    const p = one<{ target: string; kind: string; title: string; body: string }>(app.db, "select target, kind, title, body from profile_proposals where id = ?", r.id);
    if (p) {
      run(app.db, "update profile_proposals set status = 'rejected', resolved_at = ?, resolved_by = 'undo' where id = ? and status = 'applied'", now(), r.id);
      recordChoice(app, { userId: OWNER, kind: "profile", target: proposalTarget(p), version: profileBodyVersion("skill", p.body), choice: "drop", via: "undo" });
    }
    if (!r.mounted) continue;
    try { attachSkills(app, r.target, [], [skill]); } catch { /* the profile is gone */ }
  }
}

const ADOPTED_KEY = "review_skills_direct_at";
/**
 * Once, at the first start with reviews' skill changes taking effect at once: the ones still
 * waiting for the owner take effect the same way, and one notice says which and what each
 * changes (not one notice each). Several for the same skill: the newest text is the one used, the
 * profiles of all of them get it. Left as proposals: a skill the owner switched off, wrote or
 * edited themselves, or that was changed after the proposal was made. Prompt and settings proposals are not touched.
 * Skipped while the skills module is off: done at the first start with it on.
 */
export function adoptPendingReviewSkills(app: App) {
  if (!moduleEnabled("skills") || one(app.db, "select 1 from kv where key = ?", ADOPTED_KEY)) return null;
  const rows = all<{ id: string; target: string; title: string; reason: string; body: string; run_id: string | null; created_at: string }>(app.db,
    `select p.id, p.target, p.title, coalesce(p.reason, '') reason, p.body, p.run_id, p.created_at from profile_proposals p
     where p.kind = 'skill' and p.status = 'pending' and exists (select 1 from runs r where r.id = p.run_id and r.kind = 'profile-review') order by p.created_at, p.id`);
  const groups = new Map<string, typeof rows>();
  const { userId } = hostAccount(app), viewer = runAudience(app, userId);
  for (const p of rows) {
    if (viewer && p.run_id && !canAccessRun(app, userId, p.run_id, "runs.view", viewer)) continue;
    const s = proposalContent.skill.safeParse(JSON.parse(p.body));
    if (s.success) groups.set(s.data.name, [...(groups.get(s.data.name) ?? []), p]);
  }
  const done: string[] = [], left: string[] = [];
  for (const [name, list] of groups) {
    const p = list.at(-1)!, older = list.slice(0, -1);
    const line = (text: string) => `- 技能「${name}」：${truncate(text.replace(/\s+/g, " ").trim(), 120)}`;
    try {
      if (findSkill(app, name)) {
        const last = fileHistory(app.libraryDir, `_skills/${name}/SKILL.md`, 1)[0];
        if (last && Date.parse(last.at) > Date.parse(p.created_at)) { left.push(line("提议之后这个技能又改过，没有覆盖")); continue; }
      }
      const r = applyReviewSkill({ app, runId: p.run_id, actor: "agent" }, { target: p.target, title: p.title, reason: p.reason, content: JSON.parse(p.body) },
        { proposalId: p.id, also: older.map((o) => o.target), quiet: true });
      if (r.waits) { left.push(line(r.waits)); continue; }
      // Earlier texts for the same skill gave way to this one.
      for (const o of older) run(app.db, "update profile_proposals set status = 'expired', resolved_at = ?, resolved_by = 'superseded' where id = ? and status = 'pending'", now(), o.id);
      if (r.askId) done.push(`${line(p.title)}${r.mounted.length ? `（${r.created ? "新技能，" : ""}挂到 ${r.mounted.join("、")}）` : r.created ? "（新技能）" : ""}`);
    } catch (e) {
      left.push(line(e instanceof HttpError ? e.message : "没能保存"));
    }
  }
  run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", ADOPTED_KEY, now());
  if (done.length || left.length) notifyHost(app, {
    title: done.length ? `复盘提的 ${done.length} 条技能改动已经生效` : `复盘提的 ${left.length} 条技能改动仍等你定`,
    body: [
      ...(done.length ? [`${done.length} 个技能按复盘的提议改了，已经在用：`, done.join("\n"), `复盘提的技能改动以后都这样直接生效、事后告诉你。哪条不对，${UNDO_DAYS} 天内在 Agent 页的「技能」里从“最近的改动”点开撤回。`] : []),
      ...(left.length ? [`没有自动生效、仍在 Agent 页等你采纳的 ${left.length} 条：`, left.join("\n")] : []),
    ].join("\n\n"),
    urgency: "later", link: "#/agents?tab=skills",
  });
  return { applied: done.length, left: left.length };
}

const DRAFTS_KEY = "draft_skills_direct_at";
/** A long list in a notice: the first dozen lines, the rest counted. */
const some = (lines: string[], n = 12) => [...lines.slice(0, n), ...(lines.length > n ? [`- 另有 ${lines.length - n} 个`] : [])].join("\n");
/** The run that wrote a draft: the one its notice names, else the nightly tidy-up that was running when its text was committed. */
function draftRun(app: App, name: string) {
  const noted = one<{ run: string | null }>(app.db, `select json_extract(context,'$.change.runIds[0]') run from asks where json_extract(context,'$.handler') = 'behavior-change' and json_extract(context,'$.changeKey') = ?
    order by created_at desc limit 1`, `skill:${name}`)?.run;
  if (noted && one(app.db, "select 1 from runs where id = ?", noted)) return noted;
  const wrote = fileHistory(app.libraryDir, `_skills/${name}/SKILL.md`, 20).find((c) => c.message.startsWith("agent: "));
  const at = wrote ? new Date(Date.parse(wrote.at)).toISOString() : null;
  return at ? one<{ id: string }>(app.db, "select id from runs where kind = 'dream' and started_at <= ? and coalesce(finished_at, ?) >= ? order by started_at desc limit 1", at, at, at)?.id ?? null : null;
}
/**
 * Once, at the first start with agents' skills taking effect when saved: the drafts agents wrote
 * before (a nightly tidy-up's, the assistant's in a conversation), which waited for two replay wins
 * or `/approve`, are switched on, and one notice lists them. Each is a change of the run that wrote
 * it (when that is known), so it is marked as the assistant's and can be taken back. Left as they
 * are: a draft the owner switched off, one whose text is the owner's own hand, one omem or a plugin
 * put there (its source decides), one nobody can say who wrote. Skipped while the skills module is off: done
 * at the first start with it on.
 */
export function adoptDraftSkills(app: App) {
  if (!moduleEnabled("skills") || one(app.db, "select 1 from kv where key = ?", DRAFTS_KEY)) return null;
  const done: string[] = [], left: string[] = [];
  for (const s of listSkills(app, { includeDrafts: true })) {
    if (s.status !== "draft" || skillHeld(app, s.name)) continue;
    const line = (text: string) => `- 技能「${s.name}」：${truncate(text.replace(/\s+/g, " ").trim(), 120)}`;
    try {
      const writer = skillWriter(app, s.name);
      if (writer !== "agent") { left.push(line(writer === "owner" ? "正文是你自己写或改过的" : writer === "seed" ? "是插件或内置带来的草稿，启用与否跟着它的来源" : "看不出是谁写的")); continue; }
      const ctx = { app, runId: draftRun(app, s.name), actor: "agent" as const };
      const skill = { kind: "skill", id: s.name } as const;
      const before = beforeBehavior(ctx, skill);
      setSkillStatus(app, s.name, "active", "agent");
      noteBehavior(ctx, skill, s.name, before, { change_effect: `开始用了：${s.description}`, change_reason: "提炼出来以后一直是草稿，现在助手自己提炼的技能直接生效" }, [], { quiet: true });
      done.push(line(ctx.runId ? s.description : `${s.description}（查不到是哪一轮写的，这一个不想要就在技能页停用）`));
    } catch (e) {
      left.push(line(e instanceof HttpError ? e.message : "没能启用"));
    }
  }
  run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", DRAFTS_KEY, now());
  if (done.length || left.length) notifyHost(app, {
    title: done.length ? `${done.length} 个技能草稿已经启用` : `${left.length} 个技能草稿没有自动启用`,
    body: [
      ...(done.length ? [`助手以前提炼的技能先当草稿，要等夜间回放两胜或你批准才用。现在改成保存后直接生效、事后告诉你，存量的 ${done.length} 个草稿这次一起启用了：`, some(done), `哪个不想要，${UNDO_DAYS} 天内在「进化」页撤回，之后也可以在技能页停用。`] : []),
      ...(left.length ? [`没有动、还是草稿的 ${left.length} 个，要用就在技能页点“启用”：`, some(left)] : []),
    ].join("\n\n"),
    urgency: "later", link: "#/evolution",
  });
  return { applied: done.length, left: left.length };
}
