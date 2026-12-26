import { seqFilter } from "../../core/seq.ts";
import { runAudience } from "../../kernel/identity/permissions.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { visibleProposalSource } from "../../context/profiles/proposals/list.ts";
import { embeddingId } from "../../context/search/vectors/embedding-index.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, dbTurn } from "../../core/db.ts";
import { roleNames } from "../../core/config.ts";
import { notifyHost } from "../../kernel/asks/notify.ts";
import { json } from "../../core/util.ts";
import { similarity } from "../../context/memory/quality.ts";
import { embedQuery } from "../../context/search/vectors/embeddings.ts";
import { applyProposal, rejectProposal } from "../../context/profiles/proposals/apply.ts";
import { proposalContent } from "../../context/profiles/proposals/store.ts";
import { findSkill, listAgentSpecs, skillEditedByOwner, skillHeld } from "../../kernel/agent/prompt/specs.ts";

export type SkillCandidate = { id: string; name: string; description: string; text: string; owners: string[] };

/**
 * What K1 tries out: the skill proposals that wait for the owner (a whole new text for a skill whose
 * text is the owner's own hand, or one from before skills took effect when saved). A skill an agent
 * saves is in use at once, so there are no drafts to try; a draft is a skill somebody switched off.
 */
export async function skillCandidates(app: App): Promise<SkillCandidate[]> {
  const mounts = listAgentSpecs(app, { includeDrafts: true }).map((s) => s.name);
  mounts.push(...roleNames);
  const proposals: SkillCandidate[] = [];
  const source = visibleProposalSource(await runAudience(app, (await hostAccount(app)).userId));
  for (const p of await all<{ id: string; target: string; body: string }>(app.db,
    `select id, target, body from profile_proposals p where kind = 'skill' and status = 'pending' and ${source.sql} order by created_at, id`, ...source.params)) {
    if (!mounts.includes(p.target)) continue;
    const s = proposalContent.skill.safeParse(json(p.body, {}));
    if (s.success) proposals.push({ id: `proposal:${p.id}`, name: s.data.name, description: s.data.description, text: s.data.body, owners: [p.target] });
  }
  return proposals;
}

export async function skillTally(app: App, id: string) {
  const r = (await one<{ wins: number; losses: number; adopted: number }>(app.db,
    `select coalesce(sum(effect = 'helped'), 0) wins, coalesce(sum(effect = 'hurt'), 0) losses,
      coalesce(max(effect = 'adopt'), 0) adopted from replay_effects where target_kind = 'skill' and target_id = ? and status = 'applied'`, id))!;
  return { wins: r.wins, losses: r.losses, adopted: !!r.adopted };
}

/** A materialized skill keeps the verdict of the proposal that created it visible on its page. */
export async function skillDisplayTally(app: App, name: string) {
  const tally = await skillTally(app, `skill:${name}`);
  for (const p of await all<{ id: string }>(app.db, "select id from profile_proposals where kind = 'skill' and status = 'applied' and json_extract(body, '$.name') = ?", name)) {
    const t = await skillTally(app, `proposal:${p.id}`);
    tally.wins += t.wins;
    tally.losses += t.losses;
    tally.adopted ||= t.adopted;
  }
  return tally;
}

export async function skillTried(app: App, id: string, runId?: string) {
  return !!await one(app.db, `select 1 from replays where axis = 'K1' and status != 'failed' and json_extract(variant, '$.candidateId') = ?${runId ? " and base_run_id = ?" : ""} limit 1`, id, ...(runId ? [runId] : []));
}

/** A candidate's name and description do not change between the questions of one night: embedded once. */
const vectors = new Map<string, Promise<number[] | null>>();
function vectorOf(app: App, text: string, spaceId: string) {
  const key = `${app.home}:${spaceId}:${embeddingId(app.config)}:${text}`;
  if (!vectors.has(key)) {
    if (vectors.size >= 200) vectors.clear();
    vectors.set(key, dbTurn(() => embedQuery(app, text, "query", [spaceId])).then((v) => (v ? [...v] : null)).catch(() => null));
  }
  return vectors.get(key)!;
}

/** Query vectors on both sides; if no model is available use the existing bigram measure. */
export async function fittingSkills(app: App, q: { question: string; spec: string | null; run: { id: string } }, candidatesGiven?: Awaited<ReturnType<typeof skillCandidates>>) {
  const candidates = candidatesGiven === undefined ? await skillCandidates(app) : candidatesGiven;
  const eligible = await seqFilter(candidates, async (s) => (!s.owners.length || s.owners.includes(q.spec ?? "assistant")) && !await skillTried(app, s.id, q.run.id));
  if (!eligible.length) return [];
  const spaceId = (await one<{space_id: string}>(app.db, "select space_id from runs where id=?", q.run.id))?.space_id ?? "personal";
  const vector = await embedQuery(app, q.question, "query", [spaceId]).catch(() => null);
  const out: (SkillCandidate & { score: number })[] = [];
  for (const s of eligible) {
    const text = `${s.name} ${s.description}`;
    const other = vector ? await vectorOf(app, text, spaceId) : null;
    let score: number;
    if (vector && other) {
      let dot = 0, a = 0, b = 0;
      for (let i = 0; i < vector.length; i++) { dot += vector[i] * (other[i] ?? 0); a += vector[i] ** 2; b += (other[i] ?? 0) ** 2; }
      score = a && b && vector.length === other.length ? dot / Math.sqrt(a * b) : 0;
    } else score = similarity(q.question, text);
    if (score >= (vector && other ? 0.5 : 0.2)) out.push({ ...s, score });
  }
  return out.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

/**
 * Called after recording helped/hurt. A proposal that won often enough is adopted for the owner,
 * unless it would replace a text that is the owner's own hand: then its wins are shown and the owner
 * decides. Two losses and no win: declined. State transitions make repeated application silent.
 */
export async function decideSkill(app: App, id: string, replayId: string, markAdopted: () => unknown) {
  const candidate = (await skillCandidates(app)).find((s) => s.id === id);
  if (!candidate) return;
  const { wins, losses } = await skillTally(app, id);
  const threshold = app.config.replay.skills.adoptAfter;
  if (threshold > 0 && wins >= threshold && wins > losses) {
    if (findSkill(app, candidate.name) && (await skillEditedByOwner(app, candidate.name) || skillHeld(app, candidate.name))) return;
    try {
      await applyProposal(app, id.slice(9), { replayId });
    } catch (e) {
      // The replay itself is done and its verdict stands: the candidate just stays waiting for the owner.
      console.warn(`[omem] 复盘后采纳技能提议「${candidate.name}」失败：${(e as Error).message}`);
      return;
    }
    await markAdopted();
    await notifyHost(app, { title: `技能「${candidate.name}」的提议在回放里赢了，已经采纳`, body: `给技能「${candidate.name}」提的这一版在 ${wins} 次回放里让回答变好，已经替你采纳。不想要的话在 Agent 页的技能里改回去或停用。`, urgency: "later", link: `#/agents?tab=skills&name=${encodeURIComponent(candidate.name)}` });
  } else if (losses >= 2 && wins === 0) {
    await rejectProposal(app, id.slice(9), { replayId });
    await run(app.db, "update profile_proposals set reason = reason || char(10) || ? where id = ?", "复盘里加上它两次都答得更差", id.slice(9));
  }
}
