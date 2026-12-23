import { createHash } from "node:crypto";
import type { App } from "../../../core/app.ts";
import { all, one, run, setKv } from "../../../core/db.ts";
import { nameForOthers } from "../../../core/users.ts";
import { HttpError, json, sameJson, truncate, webLink } from "../../../core/util.ts";
import { addItemEvent, findItem, isClosed, type Item } from "../../../context/items/store.ts";
import { tierOf } from "../../../context/items/tracking/classify.ts";
import { trackingOf } from "../../../context/items/tracking/settings.ts";
import { createAsk, lapseAsk, listAsks, registerAskHandler, reviseAsk, setAskResult } from "../../../kernel/asks/asks.ts";
import { describeStage, flowEditedBy, listFlows, type FlowDefinition } from "../definitions.ts";
import { startFlow } from "../engine.ts";
import { personLabel } from "../people.ts";
import { itemFlow } from "../store.ts";
import { agree, agreed, aiPrint, aiStages } from "./consent.ts";
import { tierNames } from "./hints.ts";

/**
 * 定级以后按那一级的流程自己开始（docs/v2/loops/team-tracking.md 6.2）。事项主人没同意过的先问他，没答之前不开始；
 * 同一个人在等的几件合成一张卡，又多了就改原来那张。
 */
const ASK = "flow-auto-start", PREFIX = "flow-start:";
/** 一件事问到哪了，存在 kv：在等谁答应哪份流程，或者他说过不用。 */
type Entry = { state: "waiting"; user: string; flow: string } | { state: "declined"; user: string };
type Waiting = Extract<Entry, { state: "waiting" }>;
const entryOf = (app: App, itemId: string) => json<Entry | null>(one<{ value: string }>(app.db, "select value from kv where key=?", PREFIX + itemId)?.value, null);
const put = (app: App, itemId: string, e: Entry) => setKv(app.db, PREFIX + itemId, JSON.stringify(e));
const forget = (app: App, itemId: string) => run(app.db, "delete from kv where key=?", PREFIX + itemId);
const entries = (app: App) => all<{ key: string; value: string }>(app.db, "select key,value from kv where key>=? and key<? order by key", PREFIX, "flow-start;").map((r) => ({ item: r.key.slice(PREFIX.length), ...JSON.parse(r.value) as Entry }));
const waitingFor = (app: App, userId: string) => entries(app).filter((e): e is Waiting & { item: string } => e.state === "waiting" && e.user === userId);
/** 这件事在等谁同意，没有就是 null。 */
export function startWaitsFor(app: App, itemId: string) {
  const e = entryOf(app, itemId);
  return e?.state === "waiting" ? e.user : null;
}

/** 定级、答卡片、巡检会同时来，一个一个办。 */
const turns = new WeakMap<App, Promise<unknown>>();
function inTurn<T>(app: App, fn: () => Promise<T>): Promise<T> {
  const next = (turns.get(app) ?? Promise.resolve()).catch(() => {}).then(fn);
  turns.set(app, next);
  return next;
}

/** 这件事该不该自己开始：还没有过流程、没结束、定了级、团队开着自动开始。 */
function due(app: App, itemId: string) {
  const item = findItem(app, itemId), tier = item && !itemFlow(app, itemId) && !isClosed(item.status) ? tierOf(app, item) : null;
  if (!item || !tier || !trackingOf(app, item.spaceId).autoFlow) return null;
  return { item, tier, f: listFlows(app).find((x) => x.id === tier.flow)?.definition ?? null };
}
async function begin(app: App, item: Item, level: string, flowId: string): Promise<string> {
  forget(app, item.id);
  try {
    const { flow } = await startFlow(app, item.id, flowId, { actor: "host", userId: item.userId });
    addItemEvent(app, item.id, "stage", `这件事是「${level}」，按级别开始了流程「${flow!.name}」`, "host");
    return "开始了";
  } catch (e) {
    addItemEvent(app, item.id, "stage", `这件事是「${level}」，没能按级别开始流程：${(e as Error).message}`, "host");
    app.emit({ type: "changed", entity: "item", id: item.id, spaceId: item.spaceId });
    return `没开始：${(e as Error).message}`;
  }
}
/** 能开始就开始，要先问的记下在等谁，不用等了的去掉。 */
async function settle(app: App, itemId: string) {
  const now = due(app, itemId), was = entryOf(app, itemId);
  if (was?.state === "declined") {
    // 他说过不用的，团队怎么改设置都不再问他；事项结束了、已经走了流程、归了别人，这句就不算了。
    const item = findItem(app, itemId);
    if (item?.userId === was.user && !isClosed(item.status) && !itemFlow(app, itemId)) return;
  }
  if (!now) { if (was) forget(app, itemId); return; }
  const { item, tier, f } = now;
  if (!f || agreed(app, item, f)) return void await begin(app, item, tier.label, tier.flow);
  if (was?.state === "waiting" && was.user === item.userId && was.flow === f.id) return;
  put(app, itemId, { state: "waiting", user: item.userId, flow: f.id });
  addItemEvent(app, itemId, "stage", `在等${nameForOthers(app, item.userId)}同意按「${f.name}」开始`, "host");
  app.emit({ type: "changed", entity: "item", id: itemId, spaceId: item.spaceId });
  if (was?.state === "waiting" && was.user !== item.userId) soon(app, was.user);
  soon(app, item.userId);
}
export const startByTier = (app: App, itemId: string) => inTurn(app, () => settle(app, itemId));

