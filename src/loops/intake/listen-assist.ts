import { seqMap } from "../../core/seq.ts";
import { intakeEnabled, requireIntake } from "./enabled.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, localStamp, now, truncate } from "../../core/util.ts";
import { itemFocus } from "../../kernel/agent/session/turn-context.ts";
import { itemFlow, itemStages } from "../flows/store.ts";
import { CODE_STARTERS } from "../../agents/tool-help.ts";
import { lineTimeline } from "../../context/items/changes/changes.ts";
import { stepBrief } from "../../context/items/changes/change-step-store.ts";
import { lineEndCases, md } from "../../context/items/changes/lifecycle.ts";
import { declinedNext, nextOf, noteUnchanged } from "../../context/items/work/lines.ts";
import { materialsBrief } from "../../context/items/work/materials.ts";
import { getItem, isClosed, type Item } from "../../context/items/store.ts";
import { openWaits, type Waiting } from "../../context/items/tracking/plan/store.ts";
import { milestoneLines } from "../../context/items/tracking/plan/view.ts";
import { descendantIds } from "../../context/items/tree.ts";
import { metricLessons } from "../../context/metrics/metrics.ts";
import { accountProblem, byHandRunInput, mayLookAtShared, mayRunRoutine, routineRunInput, sharedBackend, sharedLookInput } from "../../context/items/members/member-routine.ts";
import { accessibleSpaces, nameForOthers, OWNER } from "../../core/users.ts";
import { listSpaces } from "../../core/spaces.ts";
import { focusSet, focusText, isShared, leadsLine, linePeople } from "../../context/items/members/people.ts";
import { openSharedLines } from "../../context/items/members/shared-lines.ts";
import { changeKinds, changeLines, workChanges } from "../../context/work/changes.ts";
import { itemContext, listContexts, type ListenContext } from "./listen.ts";

/**
 * Where a line stands (docs/v2/status.md “工作线”): once something on it changed or a date on it came up, at most
 * about once a day, a top-level item's 「关注」 with `assist` on gets a run that reads the line and everything under it
 * (state, flow stages, key changes, materials, metrics, what its groups talk about, the last state and
 * the next steps the owner said 不用 to) and hands in `submit_line_state`: one sentence as of today,
 * the people and their roles, the last weeks, at most three next steps. The host stores them; the
 * owner sees the next steps of all lines once a day on one card (items/lines.ts lineNextDue), never a
 * notification from this run. `act`: the read-only part (materials, an observation plan, metrics) is
 * done before handing in. It never codes, posts in groups or changes an item's status, and may stay
 * quiet when nothing changed since the last state. What changed since the last look comes from the shared
 * list (context/work/changes.ts) and goes into the task; with nothing on it no run starts, and the last
 * state stays, saying since when nothing changed (`now.quietSince`).
 *
 * A shared line (items/people.ts) gets this look without a 「关注」 too, `suggest` only: several people count on it,
 * whether or not one of them set up reading its groups. A 「关注」 of it with `assist` off still says no.
 */
const GAP_MS = 20 * 3600_000;
const PER_DAY = 8;
const lane = (itemId: string) => `listen-assist:${itemId}`;
/** When a line was last looked at, kept by the line. Looks before 2026-12-23 were kept by its 「关注」. */
const key = (id: string) => `listen_assist:${id}`;

/**
 * What the run may not use: no coding, posting, rules or watches of its own, no notifications (the host
 * keeps what it hands in), and no new metrics: what a look counted along the way (how many of a task's
 * steps are left, one trial's figure) is not a metric (data/metrics.ts METRIC_BAR). A metric comes from an
 * observation plan or from the owner asking for the data.
 */
export const lineStateDenied = (mode: "suggest" | "act") => [...CODE_STARTERS, "apply_code_run", "code_git_action", "code_ci", "save_rule", "set_chat_watch", "lark_send", "lark_card", "request_command_approval", "lark_write", "lark_invite", "lark_chat_create", "lark_chat_manage", "run_agent", "notify", "metric_define", ...(mode === "suggest" ? ["metric_record"] : [])];

/** The line and what is under it, as the look reads them: a shared line only what is kept in its own space. */
const underLine = async (app: App, item: Item) => [item.id, ...await descendantIds(app, item.id, await isShared(app, item) ? [item.spaceId] : undefined, item.userId)];

