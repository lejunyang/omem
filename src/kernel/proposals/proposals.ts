import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, newId, now, truncate } from "../../core/util.ts";
import { customizeRole, isBuiltinRole, saveRoleOverride, updateRoleMeta } from "../agent/prompt/builtin-roles.ts";
import { DEFAULT_SPEC_TOOLS, findAgentSpec, findSkill, listSkills, saveAgentSpec, saveSkill, setSkillStatus, skillEditedByOwner, skillHeld, skillWriter, spaceSkillNames } from "../agent/prompt/specs.ts";
import { deletePersonalSkill, findPersonalSkill } from "../../context/skills/personal-skills.ts";
import { findSpace, updateSpace } from "../../core/spaces.ts";
import { fileHistory } from "../../core/git.ts";
import { notify } from "../asks/notify.ts";
import { beforeBehavior, noteBehavior, UNDO_DAYS, type ReviewRef } from "../../loops/improve/behavior-changes.ts";
import type { ToolContext } from "../tools/context.ts";
import { expandTools } from "../../agents/tool-help.ts";
import { OWNER, userName } from "../../core/users.ts";
import { contentVersion, fingerprint, mayPropose, recordChoice } from "../../context/items/choices.ts";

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
  /**
   * A person's own skill offered to the team (skill-share.ts, docs/v2/context/personal-skills.md 第 5 节): the team's
   * version of it as they confirmed it, whose it is (`from`, and its name among their own skills), and where
   * it would go (`to`: a space's id, or SHARE_ALL for the whole library). Its `target` is the main assistant:
   * it is not a change of one profile.
   */
  share: z.object({
    from: z.string().min(1), source: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/), name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
    description: z.string().trim().min(1), body: z.string().trim().min(1), references: z.record(z.string().regex(/^references\/.+\.md$/), z.string()).default({}),
    to: z.string().min(1), note: z.string().trim().max(500).default(""),
  }),
};
export type ProposalKind = keyof typeof proposalContent;
export type SkillShare = z.infer<typeof proposalContent.share>;
export const SHARE_ALL = "*";
/** Where a shared skill goes, in words. */
export const shareWhere = (app: App, to: string) => (to === SHARE_ALL ? "全库" : `空间「${findSpace(app, to)?.name ?? to}」`);
/** What whoever adopts a shared skill may change first: its name, its text, where it goes. */
export const shareChange = z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/), description: z.string().trim().min(1), body: z.string().trim().min(1), to: z.string().min(1) }).partial();

export function profileExists(app: App, name: string) {
  return isBuiltinRole(name) || !!findAgentSpec(app, name);
}

export function createProposal(app: App, input: { target: string; kind: ProposalKind; title: string; reason: string; content: unknown; runId: string | null }) {
  if (!profileExists(app, input.target)) throw new HttpError(404, `没有 Agent 档案或内置角色 ${input.target}`);
  const content = proposalContent[input.kind].parse(input.content);
  // Said 不要 to this change of this profile before, and it reads the same (items/choices.ts): not proposed again.
  const said = mayPropose(app, OWNER, "profile", proposalTarget(input), contentVersion(JSON.stringify(content)));
  if (!said.ok) throw new HttpError(409, `${said.why}：同样的改动不再提，内容变了才可以再提`);
  // One pending proposal per target and title: a later review refines it instead of piling up.
  const same = one<{ id: string }>(app.db, "select id from profile_proposals where target = ? and kind = ? and title = ? and status = 'pending'", input.target, input.kind, input.title);
  const id = same?.id ?? newId("pp");
  run(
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

type Row = { id: string; target: string; kind: ProposalKind; body: string; status: string };

export function applyProposal(app: App, id: string, by = "owner", change?: z.infer<typeof shareChange>) {
  const p = one<Row>(app.db, "select id, target, kind, body, status from profile_proposals where id = ?", id);
  if (!p) throw new HttpError(404, "建议不存在");
  if (p.status !== "pending") throw new HttpError(409, "这条建议已经处理过");
  let content = JSON.parse(p.body);
  if (p.kind === "share" && change && Object.values(change).some((v) => v !== undefined)) {
    // Adopted with a change of name, text or place: what was adopted is what the proposal keeps.
    content = proposalContent.share.parse({ ...content, ...Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined)) });
    run(app.db, "update profile_proposals set body = ? where id = ?", JSON.stringify(content), id);
  }
  applyProposalContent(app, p.target, p.kind, content, p.id);
  run(app.db, "update profile_proposals set status = 'applied', resolved_at = ?, resolved_by = ? where id = ?", now(), by, id);
  return { ok: true };
}