/** 一批事项前后脚定级，攒一下再发；刚发出去的卡片等它发到了再改。 */
const GATHER_MS = 1500, SENDING_MS = 10_000;
const timers = new WeakMap<App, Map<string, NodeJS.Timeout>>();
function soon(app: App, userId: string, ms = GATHER_MS) {
  let map = timers.get(app);
  if (!map) {
    timers.set(app, map = new Map());
    app.events.once("close", () => { for (const t of map!.values()) clearTimeout(t); map!.clear(); });
  }
  if (map.has(userId)) return;
  map.set(userId, setTimeout(() => {
    map.delete(userId);
    void refresh(app, userId).catch((e) => console.warn(`[omem] 请人同意开始流程的卡没有发出：${(e as Error).message}`));
  }, ms).unref());
}
/** 在等他答应的几件重新看一遍，再把卡片换成现在的样子。 */
const refresh = (app: App, userId: string) => inTurn(app, async () => {
  for (const e of waitingFor(app, userId)) await settle(app, e.item);
  await showCard(app, userId);
});
/** 巡检时补一遍：重启前没发出去的，设置和流程改过、已经不用等的。结束了的事项说过的“不用”也清掉。 */
export async function refreshStartAsks(app: App) {
  for (const e of entries(app)) if (e.state === "declined") await inTurn(app, () => settle(app, e.item));
  for (const user of new Set(entries(app).flatMap((e) => e.state === "waiting" ? [e.user] : []))) await refresh(app, user);
}
/** 事项变了：在等的那件可能已经开始、结束，或者换了主人。 */
export function noticeItem(app: App, itemId: string) {
  const user = startWaitsFor(app, itemId);
  if (user) soon(app, user);
}