/** When the line was last looked at, and that run: what it wrote itself is not news for the next look. */
async function lastLook(app: App, item: Item, c: ListenContext | null) {
  const at = (await one<{ value: string | null }>(app.db, "select max(value) value from kv where key in (?, ?)", key(item.id), key(c?.id ?? item.id)))?.value;
  if (!at) return null;
  const r = await one<{ id: string; status: string }>(app.db, "select id, status from runs where lane = ? order by created_at desc, id desc limit 1", lane(item.id));
  return { at, runId: r?.id, failed: r?.status === "failed" || r?.status === "cancelled" };
}

/** What changed on the line and under it since then, not counting what the last look wrote. */
async function lineChanges(app: App, item: Item, look: { at: string; runId?: string }, kinds: readonly (typeof changeKinds.work)[number][]) {
  const spaces = await isShared(app, item) ? [item.spaceId] : await accessibleSpaces(app, item.userId) ?? (await listSpaces(app)).map((s) => s.id);
  return (await workChanges(app, { userId: item.userId, spaces, since: look.at, limit: 200, newest: true, kinds, alone: !await isShared(app, item), items: await underLine(app, item) }))
    .changes.filter((x) => !x.runId || x.runId !== look.runId);
}

/** An open item of the line whose due or reminder time came up since the last look: three days ahead, and when it is there. */
async function dateCame(app: App, item: Item, since: string, at: number) {
  const ids = await underLine(app, item), from = Date.parse(since);
  const passed = (t: number) => t >= from && t <= at;
  return (await all<{ due_at: string | null; remind_at: string | null }>(app.db, `select due_at, remind_at from items where id in (${ids.map(() => "?").join(",")}) and status in ('open','waiting','snoozed') and (due_at is not null or remind_at is not null)`, ...ids))
    .some((x) => x.due_at && [3 * 86400_000, 0].some((ahead) => passed(Date.parse(x.due_at!) - ahead)) || x.remind_at && passed(Date.parse(x.remind_at)));
}

function queue(app: App, c: ListenContext | null, item: Item, mode: "suggest" | "act", why: string, byHand = false) {
  return import("../../kernel/agent/run/runs.ts").then(async ({ createRun }) => {
    const focus = await itemFocus(app, item, "explicit");
    const shared = await isShared(app, item);
    const r = await createRun(app, {
      kind: "agent",
      spaceId: item.spaceId,
      lane: lane(item.id),
      title: `看「${truncate(item.title, 40)}」的现状`,
      userId: item.userId,
      input: {
        spec: "assistant",
        task: await lineStateTask(app, c, item, mode, focus),
        turnContext: focus.context,
        listenAssist: c?.id ?? item.id,
        backgroundAgent: !byHand,
        lineState: item.id,
        why,
        // A member's line: on the account sources the owner allows for them, in order; a shared one on the role's shared backend first (items/member-routine.ts).
        ...(byHand ? byHandRunInput(app, item.userId) : shared ? sharedLookInput(app, item.userId) : routineRunInput(app, item.userId)),
        ...(shared ? { sharedLine: true } : {}),
        // A shared line (items/people.ts) is read in its own space only: what everyone on it reads is written from there.
        assistantScope: { spaces: shared ? [item.spaceId] : [...new Set([item.spaceId, "personal"])], userId: item.userId, denyTools: lineStateDenied(mode), lark: { chats: [], draft: true } },
      },
    });
    await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key(item.id), now());
    await noteUnchanged(app, item);
    return r;
  });
}

/** The lines the heartbeat looks at: those with a 「关注」 with `assist` on, and every shared line unless its 「关注」 says off. */
async function lookable(app: App) {
  const looks: { item: Item; c: ListenContext | null; mode: "suggest" | "act" }[] = [];
  const active = new Set<string>();
  for (const c of await listContexts(app, { kind: "item", activeOnly: true })) {
    if (!c.itemId) continue;
    active.add(c.itemId);
    const mode = c.knobs.assist ?? "act";
    if (mode === "off") continue;
    try { looks.push({ item: await getItem(app, c.itemId), c, mode }); } catch { continue; }
  }
  for (const item of await openSharedLines(app, Number.MAX_SAFE_INTEGER))
    if (!active.has(item.id) && (await itemContext(app, item.id))?.knobs.assist !== "off") looks.push({ item, c: null, mode: "suggest" });
  return looks;
}

/**
 * Heartbeat: the lines above whose matter is alive get their look, at most once in 20 hours, and at most
 * PER_DAY looks a day for each person's lines.
 */
