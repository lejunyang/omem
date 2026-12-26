import { seqFlatMap, seqMap } from "../../core/seq.ts";
import { autoFollowFor } from "../supervise/auto-follow.ts";
import { checkStudyGate, studyGate } from "./auto-follow.ts";
import { finishStage } from "../flows/plugins/gates.ts";
import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { HttpError, json, newId, now } from "../../core/util.ts";
import { getItem } from "../../context/items/store.ts";
import { describeStage } from "../flows/definitions.ts";
import { answerAsk, getAsk, registerAskHandler } from "../../kernel/asks/asks.ts";
import { artifactInbox, artifactsByIds, attachPath, attachText } from "../../kernel/agent/run/artifacts.ts";
import { getRun, setRunOutput } from "../../kernel/agent/run/runs.ts";
import { changeStage, getStage, itemFlow, type FlowActor } from "../flows/store.ts";
import { studyOperation } from "../flows/engine.ts";
import { assertOwner, confirmDirection, direction, findings, idleRounds, isOpenDirection, isStudy, normalize, saveProposals, trial, trials, directions, type Direction, type PlannedTrial, type Trial } from "./store.ts";
import { coverage } from "./materials.ts";
import { resultSchema, type FollowTrial, type Proposal, type TrialReport } from "./schema.ts";
import { studyScope } from "./scope.ts";
import { checkDirectionChoice, resolveEnv, thirdPartyReason } from "./envs.ts";
import { captureBaseline } from "./workspace.ts";
import { studyPushes } from "./push.ts";
import { findingFix } from "./fix.ts";
import { queuePositions } from "./fix-queue.ts";

