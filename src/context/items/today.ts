import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";
import { situationToday, answerSituationToday, markSituationToday } from "../../loops/situations/teaching.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, truncate, webLink, zonedParts } from "../../core/util.ts";
import { listUsers, OWNER } from "../../core/users.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { channelDirectId } from "../../kernel/identity/channel-ids/channel-points.ts";
import { assistOn, todayAtFor } from "../../kernel/identity/member-assist.ts";
import { answerAsk, cancelAsk, createAsk, getAsk, registerAskHandler, reviseAsk, type Ask } from "../../kernel/asks/asks.ts";
import { applyProposal, rejectProposal } from "../profiles/proposals/apply.ts";
import { defineMetric, getMetric } from "../metrics/metrics.ts";
import type { UiField } from "../../kernel/asks/ui-blocks.ts";
import { decideCandidate } from "./work/auto.ts";
import { digestFor, isLineEnded, keepItem, markDigestSent } from "./changes/expiry.ts";
import { LINE_END_CHOICES } from "./changes/lifecycle.ts";
import { decideNext, decideProposal, lineNextDue, markNextShown, needsOwner, newNextSteps, nextAsk, nextPreviews, nextReview, NEXT_CHOICES, openLines, type Proposal } from "./work/lines.ts";
import { pendingProfileProposals } from "./pending.ts";
import { getItem, isClosed, UTC } from "./store.ts";
import { tentativeAmong } from "./tentative.ts";
import { todayMinute, todayOn } from "./today-time.ts";
import { assignedForToday } from "./members/assigned-sweep.ts";
import { progressQuestions } from "./members/team-line-results.ts";
import { descendantIds, rootOf } from "./tree.ts";
import { personStagesFor } from "../../loops/flows/people.ts";

/**
 * 今天 (docs/v2/next.md “节奏”): one card in the morning, and only what the owner has to know or decide
 * today — a sentence and an action each, read on a phone without scrolling. No model; the host puts it
 * together:
 *
 * 1. 要你定的: the steps that wait for the owner's word (lines.ts newNextSteps: a step that needs approval
 *    carries its question, `nextAsk`; the rest the assistant starts by itself and they are not here), the
 *    line-end questions asked at night (lifecycle.ts, held by today-time.ts), and what a finished item
 *    taught (situations/teaching.ts, on one card only). Each is one field.
 * 2. 等你做的: steps that are the owner's own to do, found in what changed on an item (loops/flows/takeover.ts),
 *    each on one card; 问你进度的: a shared line's question to someone who is not asked in the group;
 *    快到期: the owner's own items due within three days, a line.
 * 3. 我在跟的: the lines whose “截至今天” changed since the last card, a sentence each, with what the
 *    assistant did on them by itself. A line with nothing new is not listed; a line the assistant put
 *    together (items/tentative.ts) only comes up through a step under 1. Then the shared lines they follow
 *    and someone else keeps, by what the line says is theirs, when that changed (items/people.ts).
 * 4. One closing line: what closed by itself (a record, with the page that undoes it), how many changes
 *    the reviews proposed since the last card or are about to lapse (a link, nothing to pick; on other
 *    days they are not mentioned), the week's report on a Friday, and the work page for everything else.
 *
 * What it no longer carries, because the assistant handles each by default and leaves a trace instead of
 * asking: the count of everything pending, lines to make (they are made, lines.ts proposeLines), items
 * it follows by itself (items/auto.ts), items about to expire (items/expiry.ts), proposed metrics
 * (data/metrics.ts), the replay's suggestions one by one, held notifications.
 *
 * The brief (jobs.ts `brief`, src/loops/supervise/roles/brief.md), when it runs, is the card's first paragraph: written before
 * the card it waits on the kv; written after, it goes into the same card (attachBrief).
 *
 * No card when there is nothing under 1–3 and no brief. Each answered field goes to what its own card
 * did with it (decideNext, the line-end question's answer, the 持续跟进 proposal's); one decided elsewhere
 * meanwhile is skipped. `settle` still understands the fields of a card sent before this layout.
 */

