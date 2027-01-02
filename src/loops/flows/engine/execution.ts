import { seqFlatMap } from "../../../core/seq.ts";
import { groupItems, groupPick, policyScope } from "../../../kernel/agent/prompt/ai-policy.ts";
import { hasHostTools } from "../../../kernel/agent/backends/capabilities.ts";
import { finishStage } from "../plugins/gates.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, dbAfter } from "../../../core/db.ts";
import { HttpError, now } from "../../../core/util.ts";
import { cancelAsk } from "../../../kernel/asks/asks.ts";
import { stopRun, createRun, getRun, registerHandler } from "../../../kernel/agent/run/runs.ts";
import { validateExecution, executionArgs } from "../../../kernel/agent/execution.ts";
import { dailyCapReached, outOfQuotaUntil } from "../../../kernel/agent/backends/capacity.ts";
import { roleNames, type RoleName } from "../../../core/config.ts";
import { userBy } from "../../../kernel/runs/run-trigger.ts";
import { findAgentSpec } from "../../../kernel/agent/prompt/specs.ts";
import { getItem, type Item } from "../../../context/items/store.ts";
import { addLocalMaterials, materialsBrief } from "../../../context/items/work/materials.ts";
import { itemPlaces } from "../../../context/items/members/places.ts";
import { creates, runnerApproved, type FlowStage, describeStage, ordinaryOwnerTurn } from "../definitions.ts";
import { stageTiming, nextRoundAt, timeLabel } from "../timing.ts";
import { findObject, latestCodeWork, objectKind, objectStage } from "../objects.ts";
import { checkStageGitSignals, inspectGitSignal, recordGitSignal } from "../signals.ts";
import { gateGranted } from "../gates.ts";
import { drivenStage, ledger, requireDriver, requireLedger } from "../ports/ledger-ports.ts";
import { changesBrief } from "../follow/index.ts";
import { assigneeFor, byPerson, displayName } from "../people.ts";
import { ticketTurn } from "../requests/tickets.ts";
import { atomic, changeStage, markProgress, getStage, itemFlow, itemStages, type ItemFlow, type StageRow, type StageControl } from "../store.ts";
import { itemFlowSpaces } from "../spaces.ts";
import { wholeFlow } from "../team/stages.ts";
import { ownerTaskLine, ownerTimingAt, ownerTurnNote, pendingPushConfirmation } from "../owner-turn.ts";
import { host, serial, definition, withdraw, codeHandoffNote, goalOf, stageObject } from "./state.ts";
import { askNote, question, ownerSaidBrief, ownerAlreadySaid, ownerTurn, askOwnerNow } from "./questions.ts";

// The few most recent places; read_item lists them all with their latest lines.
async function placesBrief(app: App, item: Item) {
  const all_ = await itemPlaces(app, item.id, item.userId), shown = all_.slice(-5);
  if (!all_.length) return "进行的地方：尚未关联会话";
  return `进行的地方（最近 ${shown.length} 处${all_.length > shown.length ? `，共 ${all_.length} 处，用 read_item 看全部` : ""}）：\n${shown.map((p) => `- ${p.title.slice(0, 80)}（${p.ref}）：${p.summary.slice(0, 200)}`).join("\n")}`;
}

