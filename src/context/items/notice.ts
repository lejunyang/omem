import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { chatMessagesOf, type NoticeFeedback, type NotifyNeed, type NotifyOption } from "../../kernel/asks/notify.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";

/**
 * What a background run hands in when it tells the owner about an item (docs/v2/context/item-maintenance.md
 * “事项通知”): the host checks the shape here, before anything is stored or pushed. The agent says
 * what it is (`need`), what the owner is to do (`ask`), what it already looked up and did (`did`) and
 * which next steps the owner can press (`options`); the host decides whether that pings and draws the card.
 */

/**
 * The roles that decide by themselves to tell the owner about an item: they hand in the structure.
 * Others (the assistant in a conversation, a rule's agent, a plugin) may, and are taken as before when they do not.
 */
export const STRUCTURED_KINDS = new Set(["ingest", "heartbeat", "dream", "curate", "brief", "item-settle"]);

export type NoticeInput = { title: string; body: string; need?: NotifyNeed; ask?: string; did?: string; options?: NotifyOption[] };

/** A link whose words are a number (`[1](src:…)`, `[(2)](…)`) or a footnote mark (`[1]`): the reader cannot tell what it cites. */
const NUMBERED = /\[\s*[(（]?\s*\d{1,3}\s*[)）]?\s*\]\((?:src|mem|msg|wiki|run|https?):|\[\d{1,2}\](?!\()/;
/** A link of any kind, and words that only announce citations. */
const LINK = /!?\[[^\]\n]*\]\([^)\s]*\)|(?<![\w/:.#-])(?:src|mem|msg):[A-Za-z0-9_-]{6,}(?:#L\d+(?:-L?\d+)?)?/g;
const CITE_WORDS = /依据|来源|原话|出处|参考|引用|链接|见|详见|原文|证据/g;

/** Why the text's citations do not read well, or null. Citations sit after the sentence they support, named. */
export function citationProblem(text: string): string | null {
  if (NUMBERED.test(text)) return "引用的链接文字要写成有意义的名字（谁在哪说的、哪份文档、哪次查询），不要用 [1]、(2) 这样的数字";
  if (/原话[:：]\s*\S/.test(text)) return "不要在末尾用“原话：”贴原文：把引用贴在它支撑的那句话后面，链接文字写谁在哪说的";
  const paras = text.trim().split(/\n\s*\n/);
  if (paras.length > 1) {
    const last = paras[paras.length - 1];
    const rest = last.replace(LINK, "").replace(CITE_WORDS, "").replace(/[\s\p{P}\p{S}]/gu, "");
    if (new RegExp(LINK.source).test(last) && !rest) return "引用不要集中放在末尾：贴在它支撑的那句话后面";
  }
  return null;
}

/**
 * Check a notification about an item before it is made. `background`: from a run nobody waits on;
 * `structured`: from one of STRUCTURED_KINDS, which must say what it is. Throws with what to fix.
 */
export function checkItemNotice(a: NoticeInput, opts: { background: boolean; structured: boolean }) {
  if (opts.structured && !a.need)
    throw new HttpError(400, "事项通知要写 need：decide（要本人定）/ act（要本人亲自做）/ result（你替他办完了，告诉结果）/ fyi（只是让他知道，不推送）。说不出要他做什么的，用 fyi 或不发");
  if (!a.need) return;
  if ((a.need === "decide" || a.need === "act") && !a.ask?.trim()) throw new HttpError(400, `need=${a.need} 要写 ask：一句话，本人要做什么`);
  if (a.need === "decide" && !a.options?.length) throw new HttpError(400, "need=decide 要给 options：本人会选的一到四个下一步，label 是按钮上的动作本身（“照这个回复小王”），then 写他点了以后你接着做什么");
  if (opts.background && a.need !== "fyi" && !a.did?.trim())
    throw new HttpError(400, "后台发的事项通知要写 did：你已经查了什么、做了什么。写不出来说明还没查：先用你的工具查清楚、能办的办掉，再决定要不要告诉本人");
  if (a.ask && /\n|\]\(|\b(?:src|mem|msg):/.test(a.ask.trim())) throw new HttpError(400, "ask 是一句话：不换行，不带引用和链接");
  for (const o of a.options ?? []) {
    if (!o.label.trim()) throw new HttpError(400, "options 的 label 不能为空");
    if (/^(已处理|忽略|好的|知道了|收到|确认)$/.test(o.label.trim())) throw new HttpError(400, `选项「${o.label}」不是一个下一步：按钮写动作本身（“照这个回复小王”“让助手去申请权限”），不用写“已处理/忽略”，卡片上有反馈`);
  }
  const problem = citationProblem(`${a.body}\n\n${a.did ?? ""}`.trim());
  if (problem) throw new HttpError(400, `${problem}。改好再发。`);
}

/**
 * Another path already working on this item or on the chat messages the notification cites: a 有人找你
 * handling (or its triage) still to come or under way, or a 持续跟进 round open on the item. That path
 * tells the owner; this one writes what it read onto the item, where the other picks it up. Null: no one.
 * `userId`: whom the notification is for; someone looking for another person tells only that person.
 */
export async function busyElsewhere(app: App, userId: string, runId: string | null | undefined, itemId: string | undefined, refs: string[]): Promise<string | null> {
  if (itemId) {
    const s = await one<{ title: string }>(app.db, "select title from situation_instances where item_id = ? and status = 'active'", itemId);
    if (s) return `持续跟进「${truncate(s.title, 40)}」正开着一回在跟这件事`;
  }
  const keys = [...(itemId ? [["item", itemId]] : []), ...(await chatMessagesOf(app, refs)).map((m) => ["message", m])] as [string, string][];
  if (!keys.length) return null;
  const where = keys.map(() => "(s.kind = ? and s.key = ?)").join(" or ");
  const r = await one<{ id: string; kind: string }>(app.db,
    `select r.id, r.kind from runs r join run_scope s on s.run_id = r.id
      where (${where}) and r.id != ? and coalesce(r.user_id, ?) = ? and r.status in ('queued','running')
        and (r.kind = 'mention' or (r.kind = 'agent' and json_extract(r.input, '$.mention') is not null))
      limit 1`,
    ...keys.flat(), runId ?? "", (await hostAccount(app)).userId, userId);
  if (r) return `“有人找你”${r.kind === "mention" ? "正在分诊" : "正在处理"}这件事（运行 ${r.id}）`;
  // A queued run has no scope rows yet: its input names the messages.
  const ids = keys.filter(([k]) => k === "message").map(([, v]) => v);
  if (ids.length) {
    const q = (await all<{ id: string }>(app.db, `select r.id from runs r where r.status = 'queued' and r.kind = 'mention' and r.id != ? and coalesce(r.user_id, ?) = ?
      and exists (select 1 from json_each(r.input, '$.messageIds') j where j.value in (${ids.map(() => "?").join(",")})) limit 1`, runId ?? "", (await hostAccount(app)).userId, userId, ...ids))[0];
    if (q) return `“有人找你”正在分诊这件事（运行 ${q.id}）`;
  }
  return null;
}

/** The feedback list on the card, in its order; `said` is what the card answers back: what it changes. */
export const FEEDBACK: { value: NoticeFeedback; text: string; said: string; plain?: boolean }[] = [
  { value: "useful", text: "有用", said: "记下了：这类提醒有用，照常提醒你。", plain: true },
  { value: "known", text: "我已经知道了", said: "记下了：以后先看你是不是已经知道了，知道的不再推。", plain: true },
  { value: "mute", text: "这类不用提醒", said: "以后这类不再推给你（记成一条免提醒规则，在网页的通知页能删）。", plain: true },
  { value: "wrong", text: "结论不对", said: "记下了：这条的结论不对，记在这件事的时间线上，助手下次看这件事时会看到。哪里不对可以在和助手的对话里说。", plain: true },
  { value: "done", text: "这件事办完了", said: "这件事已标成办完了，不再跟。" },
  { value: "drop", text: "不用再跟这件事", said: "这件事不再跟了。" },
];