/** Put a proposal's content into use on its profile: as it was proposed, or the version of it the owner asked for (evolution.ts reviseProposal). */
export function applyProposalContent(app: App, target: string, kind: ProposalKind, content: unknown, adopted?: string) {
  const role = isBuiltinRole(target);
  if (kind === "prompt") {
    const { prompt } = proposalContent.prompt.parse(content);
    if (role) {
      const text = customizeRole(app, target);
      const head = /^---\n[\s\S]*?\n---\n/.exec(text)![0];
      saveRoleOverride(app, target, `${head}\n${prompt.trim()}\n`);
    } else saveAgentSpec(app, { name: target, prompt }, "user");
  } else if (kind === "skill") {
    const s = proposalContent.skill.parse(content);
    // The commit says it was adopted: the owner agreed to this text, they did not write it (specs.ts skillWriter).
    saveSkill(app, { name: s.name, description: s.description, body: s.body, status: "active", ...(adopted ? { adopted } : {}) }, "user");
    if (s.attach !== false) attachSkills(app, target, [s.name], []);
    if (s.from && adopted) notify(app, { userId: s.from, title: `你对团队技能「${s.name}」提的改动被采纳了`, body: "新的做法已经生效。", urgency: "later" });
  } else if (kind === "share") {
    const s = proposalContent.share.parse(content);
    const space = s.to === SHARE_ALL ? null : findSpace(app, s.to);
    if (s.to !== SHARE_ALL && (!space || space.kind === "personal")) throw new HttpError(400, `没有可以放的空间 ${s.to}：换成一个团队空间，或 ${SHARE_ALL}（全库）`);
    if (findSkill(app, s.name)) throw new HttpError(409, `团队里已经有名为 ${s.name} 的技能：换一个名字再采纳`);
    saveSkill(app, { name: s.name, description: s.description, body: s.body, files: s.references, status: "active", ...(adopted ? { adopted } : {}) }, "user");
    if (space && !spaceSkillNames(space.settings).includes(s.name)) updateSpace(app, space.id, { settings: { ...space.settings, skills: [...spaceSkillNames(space.settings), s.name] } });
    // One copy: the person's own goes once the team has it.
    if (findPersonalSkill(app, s.from, s.source)) deletePersonalSkill(app, s.from, s.source, "user");
    if (adopted) notify(app, { userId: s.from, title: `你提给团队的技能「${s.name}」被采纳了`, body: `现在是${shareWhere(app, s.to)}的技能，你自己那份已经收掉；以后想改它的做法，照常和助手说。`, urgency: "later" });
  } else {
    const s = proposalContent.settings.parse(content);
    attachSkills(app, target, s.add_skills, s.remove_skills);
    if (s.add_tools.length || s.remove_tools.length) {
      const edit = (tools: string[]) => {
        // Adding a tool the list leaves out of a group takes that exclusion away (it would win over the name).
        const next = [...new Set([...tools.filter((t) => !s.remove_tools.includes(t) && !s.add_tools.some((a) => t === `-${a}`)), ...s.add_tools])];
        // A tool that comes with a whole group (`group:<id>`) is taken away by leaving it out of the group.
        const still = new Set(expandTools(next));
        return [...next, ...s.remove_tools.filter((t) => still.has(t)).map((t) => `-${t}`)];
      };
      if (role) updateRoleMeta(app, target, (m) => ({ ...m, tools: edit(m.tools) }), "user");
      else {
        // A profile that lists no tools runs with the default read tools: the change starts from those, not from nothing.
        const own = findAgentSpec(app, target)!.tools;
        saveAgentSpec(app, { name: target, tools: edit(own.length ? own : DEFAULT_SPEC_TOOLS) }, "user");
      }
    }
  }
}