/** Resolve the stage from the host's flow copy, never from the caller's task text. */
export async function runStage(app: App, runId: string) {
  const r = await getRun(app, runId);
  const f = typeof r.input.itemId === "string" ? await itemFlow(app, r.input.itemId) : null;
  return { r, f, d: f?.definition.stages.find((d) => d.id === r.input.stageId) };
}
export async function assertLedgerReader(app: App, runId: string | null) {
  if (!runId) return;
  const { r, d } = await runStage(app, runId);
  if (d?.tools?.includes("propose_directions") || Array.isArray(r.input.stageTools) && r.input.stageTools.includes("propose_directions")) throw new HttpError(403, "定方向阶段不能读取记录；提交以后由宿主对账");
}
export function proposeDirections(app: App, p: Proposal, by: FlowActor & { userId: string }) {
  return studyOperation(app, p.item, async () => {
    await assertOwner(app, p.item, by.userId);
    if (!by.runId) throw new HttpError(403, "只能由定方向阶段的运行交提案");
    const { r, f, d } = await runStage(app, by.runId);
    if (r.kind !== "flow-stage" || !f || f.endedAt || f.itemId !== p.item || f.startedAt !== r.input.flowStartedAt || !d?.tools?.includes("propose_directions")) throw new HttpError(403, "这不是定方向阶段的运行");
    const s = await getStage(app, p.item, d.id);
    if (s.state !== "doing" || s.control.runId !== r.id || s.control.reported) throw new HttpError(409, "这次定方向已结束或已交提案");
    // Coverage counts trials by the headings they name, so a name must be one of the list's own.
    const listed = (await coverage(app, await getItem(app, p.item))).features.map((f) => normalize(f.title));
    const unknown = [...new Set(p.directions.flatMap((d) => d.trials.flatMap((t) => t.features ?? [])).filter((n) => !listed.includes(normalize(n))))];
    if (unknown.length) throw new HttpError(400, listed.length ? `features 填功能清单里的二级标题原文，这些对不上：${unknown.join("、")}` : `还没有功能清单，features 先不填：${unknown.join("、")}`);
    const proposed = await saveProposals(app, { ...p, directions: await seqMap(p.directions, async (d) => ({ ...d, env: (await resolveEnv(app, p.item, d.env ?? "")).id })) }, f.round);
    const text = proposed.length ? [`这一轮提了 ${proposed.length} 个方向，选一个：`, ...await seqMap(proposed, async (d, i) => {
      const env = await resolveEnv(app, p.item, d.env), removed = json<{ object: string; check: string; prior: string }[]>(d.removed, []);
      return [`**${i + 1}. ${d.goal}**`, `- 做法：${d.approach}`, `- 验收：${d.acceptance}`, `- 在哪跑：${env.name}`,
        d.third_party ? `- ${env.thirdParty ? "这个方向要执行第三方样本的代码，所选环境允许执行。" : thirdPartyReason}` : "",
        `- ${json<unknown[]>(d.plan, []).length} 个试验，${removed.length} 个以前做过并被去掉${removed.length ? `：${removed.map((t) => `${t.object} × ${t.check}（${t.prior}）`).join("；")}` : ""}`,
        `- 预计花费：${d.estimate || "未估算"}`].filter(Boolean).join("\n");
    })].join("\n\n") : `这一轮没有提出方向\n${p.note || "没有值得做的方向"}`;
    const budgets = (await seqMap(f.definition.stages.filter((d) => typeof d.by === "object" && "object" in d.by && d.by.object === "trials"), async (d) => {
      const words = await describeStage(d);
      return `「${d.name}」这一段：${[words.budget, words.ai].filter(Boolean).join("；") || "没有设预算"}。要改，在事项页这一段的“预算”里改。`;
    })).join("\n");
    const follow = await autoFollowFor(app, "study", p.item);
    const who = follow ? "跟进助手" : "本人";
    const ask = await studyGate(app, follow, { runId: null, userId: (await getItem(app, p.item)).userId, question: [text, p.note && proposed.length ? p.note.trim() : "", budgets, proposed.length ? "回答时可以附一句要改的地方。" : ""].filter(Boolean).join("\n\n"), options: proposed.length ? [...proposed.map((d) => ({ label: d.goal })), { label: "这一轮不跑" }] : [{ label: "知道了" }], allowText: true, context: { handler: "study-plan", itemId: p.item, stageId: d.id, startedAt: f.startedAt, round: f.round, directions: proposed.map((d) => d.id) } });
    await changeStage(app, p.item, d.id, "doing", { askId: ask.id, waitingOn: follow ? who : "owner", control: { ...s.control, reported: true } }, by, `提案已交，等${who}选方向${p.note?.trim() ? `。${p.note.trim()}` : ""}`);
    return `提案已交，等${who}选择：${ask.id}`;
  });
}
registerAskHandler("study-plan", async (app, ask, ctx) => {
  const itemId = String(ctx.itemId), stageId = String(ctx.stageId);
  const f = (await itemFlow(app, itemId))!, s = await getStage(app, itemId, stageId), item = await getItem(app, itemId);
  const followed = ask.answeredBy === "supervisor", who = followed ? "跟进助手" : "本人";
  const by = { actor: followed ? "supervisor" : "owner", userId: item.userId };
  if (ask.choice === null) {
    const follow = await autoFollowFor(app, "study", itemId);
    const again = await studyGate(app, follow, { runId: null, userId: item.userId, question: ask.question, options: ask.options, allowText: true,
      context: { handler: "study-plan", itemId, stageId, startedAt: f.startedAt, round: f.round, directions: ctx.directions } });
    await changeStage(app, itemId, stageId, "doing", { askId: again.id, waitingOn: follow ? "跟进助手" : "owner" }, { actor: "host" }, "请先选择方向或这一轮不跑，可另附改动要求");
    return;
  }
  const ids = ctx.directions as string[], id = ids[ask.choice];
  const label = ask.options[ask.choice ?? -1]?.label ?? "";
  const note = (ask.answer ?? "").startsWith(label) ? (ask.answer ?? "").slice(label.length).replace(/^[：:，,\s]+/, "") : ask.answer ?? "";
  let baselineNote = "";
  if (id) {
    const allowCode = await checkDirectionChoice(app, itemId, await direction(app, id), typeof ctx.allowCode === "boolean" ? ctx.allowCode : undefined);
    const { baseline, headFallbacks } = await captureBaseline(app, itemId);
    await confirmDirection(app, id, note, baseline, allowCode);
    if (headFallbacks.size) baselineNote = `\n${[...headFallbacks.values()].join("、")} 的代码索引基线引用不可用，使用本地 HEAD。`;
  }
  for (const other of ids.filter((x) => x !== id)) await run(app.db, "update study_directions set state='dropped',conclusion='本轮未选',updated_at=? where id=? and state='proposed'", now(), other);
  await finishStage(app, itemId, stageId, "done", { askId: null, waitingOn: null, control: { ...s.control, reported: true } }, by, id ? `${who}确认方向：${(await direction(app, id)).goal}${note ? `；${note}` : ""}${baselineNote}` : `${who}确认这一轮不跑`);
  if (!id) {
    const start = f.definition.stages.findIndex((d) => d.id === stageId);
    for (const d of f.definition.stages.slice(start + 1)) await changeStage(app, itemId, d.id, "skipped", { control: { reported: true } }, by, ids.length ? `${who}选择这一轮不跑` : `这一轮没有提出方向，${who}已知晓`);
  }
  await run(app.db, "update item_flows set auto_streak=0,updated_at=? where item_id=?", now(), itemId);
}, async (app, ask, ctx, by, answer) => {
  const id = answer.choice === null ? undefined : (ctx.directions as string[])[answer.choice];
  const f = await checkStudyGate(app, ask, ctx, by, answer.choice, !!id);
  if (id) await checkDirectionChoice(app, f.itemId, await direction(app, id), typeof ctx.allowCode === "boolean" ? ctx.allowCode : undefined);
}, (app, ctx, answer) => studyOperation(app, String(ctx.itemId), answer));