export async function assistDue(app: App, at = Date.now()) {
  if (!intakeEnabled()) return [];
  const { runsInLane } = await import("../../kernel/agent/run/runs.ts");
  const start = new Date(at);
  start.setHours(0, 0, 0, 0);
  const today = new Map((await all<{ u: string; n: number }>(app.db, "select coalesce(user_id, 'owner') u, count(*) n from runs where kind = 'agent' and json_extract(input, '$.listenAssist') is not null and created_at >= ? group by coalesce(user_id, 'owner')", start.toISOString())).map((r) => [r.u, r.n]));
  const created: string[] = [];
  for (const { item, c, mode } of await lookable(app)) {
    // A work item under a line is looked at with its line (its own 关注 folds into the line's).
    if (item.parentId || !["open", "waiting", "snoozed"].includes(item.status)) continue;
    if ((today.get(item.userId) ?? 0) >= PER_DAY) continue;
    // A member's line: only with the routine on, an account source that can take it, under their daily cap; a shared one also on the role's shared backend (items/member-routine.ts).
    if (!await (await isShared(app, item) ? mayLookAtShared : mayRunRoutine)(app, item.userId)) continue;
    const look = await lastLook(app, item, c);
    if (look && at - Date.parse(look.at) < GAP_MS) continue;
    if ((await runsInLane(app, lane(item.id))).length) continue;
    // 编码只看交办走到哪了，走到要紧处会记在事项上：这里不为它每次把所有交办算一遍。
    const changed = !look || look.failed || (await lineChanges(app, item, look, ["item", "flow", "metric"])).length > 0;
    // A quiet line is looked at only when something moved or a date on it came up.
    if (!changed && !await dateCame(app, item, look.at, at)) {
      if (!item.now?.quietSince) await noteUnchanged(app, item, look.at);
      continue;
    }
    const r = await queue(app, c, item, mode, changed ? "有新变化" : "截止时间近了");
    created.push(r.id);
    today.set(item.userId, (today.get(item.userId) ?? 0) + 1);
  }
  return created;
}

/**
 * The page's “更新” on a line: its look now, whatever the daily rhythm says. A top-level item with no
 * 关注 yet gets one (only reading, suggesting). Returns the run, or the one already queued or running.
 */
export async function refreshLine(app: App, itemId: string, by: string) {
  requireIntake();
  const item = await getItem(app, itemId);
  if (!await leadsLine(app, item, by)) throw new HttpError(403, "只能更新自己的工作线");
  if (item.parentId) throw new HttpError(400, "这件事挂在上层下面：在它的工作线上更新");
  // A member's “更新” runs on the account sources the owner allows for them, in order (items/member-routine.ts).
  const problem = await isShared(app, item) && await sharedBackend(app, item.userId) ? null : await accountProblem(app, item.userId);
  if (problem) throw new HttpError(409, problem);
  let c = await itemContext(app, item.id);
  if (!c || c.status !== "active") {
    const { setItemListening } = await import("./listen-items.ts");
    c = (await setItemListening(app, item.id, true, c ? {} : { reply: "none" }))!;
  }
  const { runsInLane, getRun } = await import("../../kernel/agent/run/runs.ts");
  const busy = await runsInLane(app, lane(item.id));
  if (busy.length) return getRun(app, busy[0].id);
  const mode = c.knobs.assist && c.knobs.assist !== "off" ? c.knobs.assist : "suggest";
  return queue(app, c, item, mode, "本人点了更新", true);
}

const STATE: Record<string, string> = { pending: "未到", gated: "等你开始", doing: "进行中", blocked: "卡住", done: "完成", skipped: "跳过", stale: "待复核" };

/** An item's running flow, stage by stage, or "". */
async function flowText(app: App, id: string, flowGiven?: Awaited<ReturnType<typeof itemFlow>>, stages?: Awaited<ReturnType<typeof itemStages>>) {
  const flow = flowGiven === undefined ? await itemFlow(app, id) : flowGiven;
  if (!flow || flow.endedAt) return "";
  const rows = new Map((stages ?? await itemStages(app, id)).map(s => [s.id, s]));
  return `流程「${flow.definition.name}」：${flow.definition.stages.map(s => {
    const r = rows.get(s.id);
    return `${s.name}（${STATE[r?.state ?? "pending"]}${r?.waitingOn ? `，等${r.waitingOn.replace(/^等+/, "")}` : ""}）`;
  }).join(" → ")}`;
}

