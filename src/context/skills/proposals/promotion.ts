import { readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, withinTx } from "../../../core/db.ts";
import { findSpace, updateSpace } from "../../../core/spaces.ts";
import { HttpError, newId, now, sha256, stableJson } from "../../../core/util.ts";
import { findSkill, spaceSkillNames } from "../../../kernel/agent/prompt/specs.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { decisionMakers } from "../../../kernel/identity/decisions.ts";
import { encodeProposalCursor, insertProposal, listProposals, readProposal, updateProposalState } from "../../../kernel/proposals/repository.ts";
import type { Proposal, ProposalCaller, ProposalDetail, ProposalKind, ProposalQuery } from "../../../kernel/proposals/types.ts";

const inputSchema = z.object({ spaceId: z.string().min(1), name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/) });
const changeSchema = z.object({ name: inputSchema.shape.name, description: z.string(), body: z.string(),
  sourceVersion: z.string(), spaces: z.array(z.string()), reviewers: z.array(z.string()) });
type Mount = { id: string; settings: string };
const decision = { action: "agents.manage" } as const;

/** The scope is the union of every mount, including personal and temporary spaces. */
async function mounts(app: App, name: string): Promise<Mount[]> {
  const result: Mount[] = [];
  let after = "";
  for (;;) {
    const batch = await all<Mount>(app.db, "select id,settings from spaces where id > ? order by id limit 200", after);
    for (const row of batch) if (spaceSkillNames(JSON.parse(row.settings)).includes(name)) result.push(row);
    if (batch.length < 200) return result;
    after = batch[batch.length - 1].id;
    await setImmediate();
  }
}

function skillSnapshot(app: App, name: string) {
  const skill = findSkill(app, name);
  if (!skill) throw new HttpError(409, "技能已移除，请重新提出发布");
  const hashes = ["SKILL.md", ...skill.files].sort().map(path => [path, sha256(readFileSync(join(skill.dir, path)))]);
  return { name, description: skill.description, body: skill.body, sourceVersion: sha256(stableJson(hashes)) };
}

async function visible(app: App, proposal: Proposal, caller: ProposalCaller, managersGiven?: Awaited<ReturnType<typeof decisionMakers>>) {
  const managers = managersGiven === undefined ? await decisionMakers(app, decision) : managersGiven;
  return proposal.origin.userId === caller.userId ||
    (managers.includes(caller.userId) && changeSchema.parse(proposal.change).reviewers.includes(caller.userId));
}

async function read(app: App, id: string, caller: ProposalCaller) {
  const proposal = await readProposal(app.db, { kind: "skill.publish", id });
  if (!proposal) throw new HttpError(404, "没有这份技能发布提议");
  if (!await visible(app, proposal, caller)) throw new HttpError(403, "你不能查看这份技能发布提议");
  return proposal;
}

async function current(app: App, proposal: Proposal, caller: ProposalCaller) {
  if (proposal.ref.kind !== "skill.publish") throw new HttpError(400, "技能提议种类不匹配");
  const stored = await read(app, proposal.ref.id, caller);
  if (stored.version !== proposal.version) throw new HttpError(409, "技能发布提议已变化，请重新打开");
  if (stored.state !== "pending") throw new HttpError(409, "这份技能发布提议已经处理过");
  if (stored.expiresAt && Date.parse(stored.expiresAt) <= Date.now()) throw new HttpError(409, "技能发布提议已到期");
  const change = changeSchema.parse(stored.change);
  if (!(await decisionMakers(app, decision)).includes(caller.userId) || !change.reviewers.includes(caller.userId))
    throw new HttpError(403, "你不在这份技能发布提议的决定名单里，或管理权限已失效");
  return { stored, change };
}

async function checked(app: App, proposal: Proposal, caller: ProposalCaller) {
  const value = await current(app, proposal, caller);
  const snapshot = skillSnapshot(app, value.change.name);
  const attached = await mounts(app, value.change.name);
  if (snapshot.sourceVersion !== value.change.sourceVersion || stableJson(attached.map(s => s.id)) !== stableJson(value.change.spaces))
    throw new HttpError(409, "技能内容或空间范围已变化，请重新提出发布");
  return { ...value, attached };
}