async function stageTask(app: App, item: Item, f: ItemFlow, d: FlowStage, feedback?: string) {
  const rows = await itemStages(app, item.id);
  const planner = d.tools?.includes("propose_directions");
  const study = planner ? requireLedger() : null;
  // A stage following a review of someone's branch: redoing it means reviewing again, never coding.
  const latest = typeof d.by === "object" && "object" in d.by && d.by.object === "code-work" ? await latestCodeWork(app, item) : null;
  const review = latest?.branchReview ? latest : null;
  const redoWork = typeof d.by === "object" && "object" in d.by && d.by.object === "code-work" && rows.find(s => s.id === d.id)?.control.objectAfter;
  const codeWork = typeof d.by === "object" && "object" in d.by && d.by.object === "code-work";
  // A stage that hands in its own result (not a planner's proposal, not one that follows a delegation or a review).
  const reports = !planner && !codeWork;
  const redoInstructions = redoWork ? "返工不能拿重开前已结束的交办交差。已有编码轮次在做时，用 continue_code_run 带 when: now、new_item: true 把这次修改交给它；沿用另一事项的交办时也带本事项的 item_id。工具说已交给第 N 轮，就说一句‘已交给第 N 轮，跟着它’，不报 blocked，也不要再起一轮。" : "事项上已有一个在做的交办、要改的已经在里面：不用再发，交代一句是哪个交办就结束。";
  return [planner ? `## 所属事项：${item.title}（${item.id}）\n${item.detail}\n\n${await study!.planning(app, item)}` : await materialsBrief(app, item.id, item.userId, { compact: true }), `截止时间：${item.dueAt ?? "未定"}`,
    await changesBrief(app, item.id),
    await ownerSaidBrief(app, f),
    await placesBrief(app, item),
    `## 流程：${f.definition.name}\n${f.definition.stages.map((s) => `- ${s.id} ${s.name}：${rows.find((r) => r.id === s.id)?.state ?? "pending"}`).join("\n")}`,
    `## 这一段：${d.name}（${d.id}）\n${d.note ?? ""}`,
    `完成要求：${typeof d.done === "string" ? d.done : d.done ? JSON.stringify(d.done) : "做完这一段并附上依据"}`,
    typeof d.by === "object" && "object" in d.by ? d.by.object === "code-work" && review ? `这一段跟着分支评审「${review.title}」（${review.rootId}）：它只出评审意见，不是编码。要按本人的意见补查，用 review_branch 带 rereview_of=${review.latestId}，把意见写进 note（群聊、作者回复这类外面来的写进 inputs）；不要发起 delegate_code、不要改作者的代码。复审开始以后就结束，不用 stage_report，流程跟着复审出结论；本人的意见不需要复审（只是告知、或该作者自己改）时，用 stage_report 报 blocked 写清楚，交给本人定。` : d.by.object === "code-work" ? `按这件事的需求点发起交办，delegate_code 带上 item_id=${item.id}；同一分支上已有交办时，用 continue_code_run 补充或续一轮（并入别的事项的交办时传 when: now、new_item: true、item_id=${item.id}）。${redoInstructions}交办开始或并进去以后，流程跟着交办走；不要报 blocked 去等交办。只有发不出交办、要本人拍板时才报 blocked。` : `为这件事写方案，交给本人确认。` : "",
    feedback ? rows.find((s) => s.id === d.id)?.control.escalated ? `上一次的结论或错误：${feedback}。这一轮重新核对并交结果。` : `${rows.find(s => s.id === d.id)?.control.rework ? "返工原因" : "本人说还不行，原因"}：${feedback}。这一轮按这个意见重做。` : "",
    typeof d.by === "object" && "run" in d.by && d.by.run.skill === "study-map" && ledger() ? `功能清单用 write_file(path="${ledger()!.featureList(item.id)}", space="${item.spaceId}", item="${item.id}", content=...) 写成工作文件；stage_report 的 evidence 填返回的 src: 引用。不要写 Wiki 页。` : "",
    planner ? `结束前用 propose_directions(item="${item.id}", directions=[...], note?) 交提案，允许空数组。这一段不能读取研究记录，不用 stage_report 完成，等本人选定以后宿主会推进。` : typeof d.by === "object" && "object" in d.by && d.by.object === "code-work" && review ? "" : typeof d.by === "object" && "object" in d.by && d.by.object === "code-work" ? `发起或并进交办后就结束，不用 stage_report；发不出交办时用 stage_report(item="${item.id}", stage="${d.id}") 报 blocked 写清等谁或等什么，不要替本人确认。` : `结束前必须用 stage_report(item="${item.id}", stage="${d.id}") 交代：done 附依据；blocked 写等谁或等什么；skip 写原因。不要以运行结束代替交结果；不要替本人确认。`,
    reports ? ownerResultNote(!!feedback && !rows.find((s) => s.id === d.id)?.control.escalated) : "",
    planner ? await study!.environments(app, item.id) : "",
  ].filter(Boolean).join("\n\n");
}

