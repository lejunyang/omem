import { seqMap } from "../../../core/seq.ts";
import YAML from "yaml";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { HttpError, sameJson } from "../../../core/util.ts";
import { onceToday } from "../../../context/items/tracking/effects/daily.ts";
import { effectId, ENOUGH, LOOK_BACK_MS, proposerOf } from "../../../context/items/tracking/effects/limits.ts";
import { namedItems } from "../../../context/items/tracking/effects/rows.ts";
import type { Decision } from "../../../kernel/identity/decisions.ts";
import { spaceHome } from "../../../kernel/identity/context-ownership.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { decideProposal, listVisibleProposals, readProposalDetail, submitHostProposal } from "../../../kernel/proposals/service.ts";
import type { Level, Proposal, ProposalKind } from "../../../kernel/proposals/types.ts";
import { describeStage, hasRunner, listFlows, parseFlow, saveFlow, type FlowDefinition, type FlowFile, type FlowStage } from "../definitions.ts";
import { personLabel } from "../people.ts";
import { requireFlowEdit } from "./access.ts";
import { alike, habits, same, went, type StepEdit, type Went } from "./habits.ts";
import { withoutStage, withStage } from "./stages.ts";
import { carriedBy } from "./steps.ts";

/**
 * 最近连着三件都在同一处做了同样的改动，就提议把模板也这样改（docs/v2/loops/team-tracking.md 6.3、第 14 节）。归空间的给空间管理者定，
 * 通用的和带插件执行动作的给实例主人定。一份流程一次只提一条：每条都是照当时的原文写的。
 */
const KIND = "flow-template", UNDO_MS = 7 * 86_400_000;
/** `before`、`after` 是整份原文；`items` 是凭哪几件看出来的；`notes` 是合在一起时要说明的。 */
type Change = { flow: string; name: string; space: string | null; edit: StepEdit; before: string; after: string; items: string[]; notes: string[] };

const RUN_ONLY = ["ai", "escalate", "tools", "budget", "together", "confirm"] as const;
/** 在原文上改这一处，注释和没动的地方都留着；前后的先后跟着接上，和在一件事上改时一样。 */
export function editTemplate(raw: string, e: StepEdit): string {
  const doc = YAML.parseDocument(raw), { stages } = parseFlow(raw, false), at = stages.findIndex((s) => s.id === e.stage);
  const nodes = (doc.get("stages") as YAML.YAMLSeq<YAML.YAMLMap>).items, node = nodes[at];
  let next: FlowStage[];
  if (e.op === "remove") {
    next = withoutStage(stages, e.stage);
    nodes.splice(at, 1);
  } else if (e.op === "add") {
    const { id, name, note, by, gate, done } = e.added!;
    next = withStage(stages, e.added!, e.stage, new Set());
    nodes.splice(at + 1, 0, doc.createNode({ id, name, ...(note ? { note } : {}), by, ...(gate === "auto" ? {} : { gate }), ...(done ? { done } : {}) }) as YAML.YAMLMap);
  } else {
    const to = e.op === "by" ? carriedBy(stages[at], e.to as FlowStage["by"]) : { ...stages[at], gate: e.to as FlowStage["gate"] };
    next = stages.with(at, to);
    if (e.op === "gate" && e.to === "auto") node.delete("gate");
    else node.set(e.op, doc.createNode(e.to));
    for (const k of RUN_ONLY) if (to[k] === undefined) node.delete(k);
  }
  // 没写 needs 的就是等上一段，算出来还是上一段的不用写。
  next.forEach((s, i) => {
    const written = nodes[i].has("needs") ? (nodes[i].toJSON() as { needs: string[] }).needs : i ? [next[i - 1].id] : [];
    if (!sameJson(written, s.needs)) nodes[i].set("needs", doc.createNode(s.needs));
  });
  return doc.toString({ lineWidth: 0 });
}

/** 模板现在还能不能这样改：那一段还在，也还没改成这样。 */
function fits(f: FlowDefinition, e: StepEdit) {
  const s = f.stages.find((x) => x.id === e.stage);
  if (!s) return false;
  if (e.op === "add") return !f.stages.some((x) => alike(x.name, e.name));
  return e.op === "remove" ? f.repeat?.from !== e.stage : !sameJson(s[e.op], e.to);
}
/** 几件加的那一段合成一段：都一样的照写，不一样的用最平常的写法，并说明。 */
function merged(edit: StepEdit, cases: Went[]): { edit: StepEdit; notes: string[] } {
  if (edit.op !== "add") return { edit, notes: [] };
  const added = cases.map((w) => w.edits.find((x) => same(x, edit))!.added!), [last] = added;
  const all = (k: "by" | "gate" | "done" | "note") => added.every((s) => sameJson(s[k], last[k]));
  const names = [...new Set(added.map((s) => s.name))];
  return {
    edit: { ...edit, added: { id: last.id, name: last.name, by: all("by") ? last.by : "owner", needs: [edit.stage], gate: all("gate") ? last.gate : "auto", fixed: false, ...(all("done") && last.done ? { done: last.done } : {}), ...(all("note") && last.note ? { note: last.note } : {}) } },
    notes: [...(names.length > 1 ? [`这一段每件写的名字：${names.join("、")}`] : []), ...(all("by") ? [] : ["每件交给的人不一样，模板里先写事项主人"])],
  };
}

