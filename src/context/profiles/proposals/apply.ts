import type { z } from "zod";
import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import { canReadRun } from "../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { HttpError, now } from "../../../core/util.ts";
import { customizeRole, isBuiltinRole, saveRoleOverride, updateRoleMeta } from "../../../kernel/agent/prompt/builtin-roles.ts";
import { DEFAULT_SPEC_TOOLS, findAgentSpec, saveAgentSpec, saveSkill } from "../../../kernel/agent/prompt/specs.ts";
import { registerAskAction } from "../../../kernel/asks/handlers.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { applyShare, authorizeShare, closeShareReview, prepareShare, notifyShareRejection, shareChange, offeredVersion } from "../../skills/share/apply.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { expandTools } from "../../../agents/tool-help.ts";
import { OWNER, userName } from "../../../core/users.ts";
import { recordChoice } from "../../items/choices.ts";
import { profileBodyVersion, proposalContent, proposalTarget, type ProposalKind } from "./store.ts";
import { decidedByCapability, decidesProfileChanges, decidesProfileKind } from "./deciders.ts";

type Row = { id: string; target: string; kind: ProposalKind; body: string; status: string; run_id: string | null };
type Decider = string | { replayId: string };

async function routedRun(app: App, runId: string) {
  try { return await canReadRun(app, (await hostAccount(app)).userId, runId); } catch { return false; }
}

/** A replay marker describes the outcome. The account authorizing it is still the host's. */
async function decidedBy(app: App, actor: Decider, p: Pick<Row, "kind" | "run_id">) {
  if (typeof actor !== "string" && p.kind !== "skill") throw new HttpError(409, "试用只能处理技能改动");
  const userId = typeof actor === "string" ? actor : (await hostAccount(app)).userId;
  // A personal share is authorized separately by the offer and its original recipients.
  if (p.kind !== "share") {
    // A prompt or settings change reaches its deciders as it reaches the owner (list.ts routedProposalSource), even from a run they cannot read.
    if (p.run_id && !await canReadRun(app, userId, p.run_id) && !(decidedByCapability(p.kind) && await decidesProfileChanges(app, userId) && await routedRun(app, p.run_id)))
      throw new HttpError(404, "建议不存在");
    if (!await decidesProfileKind(app, userId, p.kind)) throw new HttpError(403, "你不能决定档案提议");
  }
  return typeof actor === "string" ? actor : `replay:${actor.replayId}`;
}

registerAskAction("skill-share", async (app, ask, ctx) => {
  if (!ask.answeredBy || typeof ctx.shareProposal !== "string" || (ask.choice !== 0 && ask.choice !== 1))
    throw new HttpError(400, "请选择采纳或不采纳");
  if (ask.choice === 0) await applyProposal(app, ctx.shareProposal, ask.answeredBy, undefined, ask.id);
  else await rejectProposal(app, ctx.shareProposal, ask.answeredBy, undefined, ask.id);
  return ask.choice === 0 ? "已采纳，已通知提议人" : "未采纳，个人技能保持原样";
});

export async function applyProposal(app: App, id: string, actor: Decider, change?: z.infer<typeof shareChange>, askId?: string) {
  const p = await one<Row>(app.db, "select id, target, kind, body, status, run_id from profile_proposals where id = ?", id);
  if (!p) throw new HttpError(404, "建议不存在");
  const by = await decidedBy(app, actor, p);
  if (p.status !== "pending") throw new HttpError(409, "这条建议已经处理过");
  let content = JSON.parse(p.body);
  if (askId && p.kind !== "share") throw new HttpError(409, "技能提议不匹配");
  if (p.kind === "share") {
    content = await prepareShare(app, id, content, by, change, askId);
  }
  await applyProposalContent(app, p.target, p.kind, content, p.id, by);
  await run(app.db, "update profile_proposals set body=?, status='applied', resolved_at=?, resolved_by=? where id=?", JSON.stringify(content), now(), by, id);
  if (p.kind === "share" && !askId) await closeShareReview(app, id, "技能已采纳");
  return { ok: true };
}

/** Put a proposal's content into use on its profile: as it was proposed, or the version of it the owner asked for (evolution.ts reviseProposal). */
export async function applyProposalContent(app: App, target: string, kind: ProposalKind, content: unknown, adopted?: string, by?: string) {
  const role = isBuiltinRole(target);
  if (kind === "prompt") {
    const { prompt } = proposalContent.prompt.parse(content);
    if (role) {
      const text = customizeRole(app, target);
      const head = /^---\n[\s\S]*?\n---\n/.exec(text)![0];
      saveRoleOverride(app, target, `${head}\n${prompt.trim()}\n`);
    } else saveAgentSpec(app, { name: target, prompt }, "user");
  } else if (kind === "skill") {
    // A skill's text goes into the skill catalog: with the skills module off the proposal waits, it is not half taken (profile without the skill).
    if (!moduleEnabled("skills")) throw new HttpError(409, "技能模块已关闭：技能的提议打开技能模块后再采纳");
    const s = proposalContent.skill.parse(content);
    // The commit says it was adopted: the owner agreed to this text, they did not write it (specs.ts skillWriter).
    await saveSkill(app, { name: s.name, description: s.description, body: s.body, status: "active", ...(adopted ? { adopted } : {}) }, "user");
    if (s.attach !== false) attachSkills(app, target, [s.name], []);
    if (s.from && adopted) await notify(app, { userId: s.from, title: `你对团队技能「${s.name}」提的改动被采纳了`, body: "新的做法已经生效。", urgency: "later" });
  } else if (kind === "share") {
    await applyShare(app, content, adopted, by);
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

export async function rejectProposal(app: App, id: string, actor: Decider, reason?: string, askId?: string) {
  const p = await one<Pick<Row, "target" | "kind" | "body" | "run_id"> & { title: string }>(app.db, "select target, kind, title, body, run_id from profile_proposals where id = ?", id);
  if (!p || (askId && p.kind !== "share")) throw new HttpError(404, "没有这条建议");
  const by = await decidedBy(app, actor, p);
  if (p.kind === "share") await authorizeShare(app, id, proposalContent.share.parse(JSON.parse(p.body)), by, askId);
  const r = await run(app.db, "update profile_proposals set status = 'rejected', resolved_at = ?, resolved_by = ? where id = ? and status = 'pending'", now(), by, id);
  if (!r.changes) throw new HttpError(404, "没有待处理的这条建议");
  const version = p.kind === "share" ? offeredVersion(proposalContent.share.parse(JSON.parse(p.body))) : profileBodyVersion(p.kind, p.body);
  await recordChoice(app, { userId: p.kind === "share" ? by : OWNER, kind: "profile", target: proposalTarget(p), version, choice: "drop", via: askId ? "ask" : by === "owner" || p.kind === "share" ? "web" : by });
  if (p.kind === "skill") {
    const s = proposalContent.skill.safeParse(JSON.parse(p.body));
    if (s.success && s.data.from) await notify(app, { userId: s.data.from, title: `你对团队技能「${s.data.name}」提的改动没有被采纳`, body: reason?.trim() ? `${await userName(app, OWNER)}说：${reason.trim()}` : "技能保持原样。", urgency: "later" });
  }
  if (p.kind === "share") {
    if (!askId) await closeShareReview(app, id, "提议未采纳");
    await notifyShareRejection(app, JSON.parse(p.body), by, reason);
  }
  return { ok: true };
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
