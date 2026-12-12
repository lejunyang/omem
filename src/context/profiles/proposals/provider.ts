import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import type { Proposal, ProposalCaller, ProposalDiff, ProposalKind, ProposalQuery } from "../../../kernel/proposals/types.ts";
import { decodeProposalCursor, encodeProposalCursor, ProposalConflictError } from "../../../kernel/proposals/repository.ts";
import { applyOverlay, isBuiltinRole, parseRoleText, roleOverlay, roleOverrideText, roleSourceText, roleTools } from "../../../kernel/agent/prompt/builtin-roles.ts";
import { DEFAULT_SPEC_TOOLS, findAgentSpec, findSkill } from "../../../kernel/agent/prompt/specs.ts";
import { contentVersion } from "../../items/choices.ts";
import { applyProposal, rejectProposal } from "./apply.ts";
import { canReadProfileDetails, PROPOSAL_DAYS, proposalContent, type ProposalKind as ProfileKind } from "./store.ts";

type Row = {
  id: string; target: string; kind: Exclude<ProfileKind, "share">; title: string; body: string; reason: string;
  status: "pending" | "applied" | "rejected" | "expired"; run_id: string | null; created_at: string;
  resolved_by: string | null; resolved_at: string | null; run_user: string | null;
};
const select = `select p.id,p.target,p.kind,p.title,p.body,p.reason,p.status,p.run_id,p.created_at,
  p.resolved_by,p.resolved_at,r.user_id run_user from profile_proposals p left join runs r on r.id=p.run_id`;
const kindId = "profile.change";

/** Profile text is private; a member can read only the team-skill change they submitted. */
function visibility(userId: string): { sql: string; params: string[] } {
  return canReadProfileDetails(userId) ? { sql: "p.kind <> 'share'", params: [] }
    : { sql: "p.kind = 'skill' and json_extract(p.body,'$.from') = ?", params: [userId] };
}
function readRow(app: App, id: string, caller: ProposalCaller): Row {
  const visible = visibility(caller.userId);
  const row = one<Row>(app.db, `${select} where p.id=? and ${visible.sql}`, id, ...visible.params);
  if (!row) throw new HttpError(404, "没有这条档案提议");
  return row;
}
function proposal(row: Row, caller: ProposalCaller): Proposal {
  const content = JSON.parse(row.body);
  const from = row.kind === "skill" ? content.from as string | undefined : undefined;
  const userId = from ?? row.run_user;
  // Original-table system markers describe a resolution; they are not people.
  const by = row.resolved_by && !["review", "system", "undo", "revised", "superseded"].includes(row.resolved_by)
    && !row.resolved_by.startsWith("replay:") ? row.resolved_by : null;
  return {
    ref: { kind: kindId, id: row.id }, from: { level: "library" }, to: { level: "library" },
    title: row.title, change: { target: row.target, kind: row.kind, content },
    origin: { type: from ? "human" : row.run_id ? "agent" : "human", userId,
      runId: canReadProfileDetails(caller.userId) || row.run_user === caller.userId ? row.run_id : null },
    evidence: { refs: [] }, state: row.status, nativeState: row.status,
    version: contentVersion(JSON.stringify([row.target, row.kind, row.title, row.body, row.reason, row.status, row.created_at, row.resolved_at, row.resolved_by])),
    decision: { action: "agents.manage" }, decided: by && row.resolved_at ? { by, at: row.resolved_at } : null,
    expiresAt: new Date(Date.parse(row.created_at) + PROPOSAL_DAYS * 86400_000).toISOString(), undoUntil: null,
    resultRefs: row.status === "applied" ? [row.kind === "skill" ? `skill:${content.name}` : `${isBuiltinRole(row.target) ? "role" : "agent"}:${row.target}`] : [],
    createdAt: row.created_at,
  };
}
async function list(app: App, query: ProposalQuery, caller: ProposalCaller) {
  if (query.kind !== undefined && query.kind !== kindId || query.space !== undefined) return { entries: [], next: null };
  const visible = visibility(caller.userId), where = [visible.sql], params = [...visible.params];
  if (query.state !== undefined) { where.push("p.status=?"); params.push(query.state); }
  if (query.cursor !== undefined) {
    const cursor = decodeProposalCursor(query.cursor);
    where.push("(p.created_at < ? or (p.created_at = ? and (? < ? or (? = ? and p.id > ?))))");
    params.push(cursor.createdAt, cursor.createdAt, cursor.kind, kindId, cursor.kind, kindId, cursor.id);
  }
  const rows = all<Row>(app.db, `${select} where ${where.join(" and ")} order by p.created_at desc,p.id limit ?`, ...params, query.limit + 1);
  const entries = rows.slice(0, query.limit).map(row => proposal(row, caller));
  return { entries, next: rows.length > query.limit ? encodeProposalCursor(entries.at(-1)!) : null };
}