const DAY = 86_400_000;
const WEEKDAYS = "日一二三四五六";
/** At most this many of each on the card; the rest are on the work page. */
export const TODAY_MAX = { decide: 6, ends: 2, teach: 2, due: 4, lines: 5, handed: 4 } as const;
/** The brief's paragraph on the card, at most (the role writes two or three sentences). */
const BRIEF_MAX = 500;

const kv = async (app: App, key: string) => (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value ?? null;
const setKv = (app: App, key: string, value: string) => run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, value);

/** “今天 · 11 月 21 日（周五）”. */
export function todayTitle(app: App, at = new Date()) {
  const p = zonedParts(at, app.config.timezone);
  return `今天 · ${p.month} 月 ${p.day} 日（周${WEEKDAYS[p.weekday] ?? ""}）`;
}
const md = (app: App, iso: string) => { const p = zonedParts(iso, app.config.timezone); return `${p.month} 月 ${p.day} 日`; };
const link = (app: App, text: string, path: string) => `[${text.replace(/[\[\]]/g, "")}](${webLink(app, path)})`;
/**
 * Text that goes on the card cut to a length: references come off first (`[文字](src:…)` keeps its words,
 * a bare `src:` / `msg:` / `mem:` id goes), so a cut never leaves half a reference or a raw id to read.
 */