export async function reportTrial(app: App, report: TrialReport, by: FlowActor & { userId: string }) {
  const t = await trial(app, report.trial);
  await assertOwner(app, t.item_id, by.userId);
  if (!by.runId || t.run_id !== by.runId) throw new HttpError(403, "只能由这个试验自己的运行交结果");
  const { r, f, d } = await runStage(app, by.runId);
  const s = d && f ? await getStage(app, f.itemId, d.id) : null;
  if (r.kind !== "study-trial" || !f || f.endedAt || f.startedAt !== r.input.flowStartedAt || !s || s.state !== "doing" || s.control.runId !== by.runId || t.state !== "running") throw new HttpError(409, "这个试验已不是当前的运行");
  const evidence: string[] = [];
  for (const ref of report.evidence ?? []) {
    if (ref.startsWith("src:")) { evidence.push(ref); continue; }
    const taken = await attachPath(app, by.runId, ref, [artifactInbox(app, by.runId)], { source: "agent", by: by.actor });
    if (!taken.made.length || taken.skipped.length) throw new HttpError(400, `证据没有收下：${taken.skipped.join("；") || ref}`);
    evidence.push(...taken.made.map((a) => a.id));
  }
  // Revalidate after copying artifacts: an owner action may have cancelled this run meanwhile.
  await studyOperation(app, t.item_id, async () => {
    if ((await trial(app, t.id)).state !== "running" || (await itemFlow(app, t.item_id))?.endedAt || (await getStage(app, t.item_id, d!.id)).control.runId !== by.runId) throw new HttpError(409, "试验已结束或被取消");
    if (report.evidence_text) evidence.push((await attachText(app, r.id, report.evidence_text, { source: "agent", by: by.actor, caption: "试验证据" })).id);
    await run(app.db, "update study_trials set state='reported',result=?,summary=?,evidence=?,findings=?,unsure=?,updated_at=? where id=?", report.result, report.summary, JSON.stringify(evidence), JSON.stringify(report.findings ?? []), report.unsure ? 1 : 0, now(), t.id);
  });
  return "已记下试验结果；候选发现由小结归并。";
}
/**
 * A trial the study's follow-up ran as a plain agent run (a rerun, a real project the plan did not list)
 * goes into the study's record like any other, with what the follow-up verified. A summary already
 * written (or skipped) for this round runs again to merge it.
 */