const decisionFor = async (app: App, c: Pick<Change, "space" | "after">): Promise<Decision> => c.space && !hasRunner(parseFlow(c.after, false)) ? { action: "space.manage", spaceId: c.space } : { action: "resource.decide", ownerId: (await hostAccount(app)).userId };
type Tried = { id: string; state: string; version: string; origin: { userId: string }; decided: boolean; change: Change };
const tried = async (app: App, flow: string): Promise<Tried[]> => (await all<{ id: string; state: string; version: string; origin: string; decided_by: string | null; change: string }>(app.db, "select id,state,version,origin,decided_by,change from proposals where kind=? order by created_at desc", KIND))
  .map((p) => ({ id: p.id, state: p.state, version: p.version, origin: JSON.parse(p.origin), decided: !!p.decided_by, change: JSON.parse(p.change) as Change })).filter((p) => p.change.flow === flow);

async function review(app: App, file: FlowFile & { definition: FlowDefinition }, at: Date) {
  const before = await tried(app, file.id), waiting = before.find((p) => p.state === "pending");
  if (waiting?.change.before === file.raw) return;
  // 等着定的时候流程改过了，照旧原文写的那条收回来，按现在的重新看。
  if (waiting) await decideProposal(app, { userId: waiting.origin.userId, runId: null }, { kind: KIND, id: waiting.id }, { action: "withdraw", version: waiting.version });
  // 自己收回来的不算提过；别的不管最后怎么定，凭过的那几件不再拿来提同一处。
  const past = before.filter((p) => p !== waiting && (p.state !== "withdrawn" || p.decided));
  for (const { edit, inARow } of habits(await went(app, file.id, new Date(at.getTime() - LOOK_BACK_MS).toISOString()))) {
    const used = new Set(past.filter((p) => same(p.change.edit, edit)).flatMap((p) => p.change.items)), cases = inARow.filter((w) => !used.has(w.itemId));
    if (cases.length < ENOUGH || !fits(file.definition, edit)) continue;
    const { edit: as, notes } = merged(edit, cases);
    let after: string;
    try { after = editTemplate(file.raw, as); parseFlow(after, false); } catch { continue; } // 改出来的不合写法，例如去掉以后没有一段是每一级都有的。
    const space = file.definition.space ?? null, change: Change = { flow: file.id, name: file.definition.name, space, edit: as, before: file.raw, after, items: cases.map((w) => w.itemId), notes };
    const to: Level = space ? { level: "space", spaceId: space } : { level: "library" }, { spaceId } = cases[0], home = await spaceHome(app, spaceId);
    await submitHostProposal(app, await proposerOf(app, await decisionFor(app, change)), { ref: { kind: KIND, id: effectId(at, file.id, file.raw, change.items) }, from: home?.level === "personal" ? { level: "personal", userId: home.userId, spaceId } : { level: "space", spaceId: space ?? spaceId }, to, title: `流程「${change.name}」：${as.text}`, change, evidence: { refs: [] } });
    return;
  }
}
/** 每个工作日看一遍各份流程；跟着读外部对象的那个定时（../module.ts）。 */
export async function reviewTemplates(app: App, at = new Date()) {
  if (!await onceToday(app, "flows", at)) return;
  for (const f of listFlows(app)) if (f.definition) await review(app, { ...f, definition: f.definition }, at).catch((e) => console.warn(`[omem] 流程 ${f.id} 没有复盘完：${(e as Error).message}`));
}

