import { seqFind, seqFlatMap, seqMap } from "../../../core/seq.ts";
import { drivenStage, requireLedger, type FlowFollower } from "../ports/ledger-ports.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { decide, decisionReady } from "../../../kernel/asks/decision.ts";
import { truncate, webLink } from "../../../core/util.ts";
import { createAsk, getAsk, reviseAsk } from "../../../kernel/asks/asks.ts";
import { getItem, type Item } from "../../../context/items/store.ts";
import { itemMaterials } from "../../../context/items/work/materials.ts";
import { reqBrief } from "../../../context/items/work/requirements.ts";
import { type FlowStage, describeStage } from "../definitions.ts";
import { timeLabel } from "../timing.ts";
import { latestCodeWork } from "../objects.ts";
import { asksBeforeStart, assigneeFor, displayName, gatePerson, personLabel, type Assignee } from "../people.ts";
import { changeStage, markProgress, getStage, itemFlow, itemStages, ownerWait, type ItemFlow, type StageRow, type StageChoice } from "../store.ts";
import { pendingReconcileAsk } from "../reconcile.ts";
import { pendingPushConfirmation } from "../owner-turn.ts";
import { appendCardEvidence, choiceLabel, choicesProblem, flowEvidenceLinks, stageCard, stageCardLabels, stageCardText, type StageCard } from "../stages/card.ts";
import { canResumeStage } from "../stages/retry.ts";
import { host, definition, withdraw, stageName } from "./state.ts";

type AskParts = { ask: string; result?: string; evidence?: string[]; plan?: boolean; before?: boolean; after?: boolean };
/**
 * A question the owner can decide from the card alone: which item and stage, what is being decided,
 * then only what bears on it (the result, what the stage will do, what is done before it, what starts
 * after it, how much evidence) as short labelled paragraphs. Internal ids stay on the item page.
 */
/** `to`: the card goes to someone other than the item's owner, who reads the owner's own stage by the owner's name, not as “你来做”. */
export async function questionCard(app: App, f: ItemFlow, d: FlowStage, s: StageRow, kind: string, p: AskParts, to?: string) {
  const rows = await itemStages(app, f.itemId), item = await getItem(app, f.itemId);
  const ups = d.needs.map((id) => ({ def: f.definition.stages.find((x) => x.id === id), row: rows.find((r) => r.id === id) })).filter((u) => u.def && u.row && ["done", "skipped"].includes(u.row.state));
  const next = f.definition.stages.filter((x) => x.needs.includes(d.id)).map((x) => x.name);
  const said = await describeStage(d, personLabel(app, false, item.spaceId));
  const w = to && d.by === "owner" ? { ...said, carrier: `${await displayName(app, item.userId)}来做` } : said;
  const work = [s.by, ...(p.evidence ?? [])].find((ref) => ref?.startsWith("code-work:"));
  const codeStage = [d.by, d.done].some(spec => typeof spec === "object" && "object" in spec && spec.object === "code-work")
    || typeof d.done === "object" && "signal" in d.done && ["git.pushed", "git.merged"].includes(d.done.signal);
  const workId = work ? work.slice("code-work:".length) : codeStage ? (await latestCodeWork(app, item))?.latestId : undefined;
  const links = [
    s.control.runId ? `[承担者运行](${webLink(app, `#/runs/${s.control.runId}`)})` : "",
    workId ? `[交办运行](${webLink(app, `#/runs/${workId}`)})` : "",
  ].filter(Boolean).join("　");
  // Who does it and when it counts as done are sentences of their own, not a bracket after the plan;
  // the default "交了结果就算做完" says nothing and is left out.
  // How the owner's own stage counts as done is the owner's business, not that of the person letting it start.
  const doneLine = w.done && w.done !== "交了结果就算做完" && !(to && d.by === "owner") ? `怎样算做完：${w.done}` : "";
  return stageCard(app, item, d, kind, {
    problem: p.ask,
    result: p.result ? askNote(p.result) : "",
    // Each stage before, by its one-line summary (a stage note's first paragraph, rules in src/kernel/agent/roles/_common.md);
    // its full report stays on the flow page.
    before: p.before && ups.length ? (await seqMap(ups, async ({ def, row }) => {
      const said = row!.note ? leadSentence(await resultNote(app, f.itemId, row!)) : "";
      return `${def!.name}（${row!.state === "skipped" ? "跳过了" : "已完成"}）${said ? `：${said}` : ""}`;
    })).join("\n") : "",
    plan: p.plan ? [/[。！？]$/.test(w.carrier) ? w.carrier : `${w.carrier}。`, d.note ? askNote(d.note, 400) : "", doneLine].filter(Boolean).join("\n") : "",
    next: p.after && next.length ? `${kind === "done" ? "确认后" : "做完后"}接着：${next.join("、")}` : "",
    evidence: [links, flowEvidenceLinks(app, item.id, p.evidence ?? []), stageLinks(s)].filter(Boolean).join("\n\n"),
    textAction: kind === "gate" || kind === "when" ? "按这句话开始" : kind === "done" || kind === "refuse" ? "按这句话重做" : kind === "skip" ? "按这句话跳过" : kind === "person" ? "记一笔" : "",
  });
}
// The owner's "确认" overwrites a stage's latest line; what the stage produced is the last thing its
// carrier said, falling back to that line.
export async function resultNote(app: App, itemId: string, row: StageRow) {
  const said = await one<{ id: number; note: string }>(app.db, "select id, note from item_stage_log where item_id=? and stage_id=? and actor not in ('host','owner') and note<>'' order by id desc limit 1", itemId, row.id);
  if (!said) return row.note;
  // The host put the stage back to work or blocked it for a reason of its own since then (it now follows a coding
  // round, the round ended unapproved): what the carrier wrote describes an earlier state, the stage's own line is current.
  const moved = await one(app.db, "select 1 from item_stage_log where item_id=? and stage_id=? and id>? and actor='host' and to_state in ('doing','blocked') and from_state<>to_state limit 1", itemId, row.id, said.id);
  return moved ? row.note : said.note;
}