type Asked = { item: string; flow: string; print: string };
const flowsOf = (items: readonly { flow: string }[]) => [...new Set(items.map((x) => x.flow))];
/** 流程是谁写的、会用他的身份做哪几段。 */
function flowWords(app: App, f: FlowDefinition) {
  const by = flowEditedBy(app, f), names = tierNames(app, f), stages = aiStages(f), label = personLabel(app, false, f.space);
  return [
    by ? `这份流程是${nameForOthers(app, by)}最后改的。` : "没有记下这份流程是谁最后改的。",
    stages.length ? `由 AI 跑的这几段，会用你的身份、你的 AI 账号和你连着的飞书：\n${stages.map((s) => `- 「${s.name}」：${describeStage(s, label).carrier}${s.tiers ? `（只有${s.tiers.map((t) => names.get(t) ?? t).join("、")}才有）` : ""}${s.note ? `。${truncate(s.note.replace(/\s+/g, " "), 300)}` : ""}`).join("\n")}`
      : "里面没有由 AI 跑的步骤，只是到了哪一段就找哪一段的人。",
  ].join("\n");
}
/** 字段编号最多 40 个字符，流程编号自己就可能有这么长，截断会把两份混成一份。 */
const flowField = (id: string) => `f_${createHash("sha256").update(id).digest("hex").slice(0, 24)}`;
const KEEP = "选了以后都自动开始，之后这些步骤的内容改了会再问你；在账号页能收回。";
/** 不发给流程已经不在了的：下一轮 settle 会写明原因。 */
function cardOf(app: App, items: Asked[]) {
  const flow = (id: string) => listFlows(app).find((x) => x.id === id)!.definition!, item = (id: string) => findItem(app, id)!;
  const links = flowsOf(items).map((id) => ({ text: `看「${flow(id).name}」怎么走`, url: webLink(app, `#/flows?flow=${encodeURIComponent(id)}`) }));
  if (items.length === 1) {
    const [x] = items, i = item(x.item), f = flow(x.flow);
    return {
      question: `「${i.title}」按「${f.name}」开始走流程，可以吗？\n\n它定成了「${tierOf(app, i)!.label}」，团队设的是定级以后自己按这份流程开始。${flowWords(app, f)}\n\n点“不用”，这件事不再问你。${KEEP}`,
      options: [{ label: "开始，以后这份流程都自动开始" }, { label: "只这一次" }, { label: "不用" }],
      ui: { head: { title: "按级别开始流程", subtitle: i.title }, links },
    };
  }
  return {
    question: `有 ${items.length} 件事要按级别开始走流程，可以吗？\n\n勾上的开始，没勾的不开始，也不再为它问你。${KEEP}\n\n${flowsOf(items).map((id) => `**「${flow(id).name}」**\n${flowWords(app, flow(id))}`).join("\n\n")}`,
    options: [],
    ui: {
      head: { title: "按级别开始流程", subtitle: `${items.length} 件事` }, links, submitLabel: "按勾的来",
      fields: [
        ...items.map((x) => ({ type: "toggle" as const, id: `i_${x.item}`, label: `「${item(x.item).title}」按「${flow(x.flow).name}」开始`, required: false })),
        ...flowsOf(items).map((id) => ({ type: "toggle" as const, id: flowField(id), label: `以后「${flow(id).name}」都自动开始`, required: false })),
      ],
    },
  };
}
async function showCard(app: App, userId: string) {
  const open = listAsks(app, { status: "pending", userId, limit: 500 }).find((a) => a.handler === ASK);
  const items = waitingFor(app, userId).map(({ item, flow }): Asked => ({ item, flow, print: aiPrint(listFlows(app).find((x) => x.id === flow)!.definition!) }));
  if (!items.length) { if (open) lapseAsk(app, open.id, "这几件事已经不用等你同意了", "不用答了"); return; }
  const context = { handler: ASK, items };
  if (!open) { createAsk(app, { runId: null, conversationId: null, userId, allowText: false, ...cardOf(app, items), context }); return; }
  if (sameJson(json<{ items?: Asked[] }>(one<{ context: string }>(app.db, "select context from asks where id=?", open.id)!.context, {}).items, items)) return;
  const wait = Date.parse(open.createdAt) + SENDING_MS - Date.now();
  if (wait > 0) return soon(app, userId, wait);
  const { question, options, ui } = cardOf(app, items);
  await reviseAsk(app, open.id, question, undefined, undefined, undefined, { options, ui, context });
}

registerAskHandler(ASK, (app, ask, ctx) => inTurn(app, async () => {
  const items = ctx.items as Asked[], ticked = (id: string) => ask.value?.[id] === true;
  const flow = (id: string) => listFlows(app).find((x) => x.id === id)?.definition ?? null;
  const same = (x: Asked) => { const f = flow(x.flow); return !!f && aiPrint(f) === x.print; };
  for (const x of flowsOf(items).map((id) => items.find((i) => i.flow === id)!))
    if ((ask.value ? ticked(flowField(x.flow)) : ask.choice === 0) && same(x)) agree(app, ask.userId, flow(x.flow)!);
  const said: string[] = [];
  for (const x of items) {
    const now = due(app, x.item), title = findItem(app, x.item)?.title ?? x.item;
    const result = !now || now.item.userId !== ask.userId ? "已经不用开始了"
      : !(ask.value ? ticked(`i_${x.item}`) : ask.choice !== 2) ? "不开始，不再为它问你"
      : now.tier.flow !== x.flow || !same(x) ? "问你以后换了流程，或者流程里 AI 的步骤改过，重新问你"
      : await begin(app, now.item, now.tier.label, x.flow);
    if (now && result.startsWith("不开始")) {
      put(app, x.item, { state: "declined", user: ask.userId });
      addItemEvent(app, x.item, "stage", `${nameForOthers(app, ask.userId)}说这件事不按级别开始流程`, "host");
      app.emit({ type: "changed", entity: "item", id: x.item, spaceId: now.item.spaceId });
    }
    said.push(items.length > 1 ? `「${title}」：${result}` : result);
  }
  setAskResult(app, ask.id, said.join("\n"));
  soon(app, ask.userId);
}), (_app, ask, _ctx, by) => { if (by !== ask.userId) throw new HttpError(403, "只有被问的人能回答"); });
