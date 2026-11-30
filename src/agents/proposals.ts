import { z } from "zod";
import type { App } from "../core/app.ts";
import { all, one, run } from "../core/db.ts";
import { HttpError, newId, now, truncate } from "../core/util.ts";
import { customizeRole, isBuiltinRole, saveRoleOverride, updateRoleMeta } from "./builtin-roles.ts";
import { DEFAULT_SPEC_TOOLS, findAgentSpec, findSkill, saveAgentSpec, saveSkill, skillEditedByOwner, skillHeld } from "./specs.ts";
import { fileHistory } from "../core/git.ts";
import { notify } from "../core/notify.ts";
import { beforeBehavior, noteBehavior, UNDO_DAYS, type ReviewRef } from "./behavior-changes.ts";
import type { ToolContext } from "./tools.ts";
import { expandTools } from "./tool-help.ts";
import { OWNER } from "../core/users.ts";
import { contentVersion, fingerprint, mayPropose, recordChoice } from "../items/choices.ts";

/** A profile change as an object of the owner's choices: the profile, the kind and the title. */
export const proposalTarget = (p: { target: string; kind: string; title: string }) => `${p.target}:${p.kind}:${fingerprint(p.title)}`;

/**
 * Changes proposed for a profile (agent spec or built-in role) by its review: a new prompt, a
 * skill to write and attach, or settings (tools, skills). They change behaviour for every later
 * run, so prompt/settings changes wait for the owner. A skill change made by the profile's review
 * itself takes effect at once and the owner is told (applyReviewSkill: the owner's standing
 * word for reviews); one proposed elsewhere waits, and may also be adopted by replay.
 */
export const proposalContent = {
  prompt: z.object({ prompt: z.string().trim().min(1).max(12000) }),
  skill: z.object({ name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/), description: z.string().trim().min(1), body: z.string().trim().min(1) }),
  settings: z.object({ add_tools: z.array(z.string()).default([]), remove_tools: z.array(z.string()).default([]), add_skills: z.array(z.string()).default([]), remove_skills: z.array(z.string()).default([]) }),
};
export type ProposalKind = keyof typeof proposalContent;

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

export function applyProposal(app: App, id: string, by = "owner") {
  const p = one<Row>(app.db, "select id, target, kind, body, status from profile_proposals where id = ?", id);
  if (!p) throw new HttpError(404, "建议不存在");
  if (p.status !== "pending") throw new HttpError(409, "这条建议已经处理过");
  const content = JSON.parse(p.body);
  const role = isBuiltinRole(p.target);
  if (p.kind === "prompt") {
    const { prompt } = proposalContent.prompt.parse(content);
    if (role) {
      const text = customizeRole(app, p.target);
      const head = /^---\n[\s\S]*?\n---\n/.exec(text)![0];
      saveRoleOverride(app, p.target, `${head}\n${prompt.trim()}\n`);
    } else saveAgentSpec(app, { name: p.target, prompt }, "user");
  } else if (p.kind === "skill") {
    const s = proposalContent.skill.parse(content);
    saveSkill(app, { name: s.name, description: s.description, body: s.body, status: "active" }, "user");
    attachSkills(app, p.target, [s.name], []);
  } else {
    const s = proposalContent.settings.parse(content);
    attachSkills(app, p.target, s.add_skills, s.remove_skills);
    if (s.add_tools.length || s.remove_tools.length) {
      const edit = (tools: string[]) => {
        // Adding a tool the list leaves out of a group takes that exclusion away (it would win over the name).
        const next = [...new Set([...tools.filter((t) => !s.remove_tools.includes(t) && !s.add_tools.some((a) => t === `-${a}`)), ...s.add_tools])];
        // A tool that comes with a whole group (`group:<id>`) is taken away by leaving it out of the group.
        const still = new Set(expandTools(next));
        return [...next, ...s.remove_tools.filter((t) => still.has(t)).map((t) => `-${t}`)];
      };
      if (role) updateRoleMeta(app, p.target, (m) => ({ ...m, tools: edit(m.tools) }), "user");
      else {
        // A profile that lists no tools runs with the default read tools: the change starts from those, not from nothing.
        const own = findAgentSpec(app, p.target)!.tools;
        saveAgentSpec(app, { name: p.target, tools: edit(own.length ? own : DEFAULT_SPEC_TOOLS) }, "user");
      }
    }
  }
  run(app.db, "update profile_proposals set status = 'applied', resolved_at = ?, resolved_by = ? where id = ?", now(), by, id);
  return { ok: true };
}

export function rejectProposal(app: App, id: string, by = "owner") {
  const r = run(app.db, "update profile_proposals set status = 'rejected', resolved_at = ?, resolved_by = ? where id = ? and status = 'pending'", now(), by, id);
  if (!r.changes) throw new HttpError(404, "没有待处理的这条建议");
  const p = one<{ target: string; kind: string; title: string; body: string }>(app.db, "select target, kind, title, body from profile_proposals where id = ?", id)!;
  recordChoice(app, { userId: OWNER, kind: "profile", target: proposalTarget(p), version: contentVersion(p.body), choice: "drop", via: by === "owner" ? "web" : by });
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
  const { todayOn } = await import("../items/today-time.ts");
  if (due.length && todayOn(app)) {
    const stamp = new Date(at).toISOString();
    for (const d of due) run(app.db, "update profile_proposals set expiry_notice_at = ? where id = ?", stamp, d.id);
  } else if (due.length) {
    const { notify } = await import("../core/notify.ts");
    const label: Record<string, string> = { prompt: "提示词", skill: "技能", settings: "设置" };
    const targets = [...new Set(due.map((d) => d.target))];
    notify(app, {
      title: `${due.length} 条档案改进建议两天内过期`,
      body: [
        ...due.slice(0, 12).map((d) => `- ${d.target} · ${label[d.kind] ?? d.kind}：${d.title}（${expiresOn(d.created_at)} 过期）`),
        ...(due.length > 12 ? [`- 另有 ${due.length - 12} 条`] : []),
        "",
        "要用的在 Agent 页采纳；不处理的到期自动过期，之后的复盘还可能再提。",
      ].join("\n"),
      link: `#/agents?tab=agents&${targets.length === 1 ? `${isBuiltinRole(targets[0]) ? "role" : "name"}=${encodeURIComponent(targets[0])}` : ""}`,
      urgency: "later",
    });
    const stamp = new Date(at).toISOString();
    for (const d of due) run(app.db, "update profile_proposals set expiry_notice_at = ? where id = ?", stamp, d.id);
  }
  return { expired, noticed: due.length };
}
