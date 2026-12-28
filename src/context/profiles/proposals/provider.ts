import type { App } from "../../../core/app.ts";
import { profileChanges, profileChangeKind as kindId, type ProfileChangeRow as Row } from "./list.ts";
import { run, withinTx } from "../../../core/db.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { audit, can, requirePerm } from "../../../kernel/identity/permissions.ts";
import { HttpError, now } from "../../../core/util.ts";
import type { Proposal, ProposalCaller, ProposalDiff, ProposalKind, ProposalQuery } from "../../../kernel/proposals/types.ts";
import { decidedByCapability, decidesProfileChanges, decidesProfileKind, profileDecision } from "./deciders.ts";
import { decodeProposalCursor, encodeProposalCursor, ProposalConflictError } from "../../../kernel/proposals/repository.ts";
import { applyOverlay, isBuiltinRole, parseRoleText, roleOverlay, roleOverrideText, roleSourceText, roleTools } from "../../../kernel/agent/prompt/builtin-roles.ts";
import { DEFAULT_SPEC_TOOLS, findAgentSpec, findSkill } from "../../../kernel/agent/prompt/specs.ts";
import { contentVersion } from "../../items/choices.ts";
import { applyProposal, rejectProposal } from "./apply.ts";
import { canReadProfileDetails, proposalExpiresAt, proposalContent } from "./store.ts";

async function readRow(app: App, id: string, caller: ProposalCaller): Promise<Row> {
  const [row] = await profileChanges(app, caller, { id, limit: 1 });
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
    decision: decidedByCapability(row.kind) ? profileDecision : { action: "agents.manage" }, decided: by && row.resolved_at ? { by, at: row.resolved_at } : null,
    expiresAt: proposalExpiresAt(row.created_at), undoUntil: null,
    resultRefs: row.status === "applied" ? [row.kind === "skill" ? `skill:${content.name}` : `${isBuiltinRole(row.target) ? "role" : "agent"}:${row.target}`] : [],
    createdAt: row.created_at,
  };
}
async function list(app: App, query: ProposalQuery, caller: ProposalCaller) {
  if (query.kind !== undefined && query.kind !== kindId || query.space !== undefined) return { entries: [], next: null };
  const rows = await profileChanges(app, caller, {
    state: query.state, cursor: query.cursor === undefined ? undefined : decodeProposalCursor(query.cursor), limit: query.limit + 1,
  });
  const entries = rows.slice(0, query.limit).map(row => listed(row, caller));
  return { entries, next: rows.length > query.limit ? encodeProposalCursor(entries.at(-1)!) : null };
}

/** In a list, someone who decides but does not read the profile sees the title, the state and what kind of change it is; the detail has the diff. */
function listed(row: Row, caller: ProposalCaller): Proposal {
  const entry = proposal(row, caller);
  if (canReadProfileDetails(caller.userId) || !decidedByCapability(row.kind)) return entry;
  return { ...entry, change: { target: row.target, kind: row.kind, summary: changeSummary(row) } };
}
function changeSummary(row: Row) {
  if (row.kind === "prompt") return "改提示词";
  const s = proposalContent.settings.safeParse(JSON.parse(row.body));
  if (!s.success) return "改工具和技能设置";
  const part = (verb: string, what: string, names: string[]) => (names.length ? [`${verb}${what} ${names.join("、")}`] : []);
  return [...part("加", "工具", s.data.add_tools), ...part("去掉", "工具", s.data.remove_tools),
    ...part("挂", "技能", s.data.add_skills), ...part("卸", "技能", s.data.remove_skills)].join("；") || "改工具和技能设置";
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
  const current = proposal(await readRow(app, entry.ref.id, caller), caller);
  if (current.version !== entry.version) throw new ProposalConflictError(entry.ref);
  if (current.state !== "pending") throw new HttpError(409, "这条建议已经处理过");
  if (!await decidesProfileKind(app, caller.userId, (current.change as { kind: string }).kind)) throw new HttpError(403, "你不能决定档案提议");
}

/** The edited draft keeps its source and deciders. A confirmation of the previous version is no longer valid. */
export async function reviseProfileDraft(app: App, id: string, caller: ProposalCaller, version: string, content: unknown, reason?: string) {
  return withinTx(app.db, async () => {
    await requirePerm(app, caller.userId, "agents.manage");
    await requirePerm(app, caller.userId, "profiles.proposals.edit");
    const row = await readRow(app, id, caller);
    if (row.kind !== "prompt" && row.kind !== "settings") throw new HttpError(403, "只能修改提示词或设置提议");
    if (row.status !== "pending" || proposal(row, caller).version !== version) throw new HttpError(409, "提议有变化，请重新打开");
    const body = JSON.stringify(proposalContent[row.kind].strict().parse(content));
    const changed = await run(app.db,
      "update profile_proposals set body=?, reason=?, created_at=?, expiry_notice_at=null where id=? and status='pending' and created_at=? and body=?",
      body, reason?.trim() || row.reason, now(), id, row.created_at, row.body);
    if (!changed.changes) throw new HttpError(409, "提议有变化，请重新打开");
    await audit(app, caller.userId, "profile.proposal.revise", id, { runId: caller.runId, version, target: row.target });
    return { target: row.target, pending: true };
  });
}

/** Export only. The assembly registers this provider after the generic decision path is ready. */
export const profileProposalKind: ProposalKind = {
  id: kindId, label: "档案改动", list,
  async read(app, id, caller) {
    const row = await readRow(app, id, caller), entry = proposal(row, caller);
    // Who decides a prompt or settings change sees its diff; the profile's other text stays the owner's.
    const diff = canReadProfileDetails(caller.userId) || (decidedByCapability(row.kind) && await decidesProfileChanges(app, caller.userId));
    const canRevise = moduleEnabled("improve") && entry.state === "pending" && decidedByCapability(row.kind) &&
      await can(app, caller.userId, "profiles.proposals.edit") && await can(app, caller.userId, "agents.manage") &&
      await can(app, caller.userId, "ask.send");
    // Authors can inspect what they have proposed without revealing the current role's private prompt.
    const proposed = () => row.kind === "prompt" ? { label: "提议的提示词", before: null, after: proposalContent.prompt.parse(JSON.parse(row.body)).prompt }
      : { label: "提议的设置", before: null, after: row.body };
    return { proposal: entry, diff: diff ? await preview(app, entry) : canRevise ? [proposed()] : [],
      actions: entry.state === "pending" && await decidesProfileKind(app, caller.userId, row.kind) ? ["adopt", "reject"] : [],
      originView: { target: row.target, kind: row.kind, reason: row.reason, resolution: row.resolved_by,
        ...(canRevise && { revision: canReadProfileDetails(caller.userId) ? "apply" : "draft" }) } };
  },
  decision: (_app, entry) => entry.decision, validate, preview,
  async adopt(app, entry, caller) {
    await validate(app, entry, caller);
    await applyProposal(app, entry.ref.id, caller.userId);
    return proposal(await readRow(app, entry.ref.id, caller), caller);
  },
  async reject(app, entry, caller, note) {
    await validate(app, entry, caller);
    await rejectProposal(app, entry.ref.id, caller.userId, note);
    return proposal(await readRow(app, entry.ref.id, caller), caller);
  },
  summary: entry => ({ text: entry.title, link: `#/evolution?change=${encodeURIComponent("proposal:" + entry.ref.id)}` }),
};