/**
 * How a stage's result reads to the owner: the note of stage_report goes onto the flow card and the
 * item's timeline as it is. A stage that is done and asks nothing of the owner does not ping them.
 */
function ownerResultNote(redo: boolean) {
  return [
    "给本人的结果怎么写（stage_report 的 note 会原样出现在这件事的流程卡片和时间线上）：开头一两句说结论——结果对本人意味着什么、要不要他做什么（如“评审意见已发到合并请求，其中 4 条挡上线，等对方改”）。细节、清单、过程放在后面，或者留在运行记录里。不写运行、事项、提问的内部 id 和工具名，不罗列一串编号；要指向一次运行、一个合并请求或一篇文档，用带文字的 Markdown 链接。",
    redo ? "这一段是因为上面的新情况重做的：给本人的结果先说因为什么新情况、原来的结论哪里变了，或者要他定什么；结论没变就说一句“结论不变”。" : "",
    "这一段做完、不需要本人做什么时，不用另外调 notify：结果已经记在事项上，这件事的流程卡片会更新。这一段的说明里要求告诉本人一声的，用 notify 带 urgency=\"later\"，同样只写一两句结论。卡住时用 stage_report 报 blocked。已有运行或申请就用 wait_for 关联原编号，evidence 附运行，不重复发起、不把授权写成文字选项。这一段只负责发起、下一段会跟进结果时，发起成功就用 done 附运行。要人打开产物用 links，要交回助手补做用 choices 写一到四个具体动作（如“补查缺失记录”），不写笼统的“继续”。",
  ].filter(Boolean).join("\n");
}

export const localStage = (d: FlowStage) => typeof d.by === "object" &&
  ("run" in d.by ? d.by.run.local === true : "object" in d.by && ["trials", "fixes", "code-work"].includes(d.by.object));

export async function stageAI(app: App, f: ItemFlow, d: FlowStage, s: StageRow, at: Date) {
  const choice = s.control.escalated && d.escalate ? d.escalate.to : d.ai;
  if (!choice) return { s, execution: undefined, waitUntil: null };
  const name = typeof d.by === "object" ? "run" in d.by ? d.by.run.agent ?? "assistant" : "agent" in d.by ? d.by.agent ?? "assistant" : "assistant" : "assistant";
  const role = (roleNames as readonly string[]).includes(name) ? name as RoleName : null;
  const spec = role ? null : findAgentSpec(app, name);
  if (!role && !spec) throw new HttpError(400, `没有 Agent 档案 ${name}`);
  const scope = policyScope(app, "flow-stage", name, spec ?? undefined);
  const needsHost = localStage(d) || !!(spec?.cwd || spec?.writes);
  const userId = (await getItem(app, f.itemId)).userId;
  const pick = typeof choice === "string" ? await groupPick(app, choice, userId, scope, true, needsHost ? hasHostTools : undefined) : choice;
  if (!pick && typeof choice === "string" && groupItems(app, choice).length)
    throw new HttpError(400, "流程指定的组 " + choice + (needsHost ? " 没有符合规则的本机后端" : " 没有符合规则的后端"));
  if (choice && !pick && !s.control.tierFallback?.includes(String(choice))) {
    s = await changeStage(app, f.itemId, d.id, s.state, { control: { ...s.control, tierFallback: [...s.control.tierFallback ?? [], String(choice)] } }, host, `档位 ${choice} 没有配置，用了默认的 AI`);
  }
  if (!pick) return { s, execution: undefined, waitUntil: null };
  const execution = (await validateExecution(app, { ...pick, source: "flow", reason: `流程「${f.definition.name}」的「${d.name}」阶段指定` }, userId, false, scope))!;
  const { resolveRunProfile } = await import("../../../kernel/agent/run/runner.ts");
  const profile = await resolveRunProfile(app, { userId, actor: spec ? { spec } : { role: role! }, ...executionArgs(execution) });
  if (needsHost && !await hasHostTools(profile)) throw new HttpError(400, `这一段需要本机工作区或本机命令，请把指定的后端 ${profile.id} 换成本机后端`);
  const actual = (await validateExecution(app, { ...execution, model: profile.model, effort: profile.effort }, userId, false, scope))!;
  const until = await outOfQuotaUntil(app, profile, at);
  const daily = await dailyCapReached(app, profile, at.getTime());
  return { s, execution: actual, waitUntil: until ?? (daily ? nextRoundAt(at, app.config.timezone, "day") : null) };
}

