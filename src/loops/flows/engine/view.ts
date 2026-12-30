import { maybe, seqFlatMap, seqMap } from "../../../core/seq.ts";
import { ledgerOf, stageDriver } from "../ports/ledger-ports.ts";
import type { App } from "../../../core/app.ts";
import { latestEach, testsOfRuns } from "../../../context/items/work/req-tests.ts";
import { artifactsByIds, runImages } from "../../../kernel/agent/run/artifacts.ts";
import { all } from "../../../core/db.ts";
import { getAsk } from "../../../kernel/asks/asks.ts";
import { getItem, type Item } from "../../../context/items/store.ts";
import { flowsFor, listFlows, runnerIdentity, type FlowStage, describeStage, describeFlow } from "../definitions.ts";
import { findObject, objectKind } from "../objects.ts";
import { waitingSignal } from "../signals.ts";
import { followLimit, followView, shownChanges } from "../follow/index.ts";
import { byPerson, displayName, gatePerson, personLabel, roleMoved } from "../people.ts";
import { tierOf } from "../../../context/items/tracking/classify.ts";
import { tierNames } from "../team/hints.ts";
import { differences, wholeFlow } from "../team/stages.ts";
import { startWaitsFor } from "../team/start-asks.ts";
import { itemFlow, itemStages, stageLog, roundHistory, type ItemFlow, type StageRow } from "../store.ts";
import { storedReview } from "../review.ts";
import { pendingReconcileAsk } from "../reconcile.ts";
import { observableOwnerTurn, ownerTaskLine } from "../owner-turn.ts";
import { dependencyCard, dependencyFor, objectActionCard } from "../stages/dependencies.ts";
import { distinctLabels, stageCardActions, type StageCard } from "../stages/card.ts";
import { definition, goalOf, stageName, roundComplete, usedMinutes, actualStageAI } from "./state.ts";
import { questionCard, resultNote, blockerCard, ROUTINE } from "./questions.ts";

/** What the stage's carrier last wrote in full, when the stage's line is now something else ("本人确认"). */
async function stageResult(app: App, itemId: string, row: StageRow) {
  const r = await resultNote(app, itemId, row);
  return r && r !== row.note && !ROUTINE.has(r) && !WAITING_NOTE.test(r) ? r : "";
}

/**
 * What a stage's runs reported as tests (report_tests): the latest result of each case with its
 * screenshots and recordings, for the owner to go through case by case before confirming the stage.
 */