/** One work item as the look reads it: kind, state, due, flow stages. */
async function itemLine(app: App, it: { id: string; title: string; kind: string; status: string; due_at: string | null; waiting_on: string | null }, depth: number, waits: Waiting[] = []) {
  const flow = [waits.length ? `先等 ${waits.map(w => `${w.id}「${truncate(w.title, 40)}」（${w.days} 个工作日了）`).join("、")}` : "", await flowText(app, it.id)].filter(Boolean).join("；");
  return `${"  ".repeat(depth)}- ${it.id}「${truncate(it.title, 60)}」[${it.kind}/${it.status}]${it.due_at ? ` 截止 ${it.due_at.slice(0, 10)}` : ""}${it.waiting_on ? ` 等 ${it.waiting_on}` : ""}${flow ? `；${flow}` : ""}`;
}

/**
 * A shared line's people as the look writes for them (items/people.ts): each one but its 主人, their role and
 * focus, the items under the line they may see (the rest is not theirs to read: not written to them), and
 * the last sentence the line said to them.
 */
async function peopleTask(app: App, line: Item, ids: string[]) {
  const people = (await linePeople(app, line.id)).filter((p) => !p.owner);
  if (!people.length) return "";
  const { viewerOf, visibleTree } = await import("../../context/items/members/member-work.ts");
  const rows = await seqMap(people, async (p) => {
    const sees = p.userId === OWNER ? ids : [...(await visibleTree(app, await viewerOf(app, p.userId), line.id)).visible].filter((x) => ids.includes(x));
    const items = sees.filter((x) => x !== line.id);
    return `- ${p.name}（user_id ${p.userId}）：${p.role ? `角色 ${p.role}` : "没写角色"}；关注 ${focusText(p.focus)}${focusSet(p.focus) ? "" : "（还没设）"}；他能看到的事项：${items.length ? items.join("、") : "只有这条线本身"}${p.muted ? "；他关了这条线的通知" : ""}\n  上次写给他的：${p.part ?? "（还没有）"}`;
  });
  return `\n## 跟进人（共同的线上和主人一起推进的人）\n\n${rows.join("\n")}`;
}