/** One item in a stage run (several when the stage is `together: push`). */
export type StageItem = { itemId: string; title: string; spaceId: string; flowStartedAt: string; round: number; task: string };
const BATCH_WAIT_MS = 60_000;

/** The items a flow stage run is for: the batch's, or the one it was started for. */
export function stageItemsOf(input: Record<string, unknown>): string[] {
  if (Array.isArray(input.items) && input.items.length) return (input.items as StageItem[]).map((x) => x.itemId);
  return typeof input.itemId === "string" ? [input.itemId] : [];
}
export function stageItemStart(input: Record<string, unknown>, itemId: string) {
  return (Array.isArray(input.items) ? (input.items as StageItem[]).find((x) => x.itemId === itemId)?.flowStartedAt : undefined) ?? input.flowStartedAt;
}

/** What this item's change went out in: each repository's pushed head of the delegation it follows. */
async function pushKey(app: App, item: Item): Promise<string | null> {
  const w = await latestCodeWork(app, item);
  if (!w) return null;
  const pushed = ((await getRun(app, w.rootId)).output.pushed as { space: string; branch?: string; head?: string }[] | undefined)?.filter((p) => p.head) ?? [];
  return pushed.length ? pushed.map((p) => `${p.space}@${p.branch ?? ""}@${p.head}`).sort().join(",") : null;
}

/** A run for the same stage and push that has not started yet takes this item too. */
async function joinBatch(app: App, f: ItemFlow, d: FlowStage, userId: string, key: string, entry: StageItem) {
  const r = await one<{ id: string }>(app.db, `select id from runs where kind='flow-stage' and status='queued' and coalesce(user_id,'owner')=?
    and json_extract(input,'$.batchKey')=? and json_extract(input,'$.flowId')=? and json_extract(input,'$.stageId')=? order by created_at limit 1`, userId, key, f.id, d.id);
  if (!r) return null;
  const input = (await getRun(app, r.id)).input;
  const items = [...((input.items as StageItem[] | undefined) ?? []).filter((x) => x.itemId !== entry.itemId), entry];
  const spaces = [...new Set(await seqFlatMap(items, async ({ itemId }) => itemFlowSpaces(app, await getItem(app, itemId))))];
  await run(app.db, "update runs set input=json_set(input,'$.items',json(?),'$.spaces',json(?)),title=? where id=?", JSON.stringify(items), JSON.stringify(spaces), `${items.length} 件事项 · ${d.name}`, r.id);
  return getRun(app, r.id);
}

/** Stops this item's stage run; a run shared with other items only lets this one go. */
export async function stopStageRun(app: App, itemId: string, runId: string, failure?: string) {
  const r = await getRun(app, runId);
  const items = Array.isArray(r.input.items) ? r.input.items as StageItem[] : [];
  const rest = items.filter((x) => x.itemId !== itemId);
  if (rest.length) {
    if (rest.length === items.length) return; // This item already left the shared run.
    if (["queued", "running"].includes(r.status)) await run(app.db, "update runs set input=json_set(input,'$.items',json(?)) where id=?", JSON.stringify(rest), runId);
    return;
  }
  for (const ask of await all<{ id: string }>(app.db, "select id from asks where run_id=? and status='pending'", runId)) await cancelAsk(app, ask.id, "阶段运行已停止");
  return stopRun(app, runId, failure);
}