async function preview(app: App, entry: Proposal): Promise<ProposalDiff> {
  const { target, kind, content } = entry.change as { target: string; kind: Row["kind"]; content: unknown };
  if (kind === "skill") {
    const skill = proposalContent.skill.parse(content), current = findSkill(app, skill.name);
    return [{ label: "技能说明", before: current?.description ?? null, after: skill.description },
      { label: "技能正文", before: current?.body ?? null, after: skill.body }];
  }
  const role = isBuiltinRole(target), spec = role ? null : findAgentSpec(app, target);
  if (kind === "prompt") {
    const text = role ? roleOverrideText(app, target) ?? roleSourceText(target) : spec?.prompt ?? null;
    return [{ label: "提示词", before: text?.replace(/^---\n[\s\S]*?\n---\n/, "").trim() ?? null, after: proposalContent.prompt.parse(content).prompt }];
  }
  const settings = proposalContent.settings.parse(content);
  const skills = role ? applyOverlay(parseRoleText(roleOverrideText(app, target) ?? roleSourceText(target)).meta.skills, roleOverlay(app, target).skills) : spec?.skills ?? [];
  // The complete candidate remains in change; this preview shows the additions and removals.
  return [{ label: "工具和技能设置", before: JSON.stringify({ tools: role ? roleTools(app, target).tools : spec?.tools.length ? spec.tools : DEFAULT_SPEC_TOOLS, skills }),
    after: JSON.stringify(settings) }];
}
async function validate(app: App, entry: Proposal, caller: ProposalCaller) {
  const current = proposal(readRow(app, entry.ref.id, caller), caller);
  if (current.version !== entry.version) throw new ProposalConflictError(entry.ref);
  if (current.state !== "pending") throw new HttpError(409, "这条建议已经处理过");
  if (!can(app, caller.userId, "agents.manage")) throw new HttpError(403, "你不能决定档案提议");
}

/** Export only. The assembly registers this provider after the generic decision path is ready. */
export const profileProposalKind: ProposalKind = {
  id: kindId, label: "档案改动", list,
  async read(app, id, caller) {
    const row = readRow(app, id, caller), entry = proposal(row, caller);
    return { proposal: entry, diff: canReadProfileDetails(caller.userId) ? await preview(app, entry) : [],
      actions: entry.state === "pending" && can(app, caller.userId, "agents.manage") ? ["adopt", "reject"] : [],
      originView: { target: row.target, kind: row.kind, reason: row.reason, resolution: row.resolved_by } };
  },
  decision: (_app, entry) => entry.decision, validate, preview,
  async adopt(app, entry, caller) {
    await validate(app, entry, caller);
    applyProposal(app, entry.ref.id, caller.userId);
    return proposal(readRow(app, entry.ref.id, caller), caller);
  },
  async reject(app, entry, caller, note) {
    await validate(app, entry, caller);
    rejectProposal(app, entry.ref.id, caller.userId, note);
    return proposal(readRow(app, entry.ref.id, caller), caller);
  },
  summary: entry => ({ text: entry.title, link: `#/evolution?change=${encodeURIComponent("proposal:" + entry.ref.id)}` }),
};