export function rejectProposal(app: App, id: string, by = "owner", reason?: string) {
  const r = run(app.db, "update profile_proposals set status = 'rejected', resolved_at = ?, resolved_by = ? where id = ? and status = 'pending'", now(), by, id);
  if (!r.changes) throw new HttpError(404, "没有待处理的这条建议");
  const p = one<{ target: string; kind: string; title: string; body: string }>(app.db, "select target, kind, title, body from profile_proposals where id = ?", id)!;
  recordChoice(app, { userId: OWNER, kind: "profile", target: proposalTarget(p), version: contentVersion(p.body), choice: "drop", via: by === "owner" ? "web" : by });
  if (p.kind === "skill") {
    const s = proposalContent.skill.safeParse(JSON.parse(p.body));
    if (s.success && s.data.from) notify(app, { userId: s.data.from, title: `你对团队技能「${s.data.name}」提的改动没有被采纳`, body: reason?.trim() ? `${userName(app, OWNER)}说：${reason.trim()}` : "技能保持原样。", urgency: "later" });
  }
  if (p.kind === "share") {
    // The person who offered it hears what became of it; their own skill stays theirs.
    const s = proposalContent.share.safeParse(JSON.parse(p.body));
    if (s.success) notify(app, { userId: s.data.from, title: `你提给团队的技能「${s.data.name}」没有被采纳`, body: [reason?.trim() && `${userName(app, OWNER)}说：${reason.trim()}`, "它还是你自己的技能，照常能用；内容改过之后可以再提。"].filter(Boolean).join("\n"), urgency: "later" });
  }
  return { ok: true };
}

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
 */