/** The task of a run for several items: what they share, then each item's own task. */
export function batchTask(d: FlowStage, key: string, items: StageItem[]) {
  const heads = key.split(",").map((k) => { const [space, branch, head] = k.split("@"); return `${space}@${branch}（${head.slice(0, 8)}）`; }).join("、");
  return [
    `# 这一次一起做 ${items.length} 件事项的「${d.name}」`,
    `它们的改动在同一次推送里：${heads}。环境、账号、登录这类能共用的只准备一次，然后按事项逐件做。结果按事项分开交：report_tests 带 item=<事项 id>，截图放进那件事项的用例里；每件事项各用一次 stage_report(item=<事项 id>, stage="${d.id}")。一件做不下去不影响别的件，照实报那一件。`,
    `事项：${items.map((x) => `${x.itemId}「${x.title}」`).join("、")}`,
    ...items.map((x) => `---\n\n# 事项 ${x.itemId}：${x.title}\n\n${x.task}`),
  ].join("\n\n");
}

export function deadlineAt(entered: string, stage: FlowStage) {
  // AbortSignal.timeout requires an integer delay. Round up so a fractional budget never expires early.
  return stage.budget?.minutes === undefined ? undefined : Math.ceil(Date.parse(entered) + stage.budget.minutes * 60_000);
}
export async function start(app: App, item: Item, f: ItemFlow, d: FlowStage, s: StageRow, confirmed = false, current = new Date()) {
  const at = current.toISOString();
  s = { ...s, control: { ...s.control, grantedGate: !confirmed && !s.control.rework && await gateGranted(app, f.id, d, item.userId) } };
  if (d.tools?.includes("propose_directions")) {
    const previous = await requireLedger().continuing(app, item.id);
    if (previous) {
      await changeStage(app, item.id, d.id, "skipped", {}, host, `继续「${previous.goal}」：还剩 ${previous.remaining} 个试验`);
      return true;
    }
  }
  // A stage its module drives (trials, fixes) starts and goes on there; it cannot start while that module is off.
  if (drivenStage(d)) {
    const driver = requireDriver(d), round = driver.start.round;
    if (round) await run(app.db, "update item_flows set auto_streak=?,updated_at=? where item_id=?", confirmed ? 0 : f.autoStreak + (s.control.rework ? 0 : 1), at, item.id);
    const next = await changeStage(app, item.id, d.id, "doing", { attempt: s.attempt + 1, enteredAt: at, ...(round ? { control: { ...s.control, confirmed: undefined } } : {}) }, host, driver.start.note);
    await driver.tick(app, item, f, d, next, current, stageAI);
    return true;
  }
  if (ordinaryOwnerTurn(d) || d.by === "owner" && d.done === "confirm") {
    const said = await ownerAlreadySaid(app, item, f, d);
    if (said) {
      await withdraw(app, s);
      await finishStage(app, item.id, d.id, "done", { by: "owner", waitingOn: null, askId: null, attempt: s.attempt + 1, enteredAt: at, evidence: [], control: { ...s.control, question: undefined, reported: true } }, host, `你在「${said.from}」时已经说了：${said.note}`);
      return true;
    }
  }
  async function started(carrier: string | null, waitingOn: string | null, askId: string | null, control: StageControl, note: string, assignee: string | null = null) {
    await run(app.db, "update item_flows set auto_streak=?,updated_at=? where item_id=?", confirmed ? 0 : f.autoStreak + (s.control.admitted || s.control.rework ? 0 : 1), at, item.id);
    await changeStage(app, item.id, d.id, "doing", { by: carrier, waitingOn, askId, attempt: s.attempt + 1, enteredAt: at, evidence: [], control, assignee },
      { ...host, runId: control.runId }, note, [], control.grantedGate ? "granted-start" : undefined);
  }
  const personRef = byPerson(d);
  if (personRef) {
    // Handed to a named person: it waits on them (their name, or `owner` when that is the item's own owner)
    // and the card goes to them. One who cannot take it now fails the start, which leaves it with the owner.
    const who = await assigneeFor(app, personRef, item);
    const control: StageControl = { ...s.control, question: undefined, confirmed: undefined, reported: false, waitUntil: undefined, admitted: undefined, runId: undefined };
    await withdraw(app, s);
    const gitType = typeof d.done === "object" && "signal" in d.done && (d.done.signal === "git.pushed" || d.done.signal === "git.merged") ? d.done.signal : null;
    const checked = gitType ? await inspectGitSignal(app, item.id, gitType, false) : null;
    if (gitType && checked?.ready && (await findObject(app, item, "code-work"))?.link === checked.object?.link) {
      await started(`person:${who.id}`, null, null, control, "检查远端已有的交付");
      const current = await getStage(app, item.id, d.id);
      await recordGitSignal(app, item.id, d.id, gitType, current.enteredAt ?? current.since, checked);
      await finishStage(app, item.id, d.id, "done", { waitingOn: null, evidence: checked.evidence, control: { ...control, reported: true } }, host, checked.note, checked.evidence);
      return true;
    }
    const other = who.waitingOn !== "owner";
    const ask = other ? `这件事是${await displayName(app, item.userId)}的，这一段交给你来做。做完了点“做完了”；做不了点“做不了”并写一句原因，会交回给${await displayName(app, item.userId)}。`
      : "这一段由你来做。做完了点“做完了”。";
    const askId = await question(app, f, d, { ...s, askId: null }, "person", { ask, plan: true, before: true, after: true }, ["做完了", "做不了"], null, who.id);
    await started(`person:${who.id}`, who.waitingOn, askId, { ...control, question: "person" }, other ? `交给${who.name}来做` : "等你来做", who.id);
    if (other) markProgress(app, item.id, { head: `「${d.name}」交给${who.name}`, note: d.note ? askNote(d.note, 300) : undefined, announce: true });
    return true;
  }
  if (typeof d.by === "object" && "runner" in d.by) {
    const runner = d.by.runner;
    if (!await runnerApproved(app, wholeFlow(f), item.id)) throw new HttpError(403, "这个流程的插件运行器需本人确认");
    await withdraw(app, s);
    await atomic(app, async () => {
      const r = await createRun(app, { kind: "flow-runner", title: `${item.title} · ${d.name}`, spaceId: item.spaceId, userId: item.userId,
        input: { runner, itemId: item.id, stageId: d.id, flowId: f.id, flowStartedAt: f.startedAt, round: f.round, spaces: [item.spaceId] },
        trigger: { via: "flow", source: { kind: "flow", id: f.id, name: f.definition.name }, by: await userBy(app, item.userId), where: d.name } });
      await started(r.id, null, null, { runId: r.id, grantedGate: s.control.grantedGate, budgetStartedAt: at, runnerDeadline: deadlineAt(at, d) }, (await describeStage(d)).carrier);
    });
    return true;
  }
  const ai = await stageAI(app, f, d, s, current);
  s = ai.s;
  if (ai.waitUntil) {
    const until = stageTiming(new Date(ai.waitUntil), app.config.timezone, d, new Date(f.roundStartedAt)).nextAt ?? ai.waitUntil;
    await waitStage(app, f, d, s, until, "模型额度用完");
    return false;
  }
  let carrier: string | null = null;
  const control: StageControl = { ...s.control, question: undefined, confirmed: undefined, reported: false, waitUntil: undefined, ownerPlanAt: undefined, ownerCheckAt: undefined, admitted: undefined, execution: ai.execution, budgetStartedAt: typeof d.by === "object" && "run" in d.by ? at : undefined };
  const produce = typeof d.by === "object" && "object" in d.by && !d.by.object.includes(":") ? objectStage(d.by.object) : null;
  await withdraw(app, s);
  if (typeof d.by === "object") {
    const obj = "object" in d.by ? await stageObject(app, item, s, d.by.object, goalOf(d, d.by.object)) : null;
    if ("object" in d.by && d.by.object.includes(":")) { carrier = obj?.ref ?? null; }
    else if (obj && (!s.control.feedback || "object" in d.by && d.by.object === "code-work" && s.control.objectAfter)) { carrier = obj.ref; control.runId = undefined; }
    else {
      // A stage that produces its object (a design) makes it unless there is one, and its run writes it.
      const made = produce ? { [produce.inputKey]: obj?.ref.slice(`${produce.kind}:`.length) ?? await produce.create(app, item) } : {};
      const name = "run" in d.by ? d.by.run.agent ?? "assistant" : "assistant";
      const task = await stageTask(app, item, f, d, s.control.feedback);
      const batch = "run" in d.by && d.together === "push" ? await pushKey(app, item) : null;
      const entry: StageItem = { itemId: item.id, title: item.title, spaceId: item.spaceId, flowStartedAt: f.startedAt, round: f.round, task };
      const r = (batch ? await joinBatch(app, f, d, item.userId, batch, entry) : null) ?? await createRun(app, { kind: "flow-stage", spaceId: item.spaceId, title: `${item.title} · ${d.name}`, userId: item.userId,
        input: { itemId: item.id, flowId: f.id, flowStartedAt: f.startedAt, round: f.round, stageId: d.id, stageTools: d.tools ?? [], execution: ai.execution, ownAI: !!d.ai && !ai.execution, agent: name, skill: "run" in d.by ? d.by.run.skill : undefined, section: f.definition.section, ...made, task, spaces: await itemFlowSpaces(app, item), ...(batch ? { batchKey: batch, items: [entry] } : {}) },
        // Items pushed together reach this stage within moments of each other: wait a little for the rest.
        ...(batch ? { notBefore: new Date(current.getTime() + BATCH_WAIT_MS).toISOString() } : {}),
        trigger: { via: "flow", source: { kind: "flow", id: f.id, name: f.definition.name }, by: await userBy(app, item.userId), where: d.name } });
      carrier = r.id;
      control.runId = r.id;
      await addLocalMaterials(app, item.id, [{ kind: "run", ref: r.id, label: r.title }], item.userId);
    }
  } else if (d.by === "owner") {
    // The delegation's “确认并推送” card is this stage's question already: nothing more is asked.
    const onCard = await pendingPushConfirmation(app, item, d);
    const signal = typeof d.done === "object" && "signal" in d.done;
    const gitType = signal && typeof d.done === "object" && "signal" in d.done && (d.done.signal === "git.pushed" || d.done.signal === "git.merged") ? d.done.signal : null;
    const checked = gitType ? await inspectGitSignal(app, item.id, gitType, false) : null;
    if (gitType && checked?.ready && (await findObject(app, item, "code-work"))?.link === checked.object?.link) {
      await started("owner", null, null, control, "检查远端已有的交付");
      const current = await getStage(app, item.id, d.id);
      await recordGitSignal(app, item.id, d.id, gitType, current.enteredAt ?? current.since, checked);
      await finishStage(app, item.id, d.id, "done", { waitingOn: null, evidence: checked.evidence, control: { ...control, reported: true } }, host, checked.note, checked.evidence);
      return true;
    }
    if (!onCard) control.question = "owner";
    if (ordinaryOwnerTurn(d)) control.ownerPlanAt = ownerTimingAt(app, d, at);
    await started("owner", "owner", d.done === "confirm" ? await ownerTurn(app, f, d, s) : null, control, ownerTurnNote(d, onCard));
    if (ordinaryOwnerTurn(d)) markProgress(app, item.id, { head: `「${d.name}」到你了`, note: ownerTaskLine(d), announce: true });
    if (onCard) markProgress(app, item.id, { head: `「${d.name}」等你` });
    if (signal && (!onCard || gitType)) {
      // A stage a push or merge completes may already be done (the owner pushed before the flow got
      // here): look first, and only ask when the signal is not there yet.
      const attempt = s.attempt + 1, startedAt = f.startedAt;
      setImmediate(() => void dbAfter(() => checkStageGitSignals(app)).catch(() => undefined).then(() => dbAfter(() => serial(app, item.id, async () => askOwnerNow(app, item.id, d.id, startedAt, attempt)))));
    }
    return true;
  }
  const missing = typeof d.by === "object" && "object" in d.by && d.by.object.includes(":") && !carrier;
  if (missing && creates(d)) {
    const t = await ticketTurn(app, item, (d.by as { object: string }).object);
    await started(null, t.waitingOn, t.askId, control, t.note);
    return true;
  }
  const label = typeof d.by === "object" && "object" in d.by ? objectKind(d.by.object)?.label ?? d.by.object : "";
  const handoff = typeof d.by === "object" && "object" in d.by && d.by.object === "code-work" && s.control.objectAfter && carrier?.startsWith("code-work:") ? (await stageObject(app, item, s, "code-work"))?.reworkRound : undefined;
  await started(carrier, null, null, control, handoff ? codeHandoffNote(handoff) : missing ? `还没有关联${label}：把链接发给助手，或在事项页挂上` : confirmed ? "本人确认，开始这一段" : "开始这一段");
  return true;
}

