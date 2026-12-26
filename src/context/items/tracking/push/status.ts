import type { App } from "../../../../core/app.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { sameJson, webLink, zonedParts } from "../../../../core/util.ts";
import { channelOf } from "../../../../kernel/channels/registry.ts";
import { privatelyHeld } from "../../../../kernel/identity/visibility/private.ts";
import { dayOf } from "../days.ts";
import { trackingOverview, type ObjectLine, type OverviewRow } from "../overview.ts";
import { CHANNEL } from "../report-chats.ts";
import { trackingOf } from "../settings.ts";
import { tiersOf } from "../tiers.ts";
import { hereSince } from "./here.ts";
import { addPost, getPost, postsSince, setPost, todayIn, type Post } from "./posts.ts";
import { explain, stillStands, type Said } from "./says.ts";
import { WEEKDAYS } from "./schema.ts";
import { clock, dayText, factsOf, linked, plainWords, ticketOf } from "./words.ts";

/**
 * 整体状态（docs/v2/loops/team-tracking.md 5.1）：从数据直接拼出来，发到推送群。看板每列几件、和上次比动了几件、带提醒的、
 * 读不到的；一件需求写多细看它的级别“跟得多紧”。模型只加最多三句说明（says.ts）。一个空间一天只有一条，发出去以后
 * 数据变了就改原消息。
 */
type Ticket = { row: OverviewRow; ticket: ObjectLine };
/** 每件当时在哪几列，下次拿来比；`says` 是说明和它依据的那几行。 */
type Snapshot = { columns: Record<string, string[]>; says: Said[]; core: string };
const MAX_LINES = 30, MAX_FACTS = 60;

/** 团队订阅带来的单子；设成仅私下的不算。 */
export async function ticketsIn(app: App, spaceId: string, at: Date) {
  const { rows, columns } = await trackingOverview(app, spaceId, null, at.getTime()), held = await privatelyHeld(app, "item", rows.map(r => r.item.id));
  return { columns, tickets: rows.flatMap((row): Ticket[] => { const ticket = ticketOf(row); return ticket && !held.has(row.item.id) ? [{ row, ticket }] : []; }) };
}
/** 有提醒的、读不到的在前。 */
const weight = (t: Ticket) => Number(!!t.row.signals.length) * 2 + Number(!!t.ticket.unreadable);
const pressing = (list: Ticket[]) => [...list].sort((a, b) => weight(b) - weight(a));
/** 给模型看、也拿来核对说明还成不成立的一行。 */
const factLine = (app: App, { row, ticket }: Ticket) => {
  const f = factsOf(app, row, ticket);
  return [`《${plainWords(ticket.title)}》`, ticket.final ? `已经结束：${plainWords(ticket.statusLabel)}` : f.stages && `现在在${f.stages}`, f.owner && `负责人${f.owner}`, f.due, f.release, f.signals.length && `有提醒${f.signals.map(s => `「${s}」`).join("")}`, f.unread].filter(Boolean).join("，");
};