export const cardLine = (s: string, n: number) => truncate(
  s.replace(/\[([^\]]*)\]\((?:src|msg|mem|run|item|ask):[^)]*\)/g, "$1").replace(/(?:src|msg|mem):[A-Za-z0-9_.:\-]+(?:#L\d+(?:-L?\d+)?)?/g, "")
    .replace(/[（(][\s，,、；;]*[)）]/g, "").replace(/\s+/g, " ").replace(/\s+([，。；、：）])/g, "$1").trim(), n);

type Built = { question: string; fields: UiField[]; context: Record<string, unknown> };

/** What waits for the owner's word: steps, lines that look finished, what a finished item taught. */
async function decidePart(app: App, userId: string, fields: UiField[]) {
  const ctx: Record<string, unknown> = {};
  const where = new Map<string, string>();
  // Steps: the ones that carry a question first.
  // Next steps are a line's (items/work/lines.ts): none while lines are off.
  const steps = (contextActive("lines") ? await newNextSteps(app, userId) : []).sort((a, b) => Number(needsOwner(b)) - Number(needsOwner(a)));
  const offered = steps.slice(0, TODAY_MAX.decide);
  for (const n of offered) {
    const root = await rootOf(app, n.item_id);
    const title = root === n.item_id ? n.title : (await getItem(app, root)).title;
    where.set(root, title);
    fields.push({ id: `n_${n.id}`, type: "choice", label: `「${cardLine(title, 20)}」${cardLine(nextAsk(n), 90)}`, required: false, options: [...NEXT_CHOICES] });
  }
  ctx.next = offered.map((n) => n.id);
  const preview = await nextPreviews(app, offered);
  if (preview.details) ctx.reviews = preview.reviews;

  // Line-end questions asked at night (today-time.ts holdForToday); none while the lines module is off.
  const ends = !contextActive("lines") ? [] : await all<{ id: string; lineId: string | null }>(app.db, `select id, json_extract(context, '$.lineId') lineId from asks where status = 'pending' and user_id = ? and json_extract(context, '$.handler') = 'line-end'
    and json_extract(context, '$.forToday') = 1 and json_extract(context, '$.sentAt') is null order by created_at limit ?`, userId, TODAY_MAX.ends);
  for (const e of ends) {
    const t = (await one<{ title: string }>(app.db, "select title from items where id = ?", e.lineId ?? ""))?.title ?? "这条线";
    if (e.lineId) where.set(e.lineId, t);
    fields.push({ id: `e_${e.id}`, type: "choice", label: `「${cardLine(t, 20)}」看起来做完了，结束这条线吗`, required: false, options: [...LINE_END_CHOICES] });
  }
  if (ends.length) ctx.ends = ends.map((e) => e.id);

  // What a finished item taught: asked on one card only.
  const teach = await situationToday(app, userId, TODAY_MAX.teach);
  fields.push(...teach.fields.map((f) => ({ ...f, label: cardLine(f.label ?? "", 160) })));
  ctx.situations = teach.ids;

  const n = fields.length;
  if (!n) return { text: "", ctx, more: 0 };
  const links = [...where].slice(0, 4).map(([id, t]) => link(app, cardLine(t, 16), `#/work/${id}`));
  return {
    text: `**要你定的（${n}）**：${PICK}${links.length ? `来龙去脉在 ${links.join("、")}。` : ""}${preview.details}`,
    ctx, more: steps.length - offered.length,
  };
}

/**
 * Steps that are the owner's own to do, found in what changed on an item the assistant follows
 * (loops/flows/takeover.ts ownerStep: no card of their own, they come here). Each once, on the first card after
 * it was made; after that it waits on the work page.
 */
async function ownStepsPart(app: App, userId: string, since: string) {
  const rows = await all<{ id: string; question: string; title: string | null }>(app.db, `select a.id, a.question, i.title from asks a left join items i on i.id = json_extract(a.context, '$.itemId')
    where a.status = 'pending' and a.user_id = ? and json_extract(a.context, '$.handler') = 'item-step' and (json_extract(a.context, '$.noCard') = 1 or json_extract(a.context, '$.afterReply') = 1) and a.created_at > ?
    order by a.created_at limit 4`, userId, since);
  if (!rows.length) return "";
  return [`**等你做的**`, ...rows.slice(0, 3).map((r) => `- ${link(app, cardLine(r.question.split("\n")[0], 60), `#/ui/${r.id}`)}${r.title ? `（${cardLine(r.title, 20)}）` : ""}`), rows.length > 3 ? "还有几步在工作页。" : ""].filter(Boolean).join("\n");
}

/**
 * 团队线问进度、团队跟踪推进时，不要在群里 @ 他的人（members/ask-people.ts）在这里看到问题：每个只在问出来后的第一张卡上列一次，
 * 之后在“需要你处理”里等他。
 */
async function askedPart(app: App, at: Date, userId: string, since: string) {
  const lines = contextActive("lines");
  const rows = (await progressQuestions(app, Date.parse(since) + 1, at.getTime() + 1, userId))
    .filter(q => q.status === "pending" && (q.context.teamLineId ? lines : q.context.nudge) && q.context.noCard && !q.context.group);
  if (!rows.length) return "";
  return [`**问你进度的**`, ...rows.map(r => `- ${link(app, cardLine(r.question, 60), `#/ui/${r.id}`)}`)].join("\n");
}

/**
 * Flow stages handed to this person by name (loops/flows/people.ts, `by: { person }` / `gate: { person }`) that wait
 * on them now. The owner's stages on his own items keep their own cards as before; only those on someone
 * else's item are listed for him.
 */
const HANDED_KIND = { do: "交给你做", start: "等你确认开始", check: "等你确认做完了" } as const;
async function handedPart(app: App, userId: string) {
  const rows = (await personStagesFor(app, userId, 12)).filter((s) => userId !== OWNER || s.itemOwner !== OWNER);
  if (!rows.length) return "";
  const shown = rows.slice(0, TODAY_MAX.handed);
  return [`**流程里交给你的**`,
    ...shown.map((s) => `- ${HANDED_KIND[s.kind]}：${link(app, cardLine(`${s.stageName}`, 24), `#/items/${encodeURIComponent(s.itemId)}/flow?stage=${encodeURIComponent(s.stageId)}`)}（${cardLine(s.itemTitle, 24)}）`),
    rows.length > shown.length ? `还有 ${rows.length - shown.length} 段在工作页。` : ""].filter(Boolean).join("\n");
}

/** The owner's own items due within three days (assigned from outside first), a line. */
async function duePart(app: App, at: Date, userId: string) {
  const until = new Date(at.getTime() + 3 * DAY).toISOString();
  const rows = [...(await assignedForToday(app, userId)).filter((i) => i.due_at <= until), ...await all<{ id: string; title: string; due_at: string }>(app.db,
    `select id, title, due_at from items where coalesce(user_id,'owner') = ? and status in ('open','waiting') and kind != 'line' and due_at is not null and ${UTC("due_at")} <= ?
      order by ${UTC("due_at")} limit 12`, userId, until)];
  const seen = new Set<string>();
  const list = rows.filter((r) => !seen.has(r.id) && seen.add(r.id));
  if (!list.length) return "";
  const shown = list.slice(0, TODAY_MAX.due);
  return `**快到期**：${shown.map((i) => `${link(app, cardLine(i.title, 24), `#/items/${i.id}`)}（${Date.parse(i.due_at) < at.getTime() ? "已过期" : md(app, i.due_at)}）`).join("、")}${list.length > shown.length ? ` 等 ${list.length} 件` : ""}`;
}

/** The lines whose state changed since the last card, a sentence each; "" while the lines module is off. */
async function linesPart(app: App, userId: string, since: string) {
  if (!contextActive("lines")) return "";
  const lines = await openLines(app, userId);
  const own = await tentativeAmong(app, lines.map((l) => l.id));
  const shown: string[] = [];
  let hidden = 0;
  for (const l of lines) {
    if (own.has(l.id)) continue;
    const line = await getItem(app, l.id);
    if (isClosed(line.status) || !line.now?.text || !(line.now.at > since)) continue;
    if (shown.length >= TODAY_MAX.lines) { hidden++; continue; }
    const did = (await one<{ n: number }>(app.db, `select count(*) n from item_events where item_id in (select value from json_each(?)) and at > ? and actor = 'agent' and text like '我自己开始做下一步%'`,
      JSON.stringify([l.id, ...await descendantIds(app, l.id)]), since))?.n ?? 0;
    shown.push(`- ${link(app, cardLine(line.title, 20), `#/work/${l.id}`)}${line.phase === "watching" ? "（观察中）" : ""}：${cardLine(line.now.text, 70)}${did ? `（我自己接着做了 ${did} 步）` : ""}`);
  }
  if (!shown.length) return "";
  return [`**我在跟的**`, ...shown, hidden ? `还有 ${hidden} 条线有新进展，在工作页。` : ""].filter(Boolean).join("\n");
}

/**
 * Shared lines this person follows and does not keep (items/people.ts): the line's word on what is theirs
 * (“和你有关的”), when it changed since the last card. Their own lines are under 我在跟的. "" while the lines module is off.
 */
async function sharedPart(app: App, userId: string, since: string) {
  if (!contextActive("lines")) return "";
  const rows = await all<{ id: string; title: string; part: string }>(app.db, `select i.id, i.title, p.part from item_people p join items i on i.id = p.item_id
    where p.user_id = ? and p.part is not null and p.part_at > ? and coalesce(i.user_id,'owner') <> ? and i.status not in ('done','cancelled','expired','candidate')
    order by p.part_at desc limit ?`, userId, since, userId, TODAY_MAX.lines + 1);
  if (!rows.length) return "";
  return [`**共同的线里和你有关的**`, ...rows.slice(0, TODAY_MAX.lines).map((r) => `- ${link(app, cardLine(r.title, 20), `#/work/${r.id}`)}：${cardLine(r.part, 70)}`),
    rows.length > TODAY_MAX.lines ? "还有几条在工作页。" : ""].filter(Boolean).join("\n");
}

/** One line for what needs no answer: what closed by itself, what the reviews proposed, where the rest is. */
async function tailPart(app: App, at: Date, userId: string, moreSteps: number, since: string) {
  const parts: string[] = [];
  const d = await digestFor(app, userId, at);
  if (d) {
    const ended = d.closed.filter(isLineEnded).length, expired = d.closed.filter((c) => c.status === "expired" && !isLineEnded(c)).length, handled = d.closed.length - ended - expired;
    const what = [handled ? `${handled} 件看起来已办的` : "", expired ? `${expired} 件没下文的` : "", ended ? `${ended} 条结束的线` : ""].filter(Boolean).join("、");
    parts.push(`我收掉了 ${what}，收错的在${link(app, "事项页", "#/items")}恢复`);
  }
  // What the reviews proposed: mentioned the day it is new, and again when it is about to lapse; not every morning.
  let replayRan = false;
  const profiles = await pendingProfileProposals(app, userId);
  let fresh = profiles.filter((p) => p.at > since).length;
  const lapsing = profiles.filter((p) => p.noticedAt && !(p.at > since)).length;
  if (userId === OWNER) {
    const { replayDigest } = await import("../../loops/improve/replay.ts");
    const r = await replayDigest(app, await kv(app, "replay_digest_at") ?? new Date(at.getTime() - DAY).toISOString());
    replayRan = !!r;
    fresh += r?.effects.length ?? 0;
  }
  const said = [fresh ? `复盘新提了 ${fresh} 条改动` : "", lapsing ? `${fresh ? "另有" : "复盘提的改动有"} ${lapsing} 条快过期` : ""].filter(Boolean).join("，");
  if (said) parts.push(`${said}，${link(app, "有空再看", "#/evolution")}`);
  if (userId === OWNER && zonedParts(at, app.config.timezone).weekday === 5) {
    const { weeklyReportFile } = await import("../../loops/supervise/weekly-report.ts");
    const f = await weeklyReportFile(app, at);
    if (f) parts.push(`本周的${link(app, "周报", `#/sources/${encodeURIComponent(f.id)}`)}写好了`);
  }
  parts.push(`${moreSteps > 0 ? `还有 ${moreSteps} 步等你定，和` : ""}其余的都在${link(app, "工作页", "#/work")}`);
  return { text: `${parts.join("；")}。`, digest: !!d, replayRan };
}

/** The brief written for this day (attachBrief), or "". */
async function briefPart(app: App, at: Date) {
  const b = await kv(app, "today_brief");
  if (!b) return "";
  try {
    const v = JSON.parse(b) as { day?: string; text?: string };
    return v.day === zonedParts(at, app.config.timezone).date ? (v.text ?? "").trim() : "";
  } catch { return ""; }
}

/** The brief kept to the card's length, cut between sentences so no link is left half. */
function briefCut(text: string) {
  const t = text.trim();
  if (t.length <= BRIEF_MAX) return t;
  let out = "";
  for (const part of t.split(/(?<=[。！？!?\n])/)) {
    if (out.length + part.length > BRIEF_MAX) break;
    out += part;
  }
  return out.trim() || cardLine(t, BRIEF_MAX);
}

/**
 * The card's text and fields for a person (the owner), or null when there is nothing to say: no card for a
 * morning without anything to decide, anything due, any line that moved or a brief. Reads only:
 * `markToday` records what it offered.
 */
export async function buildToday(app: App, at = new Date(), userId: string): Promise<Built | null> {
  const fields: UiField[] = [];
  const since = await kv(app, `today_card_at:${userId}`) ?? new Date(at.getTime() - DAY).toISOString();
  const decide = await decidePart(app, userId, fields);
  const own = await ownStepsPart(app, userId, since);
  const asked = await askedPart(app, at, userId, since);
  const handed = await handedPart(app, userId);
  const due = await duePart(app, at, userId);
  const lines = await linesPart(app, userId, since);
  const shared = await sharedPart(app, userId, since);
  const brief = userId === OWNER ? await briefPart(app, at) : "";
  if (!brief && !decide.text && !own && !asked && !handed && !due && !lines && !shared) return null;
  const tail = await tailPart(app, at, userId, decide.more, since);
  return {
    question: [`**${todayTitle(app, at)}**`, brief, decide.text, own, asked, handed, due, lines, shared, tail.text].filter(Boolean).join("\n\n"),
    fields,
    context: { handler: "today", day: zonedParts(at, app.config.timezone).date, ...decide.ctx, ...(tail.digest ? { digest: true } : {}), replayRan: tail.replayRan, ...(brief ? { brief: true } : {}) },
  };
}

const PICK = "在下面选，可以只选一部分，没选的我先不动。";

/** The card as text for the work page (no form there): what is to be decided is listed instead of “在下面选”. */
export function todayText(built: Built) {
  return built.question.replace(PICK, built.fields.length ? `在工作页的“需要你处理”和各条线上定：\n${built.fields.map((f) => `- ${f.label}`).join("\n")}\n\n` : "").replace(/\n\n\n+/g, "\n\n");
}

/** The brief as the card's first paragraph: after the title line. */
function withBrief(question: string, brief: string) {
  const at = question.indexOf("\n\n");
  return at < 0 ? `${question}\n\n${brief}` : `${question.slice(0, at)}\n\n${brief}${question.slice(at)}`;
}

/**
 * The brief run's text, for this morning's card (jobs.ts `brief` with 今天 on). Before the card: kept
 * for it (`held`). After it: into the same card while it waits (`revised`), or a card of its own when
 * there was nothing else to say today (`sent`). `late`: the card was answered already; the caller sends
 * the brief as it did before 今天.
 */
export async function attachBrief(app: App, text: string, at = new Date()): Promise<"held" | "revised" | "sent" | "late"> {
  const body = briefCut(text);
  if (!body) return "held";
  const day = zonedParts(at, app.config.timezone).date;
  await setKv(app, "today_brief", JSON.stringify({ day, text: body }));
  if (await kv(app, "today_card_day") !== day) return "held";
  const card = await one<{ id: string; status: string; question: string; brief: number | null }>(app.db,
    `select id, status, question, json_extract(context, '$.brief') brief from asks where user_id = ? and json_extract(context, '$.handler') = 'today'
       and json_extract(context, '$.day') = ? order by created_at desc limit 1`, OWNER, day);
  if (card?.status === "pending") {
    if (!card.brief) {
      await run(app.db, "update asks set context = json_set(context, '$.brief', 1) where id = ?", card.id);
      await reviseAsk(app, card.id, withBrief(card.question, body));
    }
    return "revised";
  }
  if (card) return "late";
  return (await sendToday(app, at, OWNER)) ? "sent" : "late";
}

/** What a sent card offered counts as offered: the next card starts after it. */
async function markToday(app: App, built: Built, askId: string, at: Date, userId: string) {
  await markNextShown(app, at, userId);
  await setKv(app, `today_card_at:${userId}`, at.toISOString());
  if (built.context.digest) await markDigestSent(app, userId, at);
  if (built.context.replayRan) await setKv(app, "replay_digest_at", at.toISOString());
  await markSituationToday(app, (built.context.situations as string[] | undefined) ?? []);
  // The night's line-end questions are answered here; unanswered, they stay on the web, not sent later.
  for (const id of (built.context.ends as string[] | undefined) ?? [])
    await run(app.db, "update asks set context = json_set(json_remove(context, '$.deferredUntil'), '$.inToday', ?) where id = ?", askId, id);
}

/**
 * Heartbeat: once a day at `notify.today.at`, the owner's card (one ask, `today`). Null when off, not
 * time yet, sent today already (kept by date, so a restart or another heartbeat does not send it again),
 * or nothing to say. In quiet hours the Feishu outlet holds it until they end (lark-asks.ts).
 */
export async function todayDue(app: App, at = new Date()): Promise<Ask | null> {
  if (!todayOn(app)) return null;
  const local = zonedParts(at, app.config.timezone);
  if (local.hour * 60 + local.minute < todayMinute(app) || await kv(app, "today_card_day") === local.date) return null;
  await setKv(app, "today_card_day", local.date);
  return sendToday(app, at, OWNER);
}

/**
 * Heartbeat: 今天 at its time when on, else the next-step card of its own (lines.ts lineNextDue), as before; then the members' own cards.
 * None while the items module is off (src/context/items/module.ts).
 */
export async function morningDue(app: App, at = new Date()) {
  if (!contextActive("items")) return null;
  const own = todayOn(app) ? await todayDue(app, at) : await lineNextDue(app, at, (await hostAccount(app)).userId);
  await memberTodayDue(app, at);
  return own;
}

const minuteOf = (hhmm: string) => { const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm); return m ? Number(m[1]) * 60 + Number(m[2]) : 9 * 60 + 30; };

/**
 * Heartbeat: each member's own card (docs/v2/context/team-work.md 第 1 节) when the owner gives it to them and they
 * keep it (`today` in core/member-assist.ts), at their time, once a day, to their private chat with the bot.
 * Their steps that wait for their word, their own steps to do, what is due, their lines that moved; no brief,
 * no reviews. Not bound to Feishu: nothing is sent, the work page reads it (GET /api/work/today).
 */
export async function memberTodayDue(app: App, at = new Date()): Promise<Ask[]> {
  const local = zonedParts(at, app.config.timezone);
  const minute = local.hour * 60 + local.minute;
  const sent: Ask[] = [];
  for (const u of await listUsers(app)) {
    if (u.id === OWNER || u.role === "owner" || u.kind !== "person" || u.disabledAt || u.status !== "active") continue;
    if (!await assistOn(app, u.id, "today") || !await channelDirectId(app, "lark", u.id)) continue;
    const dayKey = `today_card_day:${u.id}`;
    if (minute < minuteOf(todayAtFor(app, u.id)) || await kv(app, dayKey) === local.date) continue;
    await setKv(app, dayKey, local.date);
    try {
      const ask = await sendToday(app, at, u.id);
      if (ask) sent.push(ask);
    } catch (e) { console.warn(`[omem] 成员 ${u.id} 的“今天”没发出去：${(e as Error).message}`); }
  }
  return sent;
}

/** Put the card together and send it now (todayDue at its time; the demo data). */
export async function sendToday(app: App, at = new Date(), userId: string): Promise<Ask | null> {
  const built = await buildToday(app, at, userId);
  if (!built) return null;
  // Yesterday's card nobody answered gives way: what it offered is still on the work page.
  for (const old of await all<{ id: string }>(app.db, "select id from asks where status = 'pending' and user_id = ? and json_extract(context, '$.handler') = 'today'", userId))
    await cancelAsk(app, old.id, "换成了新的一张“今天”");
  const ask = await createAsk(app, {
    runId: null, conversationId: null, userId, allowText: false, question: built.question,
    // Nothing to choose: one button to put it away.
    options: built.fields.length ? [] : [{ label: "知道了" }],
    ui: built.fields.length ? { ...(!!built.context.reviews && { body: built.question }), fields: built.fields, submitLabel: "提交选了的" } : null, context: built.context,
  });
  await markToday(app, built, ask.id, at, userId);
  return ask;
}

/** What one card's answers did, in a line (shown on the answered card). The fields of a card sent before this layout (p_, c_, r_, k_, x_, a_, m_) are still understood. */
async function settle(app: App, ask: Ask, ctx: Record<string, unknown>) {
  const v = ask.value ?? {};
  const by = ask.answeredBy ?? ask.userId;
  const done: Record<string, number> = {};
  const count = (k: string) => (done[k] = (done[k] ?? 0) + 1);
  const pick = (id: string) => (typeof v[id] === "string" ? (v[id] as string) : "");
  const tryOne = async (what: string, f: () => unknown | Promise<unknown>) => {
    try { await f(); } catch (e) { console.warn(`[omem] 今天：${what}没办成：${(e as Error).message}`); }
  };
  for (const id of (ctx.situations as string[] | undefined) ?? []) await tryOne("持续跟进的提议", async () => { if (await answerSituationToday(app, id, pick(`sit_${id}`), by)) count("处理持续跟进的提议"); });
  for (const id of (ctx.next as string[] | undefined) ?? []) {
    const p = pick(`n_${id}`);
    if (!p) continue;
    const n = await one<{ status: string }>(app.db, "select status from item_next where id = ?", id);
    if (n?.status !== "open") continue; // Decided on the line's page meanwhile.
    await tryOne("下一步", async () => { await decideNext(app, id, p === NEXT_CHOICES[0] ? "doing" : "declined", by, "user", undefined, nextReview(ctx, id)); count(p === NEXT_CHOICES[0] ? "开始做" : "不用"); });
  }
  const props = ctx.proposals as { list: Proposal[]; lines: { id: string; label: string }[] } | undefined;
  for (const prop of props?.list ?? []) {
    const p = pick(`p_${prop.key}`);
    if (p) await tryOne("工作线提议", async () => { const r = await decideProposal(app, prop, p, props!.lines, ask.userId); if (r === "built") count("建了线"); else if (r === "merged") count("并进线"); });
  }
  for (const id of (ctx.candidates as string[] | undefined) ?? []) {
    const p = pick(`c_${id}`);
    if (!p || (await getItem(app, id)).status !== "candidate") continue;
    await tryOne("候选", async () => { await decideCandidate(app, id, p === "留下", ask.userId, "card"); count(p === "留下" ? "留下" : "不要"); });
  }
  for (const id of (ctx.reopen as string[] | undefined) ?? []) {
    if (pick(`r_${id}`) !== "恢复" || !isClosed((await getItem(app, id)).status)) continue;
    await tryOne("恢复", async () => { await keepItem(app, id, "user"); count("恢复"); });
  }
  for (const id of (ctx.keep as string[] | undefined) ?? []) {
    if (pick(`k_${id}`) !== "保留" || isClosed((await getItem(app, id)).status)) continue;
    await tryOne("保留", async () => { await keepItem(app, id, "user"); count("保留"); });
  }
  for (const id of (ctx.ends as string[] | undefined) ?? []) {
    const i = (LINE_END_CHOICES as readonly string[]).indexOf(pick(`e_${id}`));
    if (i < 0 || (await getAsk(app, id)).status !== "pending") continue;
    await tryOne("线要不要结束", async () => { await answerAsk(app, id, { choice: i, by }); count("答了线要不要结束"); });
  }
  if ((ctx.effects as string[] | undefined)?.length) {
    const { resolveEffect } = await import("../../loops/improve/replay.ts");
    for (const id of ctx.effects as string[]) {
      const p = pick(`x_${id}`);
      if (p) await tryOne("复盘建议", async () => { if ((await resolveEffect(app, id, p === "采纳" ? "adopt" : "ignore", by)).message !== "已经处理过了") count(p === "采纳" ? "采纳" : "忽略"); });
    }
  }
  for (const id of (ctx.profiles as string[] | undefined) ?? []) {
    const p = pick(`a_${id}`);
    // Taken up or put down on the profile's page meanwhile.
    if (!p || !await one(app.db, "select 1 from profile_proposals where id = ? and status = 'pending'", id)) continue;
    await tryOne("复盘提的改动", async () => { if (p === "采纳") await applyProposal(app, id, by); else await rejectProposal(app, id, by); count(p === "采纳" ? "采纳改动" : "不要改动"); });
  }
  for (const id of (ctx.metrics as string[] | undefined) ?? []) {
    const p = pick(`m_${id}`);
    const m = p ? await getMetric(app, id) : null;
    if (!m || m.status !== "proposed" || !await can(app, by, "metrics.edit", m.spaceId)) continue;
    await tryOne("指标", async () => { await defineMetric(app, { id: m.id, name: m.name, status: p === "留下" ? "active" : "dropped" }, { by: "owner", userId: by }); count(p === "留下" ? "留下指标" : "不要指标"); });
  }
  const said = Object.entries(done).map(([k, n]) => `${k} ${n}`).join("，");
  await run(app.db, "update asks set result = ? where id = ?", said ? `已处理：${said}` : "没有要改的", ask.id);
}

registerAskHandler("today", settle, (_app, ask, _ctx, by) => {
  if (by !== ask.userId) throw new HttpError(403, "只有本人能处理今天这张卡");
});