export async function waitStage(app: App, f: ItemFlow, d: FlowStage, s: StageRow, until: string, why = "") {
  if (s.control.waitUntil === until) return;
  await changeStage(app, f.itemId, d.id, s.state, { waitingOn: "time", control: { ...s.control, waitUntil: until } }, host, `${why ? `${why}，` : ""}等到 ${timeLabel(until, app.config.timezone)} 再开始`);
}

/** Whether this item's stage still waits for this run: a queued run may reach the worker after its window or daily allowance changed. */
export async function prepareStage(ctx: Parameters<Parameters<typeof registerHandler>[1]>[0], itemId: string, stageId: string, flowStartedAt: unknown) {
  const input = ctx.run.input;
  const f = await itemFlow(ctx.app, itemId);
  if (!f || f.endedAt || f.startedAt !== flowStartedAt) return false;
  return serial(ctx.app, itemId, async () => {
    const current = await getStage(ctx.app, itemId, stageId), flow = (await itemFlow(ctx.app, itemId))!;
    if (flow.endedAt || current.control.runId !== ctx.run.id || current.state !== "doing") return false;
    // Enqueue may wake a worker while the item queue is still preparing its workspace.
    Object.assign(input, (await getRun(ctx.app, ctx.run.id)).input);
    const held = await (await import("../../../kernel/agent/host/hosted.ts")).heldHost(ctx.app, { runId: ctx.run.id, slot: "flow/agent" });
    const cloud = await (await import("../../../kernel/agent/run/dispatch.ts")).pendingCloudTurn(ctx.app, ctx.run.id, "flow/agent");
    if (held || cloud || ((await getRun(ctx.app, ctx.run.id)).output.stageResults as Record<string, unknown> | undefined)?.["flow/agent"]) return true;
    const d = definition(flow, stageId), at = new Date();
    try {
      const timing = stageTiming(at, ctx.app.config.timezone, d, new Date(flow.roundStartedAt));
      // A run a driven stage made (a trial) goes by the model its driver gives it.
      const driver = ctx.run.kind === "study-trial" ? requireDriver(d) : null;
      const effective = driver ? await driver.runStage(ctx.app, flow, d, input) : d;
      const ai = await stageAI(ctx.app, flow, effective, current, at);
      const wait = timing.nextAt && ai.waitUntil ? (timing.nextAt > ai.waitUntil ? timing.nextAt : ai.waitUntil) : timing.nextAt ?? ai.waitUntil;
      if (wait) {
        if (driver) {
          await driver.requeue(ctx.app, input, ctx.run.id);
          await changeStage(ctx.app, itemId, stageId, "doing", { by: null, waitingOn: "time", control: { ...ai.s.control, runId: undefined, budgetStartedAt: undefined, waitUntil: wait } }, host, "排队后重新检查试验的开始条件");
          return false;
        }
        const pending = await changeStage(ctx.app, itemId, stageId, "pending", { by: null, enteredAt: null, attempt: Math.max(0, current.attempt - 1), control: { ...ai.s.control, admitted: true, runId: undefined, budgetStartedAt: undefined } }, host, "排队后重新检查开始条件");
        await waitStage(ctx.app, flow, d, pending, wait, ai.waitUntil ? "模型额度用完" : "");
        return false;
      }
      input.execution = ai.execution;
      input.ownAI = !!effective.ai && !ai.execution;
      await run(ctx.app.db, "update item_stages set control=?,updated_at=? where item_id=? and stage_id=?", JSON.stringify({ ...ai.s.control, execution: ai.execution }), now(), itemId, stageId);
      return true;
    } catch (e) {
      await changeStage(ctx.app, itemId, stageId, "blocked", { waitingOn: "owner", control: { ...current.control, reported: true, budgetStartedAt: undefined } }, host, `无法开始：${(e as Error).message}`);
      return false;
    }
  });
}