export async function recordFollowTrial(app: App, superviseRunId: string, a: FollowTrial) {
  const { getLongTask } = await import("../supervise/long-tasks.ts");
  const task = await getLongTask(app, String((await getRun(app, superviseRunId)).input.longTaskId));
  if (task.sourceKind !== "study" || !task.sourceId) throw new HttpError(400, "只有跟进研究时才能把运行记成研究的试验");
  const itemId = task.sourceId, r = await getRun(app, a.run);
  if (r.kind !== "agent" || r.input.longTaskId !== task.id) throw new HttpError(400, "只能记本长任务里派出的运行");
  if (!["done", "failed"].includes(r.status)) throw new HttpError(409, "运行还没结束，结束后再记");
  const filed = await studyOperation(app, itemId, async () => {
    const f = await itemFlow(app, itemId);
    if (!f || f.endedAt || !isStudy(f)) throw new HttpError(409, "研究流程已结束");
    if (await one(app.db, "select 1 from study_trials where run_id=?", r.id)) throw new HttpError(409, "这次运行已经记成试验");
    const all = await directions(app, itemId);
    const d = a.direction ? all.find((x) => x.id === a.direction) : all.filter(isOpenDirection).at(-1) ?? all.filter((x) => x.state === "done").at(-1) ?? all.at(-1);
    if (!d) throw new HttpError(a.direction ? 400 : 409, a.direction ? "direction 必须是本研究的方向" : "研究还没有方向，先走一轮定方向");
    const id = newId("st"), at = now();
    const seq = Math.max(0, ...(await trials(app, itemId)).filter((t) => t.direction_id === d.id).map((t) => t.seq)) + 1;
    await run(app.db, `insert into study_trials(id,item_id,direction_id,round,seq,object,"check",env,state,result,summary,run_id,created_at,updated_at)
      values(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, itemId, d.id, f.round, seq, a.object, a.check, d.env, "reported", a.result,
      `${a.summary}\n\n跟进补跑，运行 ${r.id}`, r.id, at, at);
    const summary = f.definition.stages.find((s) => s.tools?.includes("record_finding"));
    const stage = summary ? await getStage(app, itemId, summary.id) : null;
    const finished = stage?.state === "done" || stage?.state === "skipped";
    // Still writing, but it read the record before this trial was there: start it again with the trial in.
    const read = stage?.state === "doing" && !!stage.control.runId && !!(await getRun(app, stage.control.runId)).output.ledgerReadAt;
    return { id, round: f.round, summary: summary && (finished || read) ? summary : null, restarted: read, waiting: !!summary && !finished };
  });
  if (filed.summary) {
    const { reopenStage } = await import("../flows/engine.ts");
    await reopenStage(app, itemId, filed.summary.id, `跟进补记了试验 ${filed.id}（运行 ${r.id}）。只归并这一轮还没进发现的试验，已有发现用 same_as 合并依据，不要重记。`,
      [`run:${r.id}`], { actor: "supervisor", runId: superviseRunId, userId: (await getItem(app, itemId)).userId }, { feedback: true });
    return `已记成第 ${filed.round} 轮的试验 ${filed.id}；「${filed.summary.name}」${filed.restarted ? "已经读过记录，重新开始" : "已重开"}，会把它归并进发现。`;
  }
  return `已记成第 ${filed.round} 轮的试验 ${filed.id}${filed.waiting ? "；这一轮的小结还没写完，写时会一起归并" : ""}。`;
}
/** A trial's screenshots as Markdown a finding's body can carry as they are. */
async function images(app: App, t: Trial) {
  const shots = (await artifactsByIds(app, json<string[]>(t.evidence, []).filter((r) => !r.startsWith("src:")))).filter((a) => a.kind === "image");
  return shots.length ? `\n图片（要放进发现正文就原样抄这一行）：${shots.map((a) => `![${(a.caption || a.name).replace(/[[\]]/g, "")}](${a.url})`).join(" ")}` : "";
}
function trialCounts(own: Trial[]) {
  return Object.fromEntries(["queued", "running", "skipped", ...resultSchema.options].map((key) => [key, own.filter((t) => t.state === key || t.result === key).length]));
}
function ledgerDirection(d: Direction, history: Trial[]) {
  const counts = trialCounts(history.filter((t) => t.direction_id === d.id));
  const tally = resultSchema.options.map((result) => `${result} ${counts[result]}`);
  tally.push(`未完成 ${counts.queued + counts.running}`);
  if (counts.skipped) tally.push(`跳过 ${counts.skipped}`);
  const lines = [`${d.id} 第 ${d.round} 轮（${d.state}）${d.goal}`, `验收：${d.acceptance}`, `试验：${tally.join(" / ")}`];
  if (d.state === "done" || d.state === "dropped") lines.push(`结论：${d.conclusion.split(/\r?\n/, 1)[0] || "未写"}`);
  return lines.join("\n");
}
export async function readLedger(app: App, input: { item: string; direction?: string; object?: string; result?: string; round?: number; limit?: number }, runId: string | null) {
  await assertLedgerReader(app, runId);
  // A summary that already read the record misses a trial filed afterwards (recordFollowTrial restarts it).
  if (runId) await setRunOutput(app, runId, { ledgerReadAt: now() });
  const history = await trials(app, input.item);
  const entries = await findings(app, input.item), positions = queuePositions(entries);
  const currentRound = !input.direction && input.round === undefined ? (await itemFlow(app, input.item))?.round : undefined;
  const related = (await directions(app, input.item)).filter((d) => {
    if (input.direction && d.id !== input.direction) return false;
    if (input.round !== undefined) return d.round === input.round;
    return !!input.direction || d.round === currentRound || isOpenDirection(d);
  });
  const selected = history.filter((t) =>
    (!input.direction || t.direction_id === input.direction) && (!input.object || t.object.includes(input.object)) &&
    (!input.result || t.result === input.result) && (!input.round || t.round === input.round)
  ).sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, input.limit ?? 200);
  return [
    "## 方向", ...related.map((d) => ledgerDirection(d, history)),
    "## 试验", ...await seqMap(selected, async (t) => [
      `${t.id} 第 ${t.round} 轮 方向 ${t.direction_id} ${t.object} × ${t.check}（${t.state}/${t.result ?? "未交"}${t.peer ? `，在设备 ${t.peer} 上跑` : ""}）`,
      t.summary, `证据：${t.evidence}${await images(app, t)}`, `候选发现：${t.findings}`,
    ].join("\n")),
    "## 已有发现", ...await seqMap(entries, async (f) => {
      const fix = await findingFix(app, f);
      const queued = positions.get(f.id);
      return `${f.id}（${f.fixed_at ? `已改好：${f.fixed_note || "未写依据"}` : f.state}${queued ? `，排第 ${queued} 个等改` : ""}）${f.title}\n${f.repro}\n本人判定原因：${f.state_reason || "未写"}\n依据：${f.trials}${f.work_id ? `\n已有改动：${fix?.status ?? "交办记录不可用"}；重跑：${fix?.verified ?? "未验证"}；试验：${fix?.reruns.join("、") || "无"}` : ""}`;
    }),
  ].join("\n\n");
}
/** The owner picks this round's direction on the item page (null: no run this round): the same answer as on the card. */
export async function chooseDirection(app: App, itemId: string, directionId: string | null, note: string | undefined, by: string, allowCode?: boolean) {
  await assertOwner(app, itemId, by);
  if (allowCode && !(await studyScope(app, itemId)).allowCode) throw new HttpError(409, "先在研究范围里打开可以改代码");
  const f = await itemFlow(app, itemId);
  const d = f && !f.endedAt ? f.definition.stages.find((d) => d.tools?.includes("propose_directions")) : undefined;
  const askId = d ? (await getStage(app, itemId, d.id)).askId : null;
  const ask = askId ? await getAsk(app, askId) : null;
  if (!ask || ask.status !== "pending" || ask.handler !== "study-plan") throw new HttpError(409, "现在没有等你选的方向");
  const ids = (JSON.parse((await one<{ context: string | null }>(app.db, "select context from asks where id=?", ask.id))?.context ?? "{}") as { directions?: string[] }).directions ?? [];
  const choice = directionId === null ? ask.options.length - 1 : ids.indexOf(directionId);
  if (choice < 0) throw new HttpError(404, "这个方向不在这一轮的提案里");
  if (directionId) {
    await checkDirectionChoice(app, itemId, await direction(app, directionId), allowCode);
    await run(app.db, "update asks set context=json_set(context,'$.allowCode',json(?)) where id=?", JSON.stringify(allowCode ?? (await studyScope(app, itemId)).allowCode), ask.id);
  }
  await answerAsk(app, ask.id, { choice, text: note?.trim() || undefined, by });
}
/** The ledger as the item page shows it: directions with how their trials went, the latest trials, findings with the trials they rest on. */
export async function studyView(app: App, itemId: string) {
  const item = await getItem(app, itemId), history = await trials(app, itemId);
  const entries = await findings(app, itemId), positions = queuePositions(entries);
  const present = async (t: Trial) => {
    const evidence = json<string[]>(t.evidence, []);
    return { id: t.id, directionId: t.direction_id, round: t.round, seq: t.seq, object: t.object, check: t.check, env: t.env, state: t.state, result: t.result, summary: t.summary,
      evidence, artifacts: await artifactsByIds(app, evidence.filter((r) => !r.startsWith("src:"))), findings: json<{ kind: string; title: string; repro: string }[]>(t.findings, []),
      features: json<string[]>(t.features, []), fixOf: t.fix_of, workId: t.work_id, commits: json<Record<string, string>>(t.commits, {}), runId: t.run_id, peer: t.peer, peerRunId: t.peer_run, attempts: t.attempts, prior: t.prior, unsure: !!t.unsure, escalated: !!t.escalated, updatedAt: t.updated_at };
  };
  return {
    scope: await studyScope(app, itemId), pushes: await studyPushes(app, itemId),
    directions: (await directions(app, itemId)).map((d) => {
      const own = history.filter((t) => t.direction_id === d.id);
      return { id: d.id, round: d.round, goal: d.goal, approach: d.approach, acceptance: d.acceptance, env: d.env, estimate: d.estimate, state: d.state, conclusion: d.conclusion, note: d.note,
        allowCode: !!d.allow_code, thirdParty: !!d.third_party, baseline: json<Record<string, string>>(d.baseline, {}), plan: json<PlannedTrial[]>(d.plan, []), removed: json<(PlannedTrial & { prior: string })[]>(d.removed, []),
        counts: trialCounts(own),
        createdAt: d.created_at, updatedAt: d.updated_at };
    }),
    trials: await seqMap([...history].sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id)).slice(0, 200), present),
    findings: await seqMap(entries, async (f) => ({ id: f.id, kind: f.kind, title: f.title, repro: f.repro, state: f.state, stateReason: f.state_reason, sameAs: f.same_as, createdAt: f.created_at, updatedAt: f.updated_at,
      round: f.round, fixedAt: f.fixed_at, fixedNote: f.fixed_note, queued: positions.get(f.id) ?? null, fixNote: f.fix_note, revised: f.revised ? json<{ kind: string; title: string; repro: string } | null>(f.revised, null) : null,
      fix: await findingFix(app, f), trials: await seqFlatMap(json<string[]>(f.trials, []), async (id) => { const t = history.find((t) => t.id === id); return t ? [await present(t)] : []; }) })),
    coverage: await coverage(app, item), idleRounds: await idleRounds(app, itemId),
  };
}