/** What needs the owner's eye first: the ones that did not pass, then the ones not done. */
const RANK = { failed: 0, skipped: 1, passed: 2 } as const;
export async function stageTests(app: App, itemId: string, stageId: string, since: string, round: number, current?: string) {
  const runs = new Set((await all<{ run_id: string }>(app.db, "select distinct run_id from item_stage_log where item_id = ? and stage_id = ? and at >= ? and round = ? and run_id is not null", itemId, stageId, since, round)).map((r) => r.run_id));
  if (current) runs.add(current);
  // A run for several items: only the results handed in for this one.
  const results = latestEach((await testsOfRuns(app, [...runs])).filter((t) => !t.itemId || t.itemId === itemId)).sort((a, b) => RANK[a.status] - RANK[b.status] || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (!results.length) return [];
  const shots = new Map((await artifactsByIds(app, [...new Set(results.flatMap((r) => r.artifacts))])).map((a) => [a.id, a]));
  const titles = new Map((await all<{ id: string; title: string }>(app.db, `select id, title from req_nodes where id in (select value from json_each(?))`, JSON.stringify([...new Set(results.flatMap((r) => r.nodeId ?? []))]))).map((n) => [n.id, n.title]));
  return results.map((r) => ({ id: r.id, name: r.name, status: r.status, mode: r.mode, note: r.note, at: r.at, runId: r.runId,
    verdict: r.verdict, verdictNote: r.verdictNote, verdictAt: r.verdictAt,
    req: r.nodeId && titles.has(r.nodeId) ? { id: r.nodeId, title: titles.get(r.nodeId)! } : null, artifacts: r.artifacts.flatMap((a) => shots.get(a) ?? []) }));
}

/**
 * Screenshots the stage's runs handed in outside test results (a reproduction, a check on a page), latest last.
 * The same picture handed in twice (a file in $OMEM_ARTIFACTS and again with a caption) shows once, the
 * captioned one. When the stage was redone, the earlier tries' pictures (a blank login page that stopped
 * the first try, say) are marked `earlier`: the page folds them under the latest run's.
 */
async function stageShots(app: App, itemId: string, stageId: string, since: string, round: number, current?: string) {
  const log = (await all<{ run_id: string }>(app.db, "select run_id from item_stage_log where item_id = ? and stage_id = ? and at >= ? and round = ? and run_id is not null order by id", itemId, stageId, since, round)).map((r) => r.run_id);
  const runs = new Set(log);
  if (current) runs.add(current);
  const inTests = new Set((await testsOfRuns(app, [...runs])).flatMap((t) => t.artifacts));
  // A run for several items keeps its pictures in each item's test results; the loose ones belong to no item in particular.
  const shared = new Set((await all<{ id: string }>(app.db, "select id from runs where id in (select value from json_each(?)) and json_array_length(json_extract(input,'$.items')) > 1", JSON.stringify([...runs]))).map((r) => r.id));
  const list = (await runImages(app, [...runs].filter((r) => !shared.has(r)), 40)).filter((a) => !inTests.has(a.id));
  const sha = new Map(list.length ? (await all<{ id: string; sha: string | null }>(app.db, `select id, sha from run_artifacts where id in (${list.map(() => "?").join(",")})`, ...list.map((a) => a.id))).map((r) => [r.id, r.sha]) : []);
  const kept = new Map<string, (typeof list)[number]>();
  for (const a of list) {
    const key = sha.get(a.id) ?? a.id, had = kept.get(key);
    if (!had || !had.caption && a.caption) kept.set(key, a);
  }
  const unique = list.filter((a) => kept.get(sha.get(a.id) ?? a.id) === a);
  const latest = current ?? log.at(-1);
  const hasLatest = !!latest && unique.some((a) => a.runId === latest);
  return unique.map((a) => ({ ...a, ...(hasLatest && a.runId !== latest ? { earlier: true } : {}) }));
}

/**
 * The people a stage names, for the page: who does it, who lets it start, and who holds it now (the one
 * it waits on, who may click 做完了 / 确认 on it). Names only; ids so the page can tell whether it is you.
 */
async function people(app: App, item: Item, d: FlowStage, s: StageRow) {
  const name = personLabel(app, false, item.spaceId), by = byPerson(d), gateBy = gatePerson(d);
  return {
    personBy: by ? { ref: by, name: await name(by) } : null,
    personGate: gateBy ? { ref: gateBy, name: await name(gateBy) } : null,
    assignee: s.assignee ? { id: s.assignee, name: await displayName(app, s.assignee) } : null,
    // The role it was handed out by is someone else now; this stage stays where it is.
    roleNow: await roleMoved(app, d, s, item),
  };
}
/** 这件事的步骤和模板差在哪，按级别没有哪几段（team/stages.ts）；没改过也不分级别时是 null。 */
async function stepsView(app: App, item: Item, f: ItemFlow) {
  if (!f.changes) return null;
  const label = personLabel(app, false, item.spaceId), { stages, removed } = differences(f.changes.edits), names = await tierNames(app, wholeFlow(f));
  const now = (id: string) => f.definition.stages.find((d) => d.id === id);
  return {
    changed: await seqFlatMap([...stages], async ([id, x]) => {
      const d = now(id);
      return d ? [{ id, added: !!x.added, by: x.by ? (await describeStage({ ...d, by: x.by.from }, label, "事项主人")).carrier : null, gate: x.gate ? (await describeStage({ ...d, gate: x.gate.from }, label, "事项主人")).gate : null }] : [];
    }),
    removed: await seqMap(removed, async (e) => ({ id: e.stage, name: e.name, by: await displayName(app, e.by), at: e.at })),
    left: f.changes.stages.filter((s) => !now(s.id)).map((s) => ({ id: s.id, name: s.name, tiers: (s.tiers ?? []).map((t) => names.get(t) ?? t) })),
  };
}
/** 这件事是哪一级、这一级选的是哪份流程；在走的就是那份时 `flow` 是 null。`waitsFor`：在等谁同意自己开始。 */
async function levelView(app: App, item: Item, f: ItemFlow | null) {
  const tier = await tierOf(app, item);
  if (!tier) return null;
  const name = tier.flow === f?.id ? null : listFlows(app).find((x) => x.id === tier.flow)?.definition?.name;
  const waits = f ? null : await startWaitsFor(app, item.id);
  return { id: tier.id, label: tier.label, flow: name ? { id: tier.flow, name } : null, ...(waits ? { waitsFor: await displayName(app, waits) } : {}) };
}
/** "等到 01:00 再开始" with no reason in front: the stage's time line already says it. */
const WAITING_NOTE = /^等到 .+ 再开始$/;
export async function flowView(app: App, id: string) {
  const item = await getItem(app, id), f = await itemFlow(app, id), rows = await itemStages(app, id);
  const kept = f ? ledgerOf(f) : undefined;
  const askIds = rows.flatMap(s => s.control.gateReview && s.askId ? [s.askId] : s.control.gateReviewResult ? [s.control.gateReviewResult.askId] : []);
  // One primary-key query for at most twenty stage cards; no private question or context leaves this projection.
  const gateAsks = new Map(askIds.length ? (await all<{ id: string; status: "pending" | "answered" | "cancelled"; choice: number | null; answered_at: string | null }>(app.db,
    "select id,status,choice,answered_at from asks where id in (select value from json_each(?))", JSON.stringify(askIds))).map(a => [a.id, {
      id: a.id, status: a.status, choice: a.choice === 0 ? "override" as const : a.choice === 1 ? "hold" as const : null, answeredAt: a.answered_at,
    }]) : []);
  return {
    flow: f ? { id: f.id, name: f.definition.name, startedAt: f.startedAt, endedAt: f.endedAt, autoStreak: f.autoStreak, followCapped: (await followLimit(app, id)).capped, study: !!kept, idleRounds: await kept?.idleRounds(app, id) ?? 0, round: f.round, repeat: f.definition.repeat ?? null, roundStartedAt: f.roundStartedAt, roundClosedAt: f.roundClosedAt, nextRoundAt: f.nextRoundAt, canStartRound: !f.endedAt && !!f.definition.repeat && await roundComplete(app, f), repeatDescription: describeFlow(f.definition) } : null,
    stages: await maybe(f?.definition.stages, (xs) => seqMap(xs, async (d) => {
      const s = rows.find((r) => r.id === d.id)!;
      const kind = typeof d.by === "object" ? "object" in d.by ? d.by.object : byPerson(d) ? "person" : "run" : d.by;
      const object = kind !== "run" && kind !== "owner" && kind !== "wait" && kind !== "person" ? await findObject(app, item, kind, goalOf(d, kind)) : typeof d.done === "object" && "object" in d.done ? await findObject(app, item, d.done.object, goalOf(d, d.done.object)) : null;
      const signal = await waitingSignal(app, id, d);
      const review = s.control.gateReview ?? s.control.gateReviewResult?.review;
      const reviewAskId = s.control.gateReview ? s.askId : s.control.gateReviewResult?.askId;
      const pluginEvidence = review
        ? [...(s.control.pluginEvidence ?? s.evidence.map(text => ({ text }))), ...review.failed.flatMap(v => v.evidence ?? [])]
        : s.control.pluginEvidence ?? [];
      return { id: d.id, name: d.name, instruction: d.note ?? "", state: s.state, recorded: !!s.control.recorded, autoStarted: !!s.control.grantedGate, attempt: s.attempt, since: s.since, enteredAt: s.enteredAt, doneAt: s.doneAt, by: s.by, waitingOn: s.waitingOn, evidence: s.evidence, links: s.control.links ?? [], pluginEvidence, gateReview: review ? { ...review, ask: reviewAskId ? gateAsks.get(reviewAskId) ?? null : null } : undefined, note: ROUTINE.has(s.note) || WAITING_NOTE.test(s.note) ? "" : s.note, result: await stageResult(app, id, s), gate: typeof d.gate === "object" ? "person" as const : d.gate, fixed: d.fixed,
        ...(d.acceptance && { acceptance: {
          status: f?.endedAt && !s.control.acceptance?.decision ? "stopped" : s.control.acceptance?.status ?? "pending", version: s.control.acceptance?.version,
          reviewer: s.control.acceptance?.reviewer ? await displayName(app, s.control.acceptance.reviewer) : null,
          decidedAt: s.control.acceptance?.decidedAt,
        } }),
        ...await people(app, item, d, s),
        round: s.round, ai: d.ai ?? null, execution: s.control.execution ?? null, actualAI: await actualStageAI(app, s), waitUntil: s.control.waitUntil ?? null, at: d.at ?? null, window: d.window ?? null, budget: d.budget ?? null, usedMinutes: await stageDriver(d)?.usedMinutes?.(app, s, new Date()) ?? await usedMinutes(app, s, new Date()), escalate: d.escalate ?? null, escalations: s.control.escalations ?? 0, descriptions: await describeStage(d, personLabel(app, false, item.spaceId)),
        carrier: { kind, ...(typeof d.by === "object" && "runner" in d.by ? { runner: runnerIdentity(d.by.runner) } : {}), label: typeof d.by === "object" && "runner" in d.by ? (await describeStage(d)).carrier : kind === "trials" ? "助手，一个一个去试" : kind === "fixes" ? "助手，一条一条去改" : kind === "person" ? await personLabel(app, false, item.spaceId)(byPerson(d)!) : objectKind(kind)?.label ?? (kind === "owner" ? "你" : kind === "wait" ? "只等进展" : typeof d.by === "object" && "run" in d.by && d.by.run.agent && d.by.run.agent !== "assistant" ? d.by.run.agent : "助手"), ...(object ? { link: object.link } : (s.by === s.control.runId && !!s.by) ? { link: `#/runs/${s.by}` } : {}) },
        ...(object ? { object: { title: object.title, status: object.status, link: object.link, ...(object.statusLabel !== undefined ? { statusLabel: object.statusLabel, fields: object.fields ?? [], disabled: !!object.disabled } : {}) } } : {}), ...(s.askId ? { askId: s.askId } : {}), ...(s.askId && s.state === "doing" && d.tools?.includes("propose_directions") ? { asking: "direction" } : {}), ...(signal ? { waitingSignal: signal } : {}), upstream: s.control.upstream ? { askId: s.control.upstream.askId, stage: s.control.upstream.stage, name: stageName(f!, s.control.upstream.stage), reason: s.control.upstream.reason } : null, tests: await stageTests(app, id, d.id, f!.startedAt, s.round, s.control.runId), shots: await stageShots(app, id, d.id, f!.startedAt, s.round, s.control.runId) };
    })) ?? [], log: await stageLog(app, id), suits: f ? [] : await flowsFor(app, item), rounds: f ? await roundHistory(app, f) : [],
    changes: await shownChanges(app, id), follow: await followView(app, id),
    steps: f ? await stepsView(app, item, f) : null, level: await levelView(app, item, f),
    // A study's long-task follow-up (the AI that decides its gates), not the context follow-up above.
    supervisor: f && !f.endedAt && kept ? await kept.followView(app, id) : null,
    // How it went, once it ended: figures from its records (review.ts).
    review: f?.endedAt ? await storedReview(app, id, f.startedAt) : null,
  };
}

export async function flowStageCards(app: App, itemId: string, userId: string) {
  const item = await getItem(app, itemId), f = await itemFlow(app, itemId);
  const cards = new Map<string, Omit<StageCard, "textAction"> & ReturnType<typeof stageCardActions> & { askId: string | null }>();
  if (!f || f.endedAt) return cards;
  const owner = item.userId === userId;
  for (const s of await itemStages(app, itemId)) {
    if (s.control.acceptance) continue;
    // The person a stage is handed to sees only the card put to them.
    if (!owner) {
      const ask = s.assignee === userId && s.askId ? await getAsk(app, s.askId) : undefined;
      if (ask?.stageCard && ask.status === "pending" && ask.userId === userId) cards.set(s.id, { ...ask.stageCard, sections: distinctLabels(ask.stageCard.sections), ...stageCardActions(ask), askId: ask.id });
      continue;
    }
    // The original approval can arrive before the stage agent finishes its turn. Expose it immediately
    // without claiming the stage or resuming an agent that is still at work.
    const live = s.state === "doing" && !s.control.reported && !s.askId && s.by && s.by === s.control.runId;
    const link = s.control.waitFor ?? (live ? await dependencyFor(app, item, f, definition(f, s.id), s) : undefined);
    if (link && (s.state === "blocked" || s.state === "doing")) {
      const card = await dependencyCard(app, item, f, definition(f, s.id), s, link);
      if (card) cards.set(s.id, card);
      continue;
    }
    const ask = await pendingReconcileAsk(app, f, s) ?? (s.askId ? await getAsk(app, s.askId) : undefined);
    if (!ask && s.by?.startsWith("code-work:")) {
      const card = await objectActionCard(app, item, definition(f, s.id), s);
      if (card) { cards.set(s.id, card); continue; }
    }
    // A card put to someone else is theirs to answer: the owner sees it, and acts on the stage itself.
    if (ask?.stageCard && ask.status === "pending" && ask.userId !== userId) cards.set(s.id, { ...ask.stageCard, sections: distinctLabels(ask.stageCard.sections), options: [], askId: null });
    else if (ask?.stageCard && ask.status === "pending") cards.set(s.id, { ...ask.stageCard, sections: distinctLabels(ask.stageCard.sections), ...stageCardActions(ask), askId: ask.id });
    else if (observableOwnerTurn(definition(f, s.id), s)) {
      const d = definition(f, s.id);
      cards.set(s.id, { ...await questionCard(app, f, d, s, "owner-turn", { ask: ownerTaskLine(d), before: true }), options: [], askId: null });
    }
    else if (s.state === "blocked" && !s.control.gateReview) cards.set(s.id, { ...blockerCard(app, item, definition(f, s.id), s), options: [], askId: null });
  }
  return cards;
}