const changeOf = (p: Proposal) => p.change as Change;
/** 一份原文说成话，一段一行，前后对着看得出差在哪。 */
async function inWords(app: App, raw: string) {
  const f = parseFlow(raw, false), label = personLabel(app, false, f.space);
  return (await seqMap(f.stages, async (s) => { const w = await describeStage(s, label, "事项主人"); return `**${s.name}**：${w.carrier}；${w.gate}，${w.done}${s.note ? `。要做的：${s.note}` : ""}`; })).join("\n\n");
}
/** 流程现在的原文要和写提议时的一样，才照着写。 */
function requireAsWas(app: App, id: string, raw: string) {
  if (listFlows(app).find((f) => f.id === id)?.raw !== raw) throw new HttpError(409, "这份流程后来又改过，请到流程页直接改");
}
async function write(app: App, p: Proposal, userId: string, from: string, to: string) {
  requireAsWas(app, changeOf(p).flow, from);
  await requireFlowEdit(app, userId, changeOf(p).flow, parseFlow(to, false));
  await saveFlow(app, to, userId, true);
}
export const flowTemplateProposalKind: ProposalKind = {
  id: KIND, label: "流程模板", store: "proposals",
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: KIND }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: KIND, id }),
  // 里面写着是哪几件，只给决定的人；改好的模板在流程页看。
  visibleTo: (_app, _userId, entries) => entries.map(() => false),
  decision: (app, p) => decisionFor(app, changeOf(p)),
  async validate(app, p, caller) {
    const c = changeOf(p);
    requireAsWas(app, c.flow, c.before);
    // 能管空间、不一定能改流程：宿主提的时候不看，定的时候才看。
    if (p.state !== "draft") await requireFlowEdit(app, caller.userId, c.flow, parseFlow(c.after, false));
  },
  async preview(app, p) {
    const { before, after, items, notes, space } = changeOf(p);
    return [
      { label: "每段怎么走", before: await inWords(app, before), after: await inWords(app, after) },
      { label: "哪几件这样改过", before: null, after: [`最近连着的 ${items.length} 件：${await namedItems(app, items, space ? null : (await hostAccount(app)).userId)}`, ...notes].join("\n") },
    ];
  },
  async adopt(app, p, caller) {
    await write(app, p, caller.userId, changeOf(p).before, changeOf(p).after);
    return { ...p, resultRefs: [`flow:${changeOf(p).flow}`], undoUntil: new Date(Date.now() + UNDO_MS).toISOString() };
  },
  async undo(app, p, caller) {
    await write(app, p, caller.userId, changeOf(p).after, changeOf(p).before);
    return { ...p, state: "withdrawn", undoUntil: null };
  },
  summary(p) {
    const { name, edit, items, flow } = changeOf(p);
    return { text: `最近连着 ${items.length} 件需求都在自己的步骤里${edit.text}。采纳后流程「${name}」也这样改，正在走的事项不变。`, link: `#/flows?flow=${encodeURIComponent(flow)}` };
  },
};

/**
 * 流程复盘（../review.ts）自己看出来该改的定义：放在提议页等决定的人，不发“启用吗”的卡。对话里起草的流程照旧在卡上点启用。
 */
const REVIEW = "flow-review";
type ReviewChange = Omit<Change, "edit"> & { why: string };
export async function proposeReviewed(app: App, run: { id: string; userId: string; flowId: string; items: string[] }, after: string, why: string) {
  const f = parseFlow(after, false), file = listFlows(app).find((x) => x.id === run.flowId);
  if (f.id !== run.flowId || !file) throw new HttpError(400, `这次复盘的是流程 ${run.flowId}：id 保持不变，交完整的 YAML`);
  if (after.trim() === file.raw.trim()) throw new HttpError(400, "和现在的定义一样，没有要改的：没有站得住的修改就用 stay_quiet");
  const past = (await all<{ id: string; state: string; version: string; origin: string; change: string }>(app.db, "select id,state,version,origin,change from proposals where kind=? order by created_at desc", REVIEW))
    .map((p) => ({ ...p, change: JSON.parse(p.change) as ReviewChange })).filter((p) => p.change.flow === f.id);
  if (past.some((p) => p.state === "rejected" && p.change.after.trim() === after.trim())) return "同样的改法本人没有采纳过，没有再提。";
  const waiting = past.find((p) => p.state === "pending");
  if (waiting) await decideProposal(app, { userId: JSON.parse(waiting.origin).userId, runId: null }, { kind: REVIEW, id: waiting.id }, { action: "withdraw", version: waiting.version });
  const space = f.space ?? null, change: ReviewChange = { flow: f.id, name: f.name, space, before: file.raw, after, items: run.items, notes: [], why };
  const level: Level = space ? { level: "space", spaceId: space } : { level: "library" };
  await submitHostProposal(app, run.userId, { ref: { kind: REVIEW, id: "" }, from: level, to: level, title: `流程「${f.name}」：复盘后建议的改法`, change, evidence: { refs: [`run:${run.id}`] } });
  return "改法放在提议页等本人决定，采纳前流程不变。";
}
export const flowReviewProposalKind: ProposalKind = {
  ...flowTemplateProposalKind,
  id: REVIEW, label: "流程复盘", quiet: true,
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: REVIEW }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: REVIEW, id }),
  async preview(app, p) {
    const { before, after, items, space, why } = p.change as ReviewChange;
    return [
      { label: "每段怎么走", before: await inWords(app, before), after: await inWords(app, after) },
      { label: "为什么", before: null, after: why },
      { label: "依据哪几件", before: null, after: await namedItems(app, items, space ? null : (await hostAccount(app)).userId) },
      { label: "定义原文", before, after },
    ];
  },
  summary(p) {
    const { name, flow, items } = p.change as ReviewChange;
    return { text: `复盘了最近结束的 ${items.length} 件事，建议改流程「${name}」。采纳后新开始的事项按新的走，正在走的不变。`, link: `#/flows?flow=${encodeURIComponent(flow)}` };
  },
};