async function compose(app: App, spaceId: string, at: Date, last: Post | undefined, says: Said[]) {
  const { tickets, columns: order } = await ticketsIn(app, spaceId, at), open = tickets.filter(t => !t.ticket.final), closed = tickets.filter(t => t.ticket.final);
  const columns = Object.fromEntries(open.map(t => [t.row.item.id, t.row.columns]));
  const count = new Map<string, number>();
  for (const c of Object.values(columns).flat()) count.set(c, (count.get(c) ?? 0) + 1);
  const board = order.filter(c => count.has(c.key)).map(c => `${plainWords(c.name)} ${count.get(c.key)} 件`).join(" · ");
  const flagged = open.filter(t => t.row.signals.length).length, unread = open.filter(t => t.ticket.unreadable).length;
  const before = (last?.snapshot as Snapshot | undefined)?.columns;
  let since = "";
  if (before && last!.sentAt) {
    const moved = open.filter(t => before[t.row.item.id] && !sameJson(before[t.row.item.id], t.row.columns)).length;
    const fresh = open.filter(t => !before[t.row.item.id]).length, ended = closed.filter(t => before[t.row.item.id]);
    const parts = [moved && `动了 ${moved} 件`, fresh && `新来 ${fresh} 件`, ended.length && `结束 ${ended.length} 件：${ended.slice(0, 5).map(t => linked(t.ticket)).join("、")}${ended.length > 5 ? "等" : ""}`].filter(Boolean);
    since = `和 ${dayText(app, last!.sentAt)}那次比，${parts.join("，") || "都没动"}`;
  }
  // 没定级的、清单里已经没有的都占一行。
  const tiers = new Map((await tiersOf(app, spaceId)).tiers.map(t => [t.id, t])), tierOf = (t: Ticket) => tiers.get(t.row.tier?.id ?? ""), how = (t: Ticket) => tierOf(t)?.follow ?? "normal";
  const line = (t: Ticket) => {
    const f = factsOf(app, t.row, t.ticket);
    return [linked(t.ticket), f.stages, f.owner, f.due, f.signals.length && `⚠ ${f.signals.join("、")}`, f.unread].filter(Boolean).join(" · ");
  };
  const block = (t: Ticket) => {
    const f = factsOf(app, t.row, t.ticket), dates = [f.due, f.release].filter(Boolean).join("，");
    return [`**${linked(t.ticket)}**`, f.stages && `现在在${f.stages}${f.owner ? `，负责人${f.owner}` : ""}`, dates, f.signals.length && `⚠ ${f.signals.join("、")}`, f.unread].filter(Boolean).join("\n");
  };
  const rows = pressing(open.filter(t => how(t) === "normal")), light = open.filter(t => how(t) === "light");
  const lightLabels = [...new Set(light.map(t => plainWords(tierOf(t)!.label)))].join("、"), lightFlagged = light.filter(t => t.row.signals.length).length;
  const web = webLink(app, `#/tracking/${encodeURIComponent(spaceId)}`);
  const core = [
    [`**「${plainWords((await findSpace(app, spaceId))?.name ?? spaceId)}」的需求现在到哪了**`, `共 ${open.length} 件${board ? `：${board}` : ""}`,
      [flagged && `有提醒的 ${flagged} 件`, unread && `读不到的 ${unread} 件`].filter(Boolean).join("，"), since].filter(Boolean).join("\n"),
    says.map(s => `- ${s.text}（${s.refs.map(r => r.link).join("、")}）`).join("\n"),
    ...open.filter(t => how(t) === "full").map(block),
    [...rows.slice(0, MAX_LINES).map(t => `- ${line(t)}`), ...(rows.length > MAX_LINES ? [`- 还有 ${rows.length - MAX_LINES} 件没列出来`] : [])].join("\n"),
    light.length ? `${lightLabels} ${light.length} 件${lightFlagged ? `，${lightFlagged} 件有提醒` : ""}` : "",
  ].filter(Boolean).join("\n\n");
  // 读不到的那几件各自写了上次读到是哪天，不把整份的时间拖到那时候。
  const reads = open.flatMap(t => (t.ticket.unreadable ? [] : t.ticket.readAt ?? [])), oldest = reads.length ? reads.reduce((a, b) => (a < b ? a : b)) : null;
  const asOf = oldest && `数据截至 ${dayOf(app, oldest) === todayIn(app, at) ? "" : `${dayText(app, oldest)} `}${clock(app, oldest)}`;
  return { open, text: [core, [asOf, /^https?:/.test(web) && `[在网页上看全部](${web})`].filter(Boolean).join(" · ")].filter(Boolean).join("\n\n"), snapshot: { columns, says, core } satisfies Snapshot };
}
const lastSent = async (app: App, spaceId: string, at: Date) => (await postsSince(app, spaceId, new Date(at.getTime() - 60 * 86_400_000).toISOString())).filter(p => p.kind === "status" && p.state === "sent");
const idOf = (spaceId: string, day: string) => `tp_status_${spaceId}_${day}`;

/** 到了设的那天那个点、今天还没有的，拟一条。重启错过了钟点的，当天补上。 */
export async function statusDue(app: App, spaceId: string, at: Date) {
  const { push: { status }, report: { chatId } } = await trackingOf(app, spaceId), day = todayIn(app, at), { weekday, hour, minute } = zonedParts(at, app.config.timezone);
  if (!chatId || !status.days.includes(WEEKDAYS[weekday]) || `${hour}:${String(minute).padStart(2, "0")}` < status.at || await getPost(app, idOf(spaceId, day))) return;
  const [last] = await lastSent(app, spaceId, at), draft = await compose(app, spaceId, at, last, []);
  if (!draft.open.length) return;
  const says = await explain(app, pressing(draft.open).slice(0, MAX_FACTS).map(t => ({ line: factLine(app, t), link: linked(t.ticket) })));
  const { text, snapshot } = says.length ? await compose(app, spaceId, at, last, says) : draft;
  await addPost(app, { id: idOf(spaceId, day), spaceId, kind: "status", chatId, day, why: "到了设定的时间", text, snapshot });
}

/** 今天那条发出去以后数据变了，改原消息：数字和列表重新算，依据变了的说明去掉，不加新的说明。改过字的不动，那是人写的。 */
export async function statusChanged(app: App, spaceId: string, at: Date) {
  const p = await getPost(app, idOf(spaceId, todayIn(app, at)));
  if (p?.state !== "sent" || p.edited || p.outcome.recalled || p.outcome.stuck || !(await hereSince(app, spaceId)).status) return;
  const old = p.snapshot as Snapshot, last = (await lastSent(app, spaceId, at)).find(x => x.id !== p.id);
  const now = (await ticketsIn(app, spaceId, at)).tickets.filter(t => !t.ticket.final).map(t => factLine(app, t));
  const { text, snapshot } = await compose(app, spaceId, at, last, stillStands(old.says, now));
  if (snapshot.core === old.core) return;
  try {
    await channelOf(app, CHANNEL)!.edit!({ channel: CHANNEL, chatId: p.chatId, messageId: p.messageId! }, text);
    await setPost(app, p.id, { text, snapshot });
  } catch (e) { await setPost(app, p.id, { outcome: { ...p.outcome, stuck: (e as Error).message } }); }
}