export function applyReviewSkill(ctx: Actor, input: { target: string; title: string; reason: string; content: unknown; effect?: string; why?: string }, opts: { proposalId?: string; also?: string[]; quiet?: boolean } = {}) {
  const { app } = ctx;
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
      recordChoice(app, { userId: OWNER, kind: "profile", target: proposalTarget(p), version: contentVersion(p.body), choice: "drop", via: "undo" });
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
 */
export function adoptPendingReviewSkills(app: App) {
  if (one(app.db, "select 1 from kv where key = ?", ADOPTED_KEY)) return null;
  const rows = all<{ id: string; target: string; title: string; reason: string; body: string; run_id: string | null; created_at: string }>(app.db,
    `select p.id, p.target, p.title, coalesce(p.reason, '') reason, p.body, p.run_id, p.created_at from profile_proposals p
     where p.kind = 'skill' and p.status = 'pending' and exists (select 1 from runs r where r.id = p.run_id and r.kind = 'profile-review') order by p.created_at, p.id`);
  const groups = new Map<string, typeof rows>();
  for (const p of rows) {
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
  if (done.length || left.length) notify(app, {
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
 * put there (its source decides), one nobody can say who wrote.
 */
export function adoptDraftSkills(app: App) {
  if (one(app.db, "select 1 from kv where key = ?", DRAFTS_KEY)) return null;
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
  if (done.length || left.length) notify(app, {
    title: done.length ? `${done.length} 个技能草稿已经启用` : `${left.length} 个技能草稿没有自动启用`,
    body: [
      ...(done.length ? [`助手以前提炼的技能先当草稿，要等夜间回放两胜或你批准才用。现在改成保存后直接生效、事后告诉你，存量的 ${done.length} 个草稿这次一起启用了：`, some(done), `哪个不想要，${UNDO_DAYS} 天内在「进化」页撤回，之后也可以在技能页停用。`] : []),
      ...(left.length ? [`没有动、还是草稿的 ${left.length} 个，要用就在技能页点“启用”：`, some(left)] : []),
    ].join("\n\n"),
    urgency: "later", link: "#/evolution",
  });
  return { applied: done.length, left: left.length };
}

/** Attach / detach skills on a spec or a built-in role. */
export function attachSkills(app: App, target: string, add: string[], remove: string[], actor: "user" | "agent" = "user") {
  if (!add.length && !remove.length) return;
  const edit = (skills: string[]) => [...new Set([...skills.filter((x) => !remove.includes(x)), ...add])];
  if (isBuiltinRole(target)) updateRoleMeta(app, target, (m) => ({ ...m, skills: edit(m.skills) }), actor);
  else {
    const spec = findAgentSpec(app, target);
    if (!spec) throw new HttpError(404, `没有 Agent 档案 ${target}`);
    saveAgentSpec(app, { name: target, skills: edit(spec.skills) }, actor);
  }
}


/** Pending proposals expire this many days after they were made (or last refined by a review). */
export const PROPOSAL_DAYS = 14;
/** The owner hears about it this many days before. */
export const PROPOSAL_NOTICE_DAYS = 2;

export function proposalExpiresAt(createdAt: string) {
  return new Date(Date.parse(createdAt) + PROPOSAL_DAYS * 86400_000).toISOString();
}

/**
 * Nightly: pending proposals older than 14 days become "expired" (they can be proposed again by a
 * later review); those that will expire within two days are announced once, in one notification.
 * Nothing expires unannounced: one past 14 days that was never announced (made before this check
 * existed, or while the service was off) is announced now and expires two days later.
 * There is no cap on how many may be pending.
 */
export async function expireProposals(app: App, at = Date.now()) {
  const cutoff = new Date(at - PROPOSAL_DAYS * 86400_000).toISOString();
  const soon = new Date(at - (PROPOSAL_DAYS - PROPOSAL_NOTICE_DAYS) * 86400_000).toISOString();
  const told = new Date(at - PROPOSAL_NOTICE_DAYS * 86400_000).toISOString();
  const keepSkill = `and not (kind = 'skill' and
    (select count(*) from replay_effects e where e.target_kind = 'skill' and e.target_id = 'proposal:' || profile_proposals.id and e.effect = 'helped' and e.status = 'applied') between 1 and ?)`;
  const keepBelow = app.config.replay.skills.adoptAfter === 0 ? 2147483647 : app.config.replay.skills.adoptAfter - 1;
  const expired = run(app.db, `update profile_proposals set status = 'expired', resolved_at = ?, resolved_by = 'system' where status = 'pending' and created_at < ? and expiry_notice_at <= ? ${keepSkill}`, new Date(at).toISOString(), cutoff, told, keepBelow).changes;
  // Announced now: two days from now at the earliest.
  const expiresOn = (created: string) => new Date(Math.max(Date.parse(proposalExpiresAt(created)), at + PROPOSAL_NOTICE_DAYS * 86400_000)).toISOString().slice(0, 10);
  const due = all<{ id: string; target: string; kind: string; title: string; created_at: string }>(
    app.db,
    `select id, target, kind, title, created_at from profile_proposals where status = 'pending' and created_at < ? and expiry_notice_at is null ${keepSkill} order by target, created_at`,
    soon, keepBelow,
  );
  // With 今天 on, the morning card lists them with the day each expires (items/today.ts profilePart).
  const { todayOn } = await import("../../context/items/today-time.ts");
  if (due.length && todayOn(app)) {
    const stamp = new Date(at).toISOString();
    for (const d of due) run(app.db, "update profile_proposals set expiry_notice_at = ? where id = ?", stamp, d.id);
  } else if (due.length) {
    const { notify } = await import("../asks/notify.ts");
    const label: Record<string, string> = { prompt: "提示词", skill: "技能", settings: "设置" };
    const targets = [...new Set(due.map((d) => d.target))];
    notify(app, {
      title: `${due.length} 条档案改进建议两天内过期`,
      body: [
        ...due.slice(0, 12).map((d) => `- ${d.target} · ${label[d.kind] ?? d.kind}：${d.title}（${expiresOn(d.created_at)} 过期）`),
        ...(due.length > 12 ? [`- 另有 ${due.length - 12} 条`] : []),
        "",
        "要用的在「进化」页采纳；不处理的到期自动过期，之后的复盘还可能再提。",
      ].join("\n"),
      link: `#/agents?tab=agents&${targets.length === 1 ? `${isBuiltinRole(targets[0]) ? "role" : "name"}=${encodeURIComponent(targets[0])}` : ""}`,
      urgency: "later",
    });
    const stamp = new Date(at).toISOString();
    for (const d of due) run(app.db, "update profile_proposals set expiry_notice_at = ? where id = ?", stamp, d.id);
  }
  return { expired, noticed: due.length };
}