/**
 * A stage note's opening paragraph, which is its one-sentence summary; a heading the carrier put first
 * is dropped. Over 200 characters it ends at the last full sentence that fits, never mid-word.
 */
function leadSentence(note: string) {
  const first = askNote(note).split(/\n\s*\n/).map((p) => p.replace(/^\*\*[^*\n]{1,12}\*\*[：:]?\s*/, "").trim()).find(Boolean) ?? "";
  const line = first.replace(/\s*\n\s*/g, " ");
  if (line.length <= 200) return line;
  const end = Math.max(...["。", "；", "！", "？"].map((m) => line.lastIndexOf(m, 200)));
  return end > 40 ? line.slice(0, end + 1) : truncate(line, 200);
}
export const askNote = (note: string, max = Infinity) => truncate(note.replace(/\s*[（(]?`?\b(?:ask|r|n|i)0m[0-9a-z]{10,}\b`?[）)]?/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim(), max);

/**
 * `to`: the named person the stage is handed to (loops/flows/people.ts). The card goes to them, through their
 * own channels; the context says so, which is what lets them, and not only the item's owner, answer it.
 */
export async function question(app: App, f: ItemFlow, d: FlowStage, s: StageRow, kind: NonNullable<StageRow["control"]["question"]>, parts: AskParts, labels: string[], follow: FlowFollower | null = null, to?: string) {
  const owner = (await getItem(app, f.itemId)).userId, person = to && to !== owner ? to : undefined;
  if (s.askId && s.control.question === kind) {
    const old = await getAsk(app, s.askId);
    if (old.status === "pending" && old.userId === (person ?? owner)) return s.askId;
  }
  await withdraw(app, s);
  const card = await questionCard(app, f, d, s, kind, parts, person);
  const input = { runId: null, userId: person ?? owner, question: stageCardText(card), options: labels.map((label) => ({ label })), allowText: true,
    context: { handler: "flow-stage", itemId: f.itemId, stageId: d.id, startedAt: f.startedAt, round: f.round, kind, stageCard: card, ...(person ? { person } : {}) } };
  // A card the flow's follower answers for the owner goes to it through the ledger it follows for.
  const via = person ? null : follow;
  return (via ? await requireLedger().gate(app, via, input) : await createAsk(app, input)).id;
}
// 旧卡补充依据的标题也要识别，更新时只保留最新一份。
export const evidenceHeading = "**核对时查到的依据**";
export const evidenceSeparator = /(?:^|\n\n)\*\*(?:核对时|对账)查到的依据\*\*\n/;

export async function reviseCompletionAsk(app: App, askId: string, card: StageCard) {
  const [, extra] = (await getAsk(app, askId)).question.split(evidenceSeparator);
  const supplement = extra ? `${evidenceHeading}\n${extra}` : "";
  return reviseAsk(app, askId, stageCardText(card) + (supplement ? `\n\n${supplement}` : ""), undefined, supplement ? appendCardEvidence(card, supplement) : card);
}

function stageLinks(stage: StageRow) {
  return (stage.control.links ?? []).map(({ label, url }) => `[${label.replace(/[[\]]/g, "")}](${url})`).join("　");
}

export function blockerCard(app: App, item: Item, d: FlowStage, s: StageRow, step?: { action: string; why?: string; evidence?: string[]; extra?: string }) {
  const wait = s.waitingOn && s.waitingOn !== "owner" ? `等${s.waitingOn.replace(/^等+/, "")}` : "";
  const refs = [...new Set([...s.evidence, ...step?.evidence ?? [], ...s.control.runId ? [s.control.runId] : []])];
  const current = ROUTINE.has(s.note) ? "" : askNote(s.note);
  const choices = blockerChoices(s);
  // The stage definition's own instruction is what it was meant to do, not what to do now: once the
  // carrier said where it stands, that plan is often already done or overtaken, so it is left out.
  const plan = s.control.waitUntil && s.control.externalRetry ? `到 ${timeLabel(s.control.waitUntil, app.config.timezone)} 后自动重试。`
    : s.control.budgetExceeded ? "要继续，可以在事项流程页调整这一段的预算；不再做也可以在流程页结束这一段。" : current ? "" : d.note;
  return stageCard(app, item, d, "blocked", {
    current,
    problem: step ? [step.action, step.why && `助手做不了：${step.why}`, choices.length ? choicesProblem(choices) : ""].filter(Boolean).join("\n\n") : s.control.budgetExceeded ? "阶段预算用完了，要决定是否继续。" : choices.length ? choicesProblem(choices) : wait || "这一段尚未完成。",
    plan: [plan, step?.extra].filter(Boolean).join("\n\n"),
    evidence: [flowEvidenceLinks(app, item.id, refs), stageLinks(s)].filter(Boolean).join("\n\n"),
    choices, links: s.control.links,
  });
}

/** The carrier's options on a blocked stage, the recommended one first; none once the stage has moved on. */
export function blockerChoices(s: StageRow): StageChoice[] {
  if (s.state !== "blocked" || s.control.budgetExceeded || s.control.gateReview) return [];
  const choices = s.control.choices ?? [];
  return [...choices.filter(c => c.recommended), ...choices.filter(c => !c.recommended)];
}

/**
 * Concrete choices carry the decision. Only a block with no action of its own uses the generic controls.
 */
export function blockerOptions(d: FlowStage, s: StageRow) {
  const choices = blockerChoices(s);
  if (choices.length) return [...choices.map(choiceLabel), stageCardLabels.hold].map(label => ({ label }));
  if (s.control.links?.length && canResumeStage(d, s))
    return [stageCardLabels.verify, stageCardLabels.hold].map(label => ({ label }));
  return [...(s.state === "blocked" && canResumeStage(d, s) ? [stageCardLabels.resume] : []), stageCardLabels.handled, stageCardLabels.hold].map(label => ({ label }));
}

/** `when` 判断时看的：事项和各段到哪了，有需求点、前面阶段有结论的带上。 */
export async function whenMaterial(app: App, item: Item, f: ItemFlow, rows: StageRow[]) {
  const points = await reqBrief(app, (await itemMaterials(app, item.id)).filter((m) => m.kind === "req").map((m) => m.ref), { compact: true });
  const results = await seqFlatMap(f.definition.stages, async (d) => {
    const row = rows.find((r) => r.id === d.id && r.state === "done"), said = row ? askNote(await resultNote(app, item.id, row), 800) : "";
    return said && !ROUTINE.has(said) ? [{ 阶段: d.name, 结论: said }] : [];
  });
  return { title: item.title, detail: item.detail, stages: rows.map((r) => ({ id: r.id, state: r.state })),
    ...(points ? { 需求点: truncate(points, 4000) } : {}), ...(results.length ? { 前面阶段的结论: results } : {}) };
}

export async function askBlocker(app: App, item: Item, f: ItemFlow, d: FlowStage, s: StageRow) {
  if (!ownerWait(s.waitingOn) || s.askId || s.control.waitFor || s.control.upstream || d.tools?.includes("propose_directions") || drivenStage(d) || await pendingReconcileAsk(app, f, s)) return;
  if (s.control.runId && await one(app.db, "select 1 from asks where run_id=? and status='pending' limit 1", s.control.runId)) return;
  const card = blockerCard(app, item, d, s);
  const ask = await createAsk(app, { runId: null, userId: item.userId, question: stageCardText(card), options: blockerOptions(d, s), allowText: true,
    context: { handler: "flow-stage", itemId: item.id, stageId: d.id, startedAt: f.startedAt, kind: "blocked", stageCard: card, action: d.note || "先核对卡点，只在原有权限内补做没完成的部分。" } });
  await changeStage(app, item.id, d.id, s.state, { askId: ask.id }, host, s.note);
}
/**
 * `round`: a flow that starts its next round by itself has done so many stages unattended that the
 * new round asks first. That is the one place a count asks: rounds are the only thing here that can
 * go on without end. Between the stages of a round nothing counts: a stage whose definition says it
 * starts by itself starts, and one that must not (it sends, pushes, cannot be taken back) says
 * `gate: confirm`.
 */
export async function gate(app: App, f: ItemFlow, d: FlowStage, s: StageRow, kind: "when" | "gate", round = false) {
  const limit = kind === "gate" && round;
  // A gate a named person answers: the card goes to them; one who cannot take it now leaves the stage with the owner.
  const ref = kind === "gate" && !limit ? gatePerson(d) : null;
  let who: Assignee | null = null;
  if (ref) {
    const item = await getItem(app, f.itemId);
    try { who = await assigneeFor(app, ref, item); }
    catch (e) {
      await withdraw(app, s);
      await changeStage(app, f.itemId, d.id, "blocked", { askId: null, waitingOn: "owner", control: { ...s.control, question: undefined } }, host, `无法开始：${(e as Error).message}`);
      return;
    }
  }
  const other = !!who && who.waitingOn !== "owner";
  // The title already says it waits for the owner to start; the card says why only when that is not
  // simply how the stage was set up.
  const why = kind === "when" ? `这一段要做吗？条件是：${d.when}` : limit ? `这份流程会自己开始下一轮，${f.definition.repeat?.auto === undefined ? `已经连着自己做了 ${f.autoStreak} 段；开始新的一轮前先问你一次` : f.definition.repeat.auto ? `已经接连自己开始了 ${f.definition.repeat.auto} 轮；再开新的一轮前先问你一次` : "按设定每次开始前先问你"}。`
    : asksBeforeStart(d) && s.control.rework ? "这一段要重做，按设定开始前先问你。"
    : other ? `这件事是${await displayName(app, (await getItem(app, f.itemId)).userId)}的，按流程的设定，这一段开始前由你确认。` : "";
  const askId = await question(app, f, d, s, kind, { ask: why, plan: true, before: true }, kind === "when" ? ["要做", "跳过"] : other ? ["开始", "先别做"] : ["开始", "先别做", "跳过这一段"], null, who?.id);
  await changeStage(app, f.itemId, d.id, "gated", { askId, waitingOn: who?.waitingOn ?? "owner", assignee: who?.id ?? null, control: { ...s.control, question: kind, gateLimit: limit } }, host,
    kind === "when" ? "等本人判断这一段是否需要" : other ? `等${who!.name}确认开始` : "等本人确认开始", [], kind === "when" ? "when-ask" : limit ? "limit-ask" : "gate-ask");
  if (other) markProgress(app, f.itemId, { head: `「${d.name}」等${who!.name}确认开始`, announce: true });
}

/** What the owner wrote in this round when they finished, skipped or redid stages, newest first ("将问题发到 MR 吧"). */
async function ownerWords(app: App, f: ItemFlow, stages?: string[]) {
  return (await all<{ stage_id: string; note: string; at: string }>(app.db, `select stage_id, note, at from item_stage_log where item_id=? and round=? and actor='owner' and (to_state in ('done','skipped') or event in ('refuse','round-note')) and note<>''
    ${stages ? `and stage_id in (select value from json_each(?))` : ""} and at>=? order by id desc limit 6`, f.itemId, f.round, ...(stages ? [JSON.stringify(stages)] : []), f.roundStartedAt))
    .filter((r) => !ROUTINE.has(r.note) && !OWNER_DEFAULT.has(r.note) && !r.note.startsWith("上游「"));
}
export async function ownerSaidBrief(app: App, f: ItemFlow) {
  const words = await ownerWords(app, f);
  return words.length ? `本人在这一轮前面几段说的（以这些为准）：\n${words.map((r) => `- 「${stageName(f, r.stage_id)}」：${truncate(r.note, 400)}`).join("\n")}` : "";
}
const OWNER_DEFAULT = new Set(["本人确认完成", "本人做完了", "本人确认", "本人同意开始", "本人判断这一段要做"]);
/**
 * The owner's turn comes right after they finished the stage before it with words that already settle
 * it ("评审结论" finished with "将问题发到 MR 吧" settles "挑问题"): asking again is asking twice. A
 * decision model reads the words against what this stage asks; unsure or unavailable leaves it open.
 */
export async function ownerAlreadySaid(app: App, item: Item, f: ItemFlow, d: FlowStage) {
  if (!d.needs.length || !await decisionReady(app, "flow-done")) return null;
  const said = await seqFind(await ownerWords(app, f, d.needs), async (r) => {
    const up = await getStage(app, item.id, r.stage_id);
    return up.state === "done" && up.note === r.note;
  });
  if (!said) return null;
  const from = stageName(f, said.stage_id);
  try {
    const answer = await decide(app, { 事项: item.title, 本人在上一段说的: { 阶段: from, 原话: said.note }, 这一段: { 名称: d.name, 本人要做的: d.note ?? "", 完成条件: typeof d.done === "string" ? d.done : "本人说做完了" } },
      { type: "yesno", instructions: "本人完成上一段时写了这句话。按这句话，这一段要本人做的事是否已经定了（等于本人对这一段说了“做完了”）？只是相关、只说了一部分、或还要本人另外去做，答否。" }, { task: "flow-done" });
    return answer?.choice === "yes" && (answer.probabilities.yes ?? 1) >= 0.7 ? { from, note: said.note } : null;
  } catch { return null; }
}
/** The action card for explicit owner confirmation and the push fallback. */
export const ownerTurn = (app: App, f: ItemFlow, d: FlowStage, s: StageRow) =>
  question(app, f, d, { ...s, askId: null }, "owner", { ask: "", plan: true, before: true, after: true }, ["做完了", "这一段跳过"]);
/** The owner's turn, asked once its signal check found the stage not done yet; a pending “确认并推送” card is that question already. */
export async function askOwnerNow(app: App, itemId: string, stageId: string, startedAt: string, attempt: number) {
  const f = await itemFlow(app, itemId);
  if (!f || f.endedAt || f.startedAt !== startedAt) return;
  const s = await getStage(app, itemId, stageId);
  if (s.state !== "doing" || s.attempt !== attempt || s.askId || s.control.reported) return;
  const d = definition(f, stageId);
  if (await pendingPushConfirmation(app, await getItem(app, itemId), d)) return;
  await changeStage(app, itemId, stageId, "doing", { askId: await ownerTurn(app, f, d, s), control: { ...s.control, question: "owner" } }, host, s.note);
}

/** What the host writes when a stage merely joins, starts or waits. The page already shows that state, so a stage's latest line leaves these out. */
export const ROUTINE = new Set(["加入流程", "开始这一段", "本人确认，开始这一段", "等本人确认开始", "等本人判断这一段是否需要", "对象已完成，等本人确认", "复核对象仍已完成"]);