export async function lineStateTask(app: App, c: ListenContext | null, item: Item, mode: "suggest" | "act", focusGiven?: Awaited<ReturnType<typeof itemFocus>>) {
  const focus = focusGiven === undefined ? await itemFocus(app, item, "explicit") : focusGiven;
  const tz = app.config.timezone;
  // A shared line: only what is kept in its own space goes into what everyone on it reads (docs/v2/context/team-work.md 5.3).
  const shared = await isShared(app, item);
  const inSpace = shared ? [item.spaceId] : undefined;
  const ids = [item.id, ...await descendantIds(app, item.id, inSpace, item.userId)];
  type Row = { id: string; title: string; kind: string; status: string; due_at: string | null; waiting_on: string | null; parent_id: string | null };
  const rows = await all<Row>(app.db, `select id, title, kind, status, due_at, waiting_on, parent_id from items where id in (${ids.map(() => "?").join(",")}) order by created_at`, ...ids);
  const tree: string[] = [];
  const waits = await openWaits(app, rows.filter((r) => !isClosed(r.status)).map((r) => r.id), new Date());
  const walk = async (parent: string, depth: number) => { for (const r of rows.filter((x) => x.parent_id === parent)) { tree.push(await itemLine(app, r, depth, waits.get(r.id))); await walk(r.id, depth + 1); } };
  await walk(item.id, 0);
  const ownFlow = await flowText(app, item.id, focus.flow, focus.stages);
  const changes = await lineTimeline(app, item.id, { limit: 20, spaces: inSpace });
  const metrics = await all<{ name: string; item_id: string; status: string }>(app.db, `select name, item_id, status from metrics where status in ('active','proposed') and item_id in (${ids.map(() => "?").join(",")})`, ...ids);
  const plan = await one<{ id: string }>(app.db, `select id from sources where kind = 'work' and deleted_at is null and uri like 'work/观测/%' and json_extract(meta, '$.links.item') in (${ids.map(() => "?").join(",")}) limit 1`, ...ids);
  const summary = c?.conversationId ? (await one<{ summary: string | null }>(app.db, "select summary from conversations where id = ?", c.conversationId))?.summary : null;
  const milestones = shared ? await milestoneLines(app, item, new Date()) : [];
  const declined = await declinedNext(app, item.id);
  const open = await nextOf(app, item.id, ["open", "doing"]);
  const local = localStamp(new Date(), tz).slice(0, 10);
  const watching = item.phase === "watching";
  // The person's own past calls on other lines are their own business: not on a shared line.
  const cases = shared ? [] : await lineEndCases(app, item.userId, 10);
  // What the owner kept and dropped of the metrics agents proposed, for a run that may propose more.
  const lessons = mode === "act" ? await metricLessons(app, { spaces: shared ? [item.spaceId] : [...new Set([item.spaceId, "personal"])] }) : "";
  const people = shared ? await peopleTask(app, item, ids) : "";
  const look = item.now ? await lastLook(app, item, c) : null;
  const fresh = look && !look.failed ? await lineChanges(app, item, look, changeKinds.work) : null;
  return [
    `# 看这条${item.kind === "line" ? "工作线" : "事"}现在的样子：${item.title}（${item.id}）`,
    "",
    `今天是 ${local}。状态 ${item.status}${item.dueAt ? `，截止 ${item.dueAt.slice(0, 16).replace("T", " ")}` : "，没有截止时间"}${ownFlow ? `；${ownFlow}` : ""}。`,
    shared ? `\n这是一条共同的线：在共享空间 ${item.spaceId} 里，主人是 ${await nameForOthers(app, item.userId)}，几个人一起跟。现状、每周和下一步线上的人都看得到：只用这个空间里的事项和材料写（下面只列了这些），不写任何人个人空间里的事，也不要去别处找材料补进来。` : "",
    watching ? `\n## 这条线在观察中（${item.phaseSince ? md(app, item.phaseSince) : ""}起，到 ${item.watchUntil ? md(app, item.watchUntil) : ""}）\n\n它看起来已经做完、上线了。观察期里宿主照读它的群、照取指标，期满没有新问题会自动结束。这次的下一步只写上线后的事：看上线后的数据、查上线后冒出的问题、回答还没结的疑问；没有这类事就不写下一步。` : "",
    item.detail ? `\n目标：${truncate(item.detail, 600)}` : "",
    milestones.length ? `\n## 里程碑（按现在的计划推的，不是结论）\n\n${milestones.map((x) => `- ${x}`).join("\n")}` : "",
    tree.length ? `\n## 下面的工作项\n\n${tree.join("\n")}` : "\n## 下面的工作项\n\n（没有，这件事自己就是一项工作）",
    `\n${await materialsBrief(app, item.id, item.userId, { compact: true, spaces: inSpace })}`,
    summary ? `\n## 它的群里最近在聊\n\n${truncate(summary, 1500)}` : "",
    changes.length ? `\n## 关键变化（新的在前，含下面的工作项）\n\n${changes.map((x) => `- ${localStamp(x.at, tz).slice(5)} [${x.type}·${x.origin}]${x.itemId !== item.id ? `「${truncate(x.itemTitle, 30)}」` : ""} ${truncate(x.summary, 160)}${x.steps?.length ? `\n  ${truncate(stepBrief(x.steps), 320)}` : ""}`).join("\n")}` : "\n## 关键变化\n\n（还没有记下的变化）",
    fresh ? `\n## 上次看过以后的变化（${localStamp(look!.at, tz)} 起，宿主已经查全，早的在前）\n\n${changeLines(app, fresh)}` : "",
    `\n## 数据\n\n${plan ? "已有观测计划。" : "还没有观测计划。"}${metrics.length ? `指标：${metrics.map((m) => `${m.name}${m.status === "proposed" ? "（AI 提议，待本人确认）" : ""}`).join("、")}（metric_read 看变化）。` : "还没有指标。"}${lessons ? `\n\n${lessons}` : ""}`,
    item.now ? `\n## 上次写的现状（${localStamp(item.now.at, tz)}）\n\n${item.now.text}${item.now.people.length ? `\n人：${item.now.people.map((p) => `${p.name}（${p.role}）`).join("、")}` : ""}${item.now.weeks.length ? `\n${item.now.weeks.map((w) => `${w.label}：${w.text}`).join("\n")}` : ""}` : "",
    open.length ? `\n## 还没定的下一步（这次交的会替换没开始的那些）\n\n${open.map((n) => `- [${n.status === "doing" ? "在做" : "没定"}] ${n.text}`).join("\n")}` : "",
    declined.length ? `\n## 本人说“不用”的下一步（不要再提同样的）\n\n${declined.map((n) => `- ${n.text}${n.why ? `（当时的理由：${truncate(n.why, 80)}）` : ""}`).join("\n")}` : "",
    people,
    cases.length ? `\n## 本人以前怎么定的（各条线什么时候算结束，新的在前）\n\n${cases.map((c) => `- ${localStamp(c.at, tz).slice(5, 10)}「${truncate(c.title, 30)}」${truncate(c.text, 200)}`).join("\n")}\n\n本人恢复过、说过“还没完”的那类情况，判断时更保守；本人自己结束、自动结束后没恢复的那类，可以照着判断。` : "",
    "",
    "# 要你做的",
    "",
    fresh ? "照“上次看过以后的变化”改上次写的现状：没列出来的就是没变，不用逐个工作项去查；只在要核实哪条变化时读它的出处。然后用 submit_line_state 交："
      : "读这条线和下面的工作项（read_item、list_items parent=…、read_source、list_conversations），弄清它现在到哪了、谁在做什么、卡在哪，然后用 submit_line_state 交：",
    "1. now：一句“截至今天……”，120 字以内，说到哪了、卡在哪、离截止还有多远。只写有依据的事实。",
    "2. people：这条线上的人和各自做什么（负责后端、提需求、测试、评审……），最多 8 个，不写本人。",
    "3. weeks：本周·至今N天、上周、2周前、3周前，每周一句；那周没动静写“暂无进展”。",
    `4. next：最多三条具体的下一步，每条写清做什么、为什么现在做（why）、依据（refs：材料引用、事项 id、阶段、指标），kind 选 read / test / code / ask / data。要能直接动手，不写“关注一下”“推进一下”。${mode === "act" ? "只读、可撤回、不花额外预算的步骤（读材料、跑只读的测试、看数据、起草要问的话）宿主会直接安排助手去做，不问本人；要本人点头的（追加预算、推送、对外发消息、改线上、任何不可逆的动作）另外填 ask：用一句大白话问本人，不带提交号、分支名、工具名。code 一律先问本人，也填 ask。本人只在早上的卡片上看到 ask 这一句，所以一句话要说清做什么、要他同意什么。" : "这条线设的是只建议不动手：每条都等本人定，尽量给每条填 ask（一句大白话问本人）。"}没有值得做的就不写，不凑数。`,
    [
      "5. phase（可选，没把握就不填）：这条线到了哪一段。只按材料里的事实判断：群里或需求系统里写了“已发布”“已全量”“上线完成”，流程走完了，下面的工作项都结了，本人说过做完了。",
      `   - ${watching ? "还在观察：不用填；观察期里又出了要返工的大问题、回滚了，才填 active" : "还在做：不用填"}；`,
      "   - 做完了、上线后还要看一阵（上线后的缺陷、上线后的指标、还没回答的问题）：state = watching，可以给 days（观察几天，最多 60）；",
      "   - 确实结束了（需求在需求系统里关了，上线后也没有新问题；取消了写 cancelled）：state = done，refs 放依据；",
      "   - reason 一句话写依据，confidence 写 0 到 1 的把握。宿主只在把握够的时候动：进入观察要 0.6 以上，结束要 0.8 以上、有依据、线下也没有没结的事；拿不准时宿主会问本人一次。",
    ].join("\n"),
    mode === "act"
      ? "交之前，能只读完成的先做：用 upsert_item 的 materials_add 把找到的材料挂上，已有的指标用 metric_record 记下新取到的数。这里不新建指标：一件事做到第几步、一次试验量出来的值写进现状或下一步里；这条线确实缺上线后要长期看的业务数字时，提一条 data 的下一步（按 observation-plan 写观测计划）。改代码、发消息、改事项状态都只作为下一步提出来。"
      : "只看不动手：要做的都写成下一步。",
    people ? "6. for_people：给上面每个跟进人写一句“和你有关的”（text，60 字以内），按他的角色和关注点，只用他能看到的事项（上面列出的）和这条线的材料写，不提他看不到的事项；和“上次写给他的”意思一样就不交这一项。他还没设关注点的，按他的角色在 focus 里提议一次（例如测试：words 填 提测、缺陷、发布；types 可选 scope、decision、deadline、blocker、stage、result 等）。" : "",
    "不要用 notify，也不要在群里说话：宿主会把你交的放到工作页和每天的卡片上。和上次写的现状比没有新东西、下一步也一样时，调用 stay_quiet。",
  ].filter((x) => x !== "").join("\n");
}