async function list(app: App, query: ProposalQuery, caller: ProposalCaller) {
  // The service asks for one more than its page (at most 200) to know whether a next page exists.
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 201) throw new HttpError(400, "提议每页条数须为 1–200");
  if (query.kind && query.kind !== "skill.publish") return { entries: [], next: null };
  const managers = await decisionMakers(app, decision), entries: Proposal[] = [];
  let cursor = query.cursor;
  for (;;) {
    const page = await listProposals(app.db, { ...query, kind: "skill.publish", limit: 200, cursor });
    for (const proposal of page.entries) {
      if (await visible(app, proposal, caller, managers)) entries.push(proposal);
      if (entries.length > query.limit) break;
    }
    if (entries.length > query.limit || page.next === null) break;
    cursor = page.next;
    await setImmediate();
  }
  return { entries: entries.slice(0, query.limit), next: entries.length > query.limit ? encodeProposalCursor(entries[query.limit - 1]) : null };
}

/** A new scope change has its own record; it never changes the original skill.share record. */
export const skillPublishProposalKind: ProposalKind = {
  id: "skill.publish", label: "技能发布到全库", schema: inputSchema,
  promotions: [{ from: "space", to: "library" }], list,
  async create(app, input, caller) {
    const { spaceId, name } = inputSchema.parse(input);
    const space = await findSpace(app, spaceId);
    if (!space || space.kind === "personal" || space.kind === "worktree" || !await can(app, caller.userId, "space.read", spaceId))
      throw new HttpError(403, "请选择你能读的团队空间");
    if (!spaceSkillNames(space.settings).includes(name)) throw new HttpError(409, "这个技能没有限定在来源空间");
    const snapshot = skillSnapshot(app, name), attached = await mounts(app, name);
    const reviewers = await decisionMakers(app, decision);
    if (!reviewers.length) throw new HttpError(409, "当前没有人可以确认全库技能发布");
    const at = now();
    return insertProposal(app.db, {
      ref: { kind: "skill.publish", id: newId("p") }, from: { level: "space", spaceId }, to: { level: "library" },
      title: `将技能「${name}」发布到全库`, change: { ...snapshot, spaces: attached.map(s => s.id), reviewers },
      origin: { type: caller.runId ? "agent" : "human", userId: caller.userId, runId: caller.runId },
      evidence: { refs: [] }, state: "pending", nativeState: "pending", version: newId("v"), decision, decided: null,
      expiresAt: new Date(Date.parse(at) + 14 * 86400_000).toISOString(), undoUntil: null, resultRefs: [], createdAt: at,
    });
  },
  async read(app, id, caller): Promise<ProposalDetail> {
    const proposal = await read(app, id, caller), change = changeSchema.parse(proposal.change);
    const canDecide = proposal.state === "pending" && (await decisionMakers(app, decision)).includes(caller.userId) && change.reviewers.includes(caller.userId)
      && (proposal.expiresAt === null || Date.parse(proposal.expiresAt) > Date.now());
    return { proposal, diff: await this.preview(app, proposal), actions: canDecide ? ["adopt", "reject"] : [], originView: proposal.origin };
  },
  decision: () => decision,
  async validate(app, proposal, caller) { await checked(app, proposal, caller); },
  async preview(_app, proposal) {
    const change = changeSchema.parse(proposal.change);
    return [{ label: "技能使用范围", before: change.spaces.join("、"), after: "全库（原空间和档案继续可用）" }];
  },
  async adopt(app, proposal, caller) {
    const { change, attached } = await checked(app, proposal, caller);
    await withinTx(app.db, async () => {
      await current(app, proposal, caller);
      for (const mount of attached) {
        const space = (await findSpace(app, mount.id))!;
        await updateSpace(app, space.id, { settings: { ...space.settings, skills: spaceSkillNames(space.settings).filter(name => name !== change.name) } });
      }
      await updateProposalState(app.db, proposal.ref, proposal.version, { state: "applied", decided: { by: caller.userId, at: now() }, resultRefs: [`skill:${change.name}`] });
    });
    return read(app, proposal.ref.id, caller);
  },
  async reject(app, proposal, caller, _note) {
    await current(app, proposal, caller);
    await updateProposalState(app.db, proposal.ref, proposal.version, { state: "rejected", decided: { by: caller.userId, at: now() } });
    return read(app, proposal.ref.id, caller);
  },
  summary(proposal) {
    const change = changeSchema.parse(proposal.change);
    return { text: proposal.title, link: `#/agents?tab=skills&name=${encodeURIComponent(change.name)}` };
  },
};
