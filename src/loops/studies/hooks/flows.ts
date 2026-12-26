// What a flow sees of studies (src/loops/flows/ports/object-ports.ts, ledger-ports.ts): the `trials`
// object, the direction still being tried on an item; the trials and fixes stages, which the study drives
// itself; and the study's ledger of a flow (its rounds, its planning materials, its follow-up and cards).
import type { App } from "../../../core/app.ts";
import { run } from "../../../core/db.ts";
import { now } from "../../../core/util.ts";
import { extend } from "../../../kernel/modules/extension-points.ts";
import { continuing, idleRounds, isStudy, trial } from "../store.ts";
import { cancelTrials, tickTrials } from "../trials.ts";
import { cancelFixReruns, fixMinutes, fixModelStage, isFixes, tickFixes } from "../fixes.ts";
import { pushAuthorized, pushSummary } from "../push.ts";
import { capabilitiesPath, planningMaterials } from "../materials.ts";
import { envMaterials, trialStage } from "../envs.ts";
import { attachFixQueue } from "../fix-queue.ts";
import { askStudyNextRound, checkStudyGate, followStudy, followStudyRound, studyFollower, studyFollowView, studyGate } from "../auto-follow.ts";

extend("studies", "flowObjectKinds", {
  order: 20, kind: "trials", label: "试验",
  find: async (app, item) => {
    const c = await continuing(app, item.id);
    return c ? { ref: `trials:${c.direction.id}`, title: c.direction.goal, status: c.direction.state, done: false, link: `#/items/${item.id}` } : null;
  },
});

// A trial's run that has to wait after all (its window or the model's allowance) is queued again.
const requeue = async (app: App, input: Record<string, unknown>, runId: string) => {
  await run(app.db, "update study_trials set state='queued',attempts=max(0,attempts-1),updated_at=? where id=? and run_id=?", now(), String(input.trialId), runId);
};

extend("studies", "flowStageDrivers", {
  order: 10, kind: "fixes", start: { note: "逐条改缺陷，评审通过后重跑", round: false }, failed: "无法改",
  tick: (app, item, f, d, s, at, chooseAI) => tickFixes(app, item, f, d, s, at, chooseAI),
  cancel: (app, itemId) => cancelFixReruns(app, itemId),
  usedMinutes: (app, s, at) => fixMinutes(app, s, at),
  runStage: (_app, f, d) => ({ ...fixModelStage(f, d), id: d.id, escalate: undefined }),
  requeue,
  canPush: (app, itemId) => pushAuthorized(app, itemId),
});

extend("studies", "flowStageDrivers", {
  order: 20, kind: "trials", start: { note: "按确认的方向逐个去试", round: true }, failed: "无法开始试验",
  idle: async (app, itemId) => await continuing(app, itemId) ? null : "没有要做的试验",
  tick: (app, item, f, d, s, at, chooseAI) => tickTrials(app, item, f, d, s, at, chooseAI),
  cancel: (app, itemId) => cancelTrials(app, itemId),
  runStage: async (app, f, d, input) => trialStage(app, f.itemId, (await trial(app, String(input.trialId))).env, d),
  requeue,
  canPush: (app, itemId) => pushAuthorized(app, itemId),
});

extend("studies", "flowLedgers", {
  keeps: (f) => isStudy(f),
  idleRounds: (app, itemId, includeCurrent, at) => idleRounds(app, itemId, includeCurrent, at),
  wrapsUp: (d) => isFixes(d) || !!d.tools?.includes("record_finding"),
  roundSummary: (app, f) => pushSummary(app, f),
  continuing: async (app, itemId) => {
    const c = await continuing(app, itemId);
    return c ? { goal: c.direction.goal, remaining: c.remaining } : null;
  },
  planning: (app, item) => planningMaterials(app, item),
  environments: (app, itemId) => envMaterials(app, itemId),
  featureList: (itemId) => capabilitiesPath(itemId),
  followRound: async (app, f, runId, note) => { await followStudyRound(app, f, "start", runId, note); },
  followNow: async (app, itemId, userId) => { await followStudy(app, itemId, userId); },
  follower: (app, itemId) => studyFollower(app, itemId),
  followView: (app, itemId) => studyFollowView(app, itemId),
  // The follower handed back is the one follower() gave: the study's follow-up.
  askNextRound: (app, f, follow, idle) => askStudyNextRound(app, f, follow as Parameters<typeof askStudyNextRound>[2], idle),
  gate: (app, follow, input) => studyGate(app, follow as Parameters<typeof studyGate>[1], input),
  checkGate: (app, ask, ctx, by, choice, startsWork) => checkStudyGate(app, ask, ctx, by, choice, startsWork),
  attach: (app) => attachFixQueue(app),
});
