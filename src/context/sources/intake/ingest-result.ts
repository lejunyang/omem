import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { getRun } from "../../../kernel/agent/runs/read.ts";
import { runNotices } from "../../../kernel/asks/notify-outcome.ts";
import { classify } from "../../../kernel/modules/context-classes.ts";
import { type BatchResult, skip, type SkipReason } from "../../shared/batch-results.ts";
import { chatOfSource } from "./chat-copies.ts";

type Products = Record<"facts" | "items" | "alerts", string[][]>;

/** 这次运行留下的每一样东西引用了哪些材料行，一样一组。同一件事项的几次变化算一样，工作线这类分出去的不算。 */
async function products(app: App, runId: string): Promise<Products> {
  const refs = (text: string) => json<string[]>(text, []);
  const facts = (await all<{ refs: string }>(app.db, `select source_refs refs from memories where run_id=?
    union all select refs from source_findings where run_id=?
    union all select refs from distill_nominations where run_id=?`, runId, runId, runId)).map(r => refs(r.refs));
  const items = new Map<string, string[]>();
  for (const e of await all<{ id: string; kind: string; refs: string }>(app.db, `select i.id, i.kind, e.refs from (
    select item_id, source_refs refs from item_events where run_id=?
    union all select item_id, refs from item_changes where run_id=?
    union all select item_id, source_refs refs from item_update_proposals where run_id=? and status='apply') e
    join items i on i.id=e.item_id`, runId, runId, runId))
    if (!classify("items", e).length) items.set(e.id, [...items.get(e.id) ?? [], ...refs(e.refs)]);
  const alerts = await seqMap(await runNotices(app, { by: "id", runId }), async n =>
    json<{ sourceRefs?: string[] }>((await one<{ context: string }>(app.db, "select context from notifications where id=?", n.id))!.context, {}).sourceRefs ?? []);
  return { facts, items: [...items.values()], alerts };
}

/** 只补画像的批次仍按原来的规则计入连续读空。 */
export async function ingestKept(app: App, runId: string): Promise<boolean> {
  return Object.values(await products(app, runId)).some(p => p.length > 0);
}

/** 抽查逐题看结果。同一条提醒既涉及本人，也算发了提醒。 */
export async function ingestResult(app: App, runId: string) {
  const left = await products(app, runId);
  const facts = left.facts.length > 0, alert = left.alerts.length > 0, item = left.items.length > 0;
  // 同一来源的变化可能并进旧记录。跟进收尾把本批交来的变化 id 记在运行里。
  const mine = alert || item || !!((await getRun(app, runId)).output.followChanges as string[] | undefined)?.length;
  // 合并引用时画像保留最初的 run_id，这次更新记在成功写入的工具事件里。
  const profile = !!await one(app.db, "select 1 from profile_facts where run_id=? limit 1", runId)
    || (await all<{ data: string }>(app.db, "select data from run_events where run_id=? and type='tool-write'", runId))
      .some(e => JSON.parse(e.data).name === "update_profile");
  return { mine, facts, alert, profile };
}

/** Sources a call's arguments name: `src:` citations, ids given as they are, and the chats of chat sources (`chat:<id>`, chat_id). */
export async function namedSources(app: App, args: unknown, ids: string[], byChatId: boolean) {
  const chats = new Map<string, string>();
  for (const r of await all<{ id: string; chat: string | null }>(app.db,
    `select id, json_extract(meta, '$.chatId') chat from sources where kind = 'chat' and id in (${ids.map(() => "?").join(",")})`, ...ids)) {
    const chat = r.chat ?? (byChatId && await chatOfSource(app, r.id));
    if (chat) chats.set(chat, r.id);
  }
  const out = new Set<string>();
  const visit = (v: unknown) => {
    if (typeof v === "string") {
      for (const m of v.matchAll(/src:([A-Za-z0-9_-]+)/g)) out.add(m[1]);
      if (ids.includes(v)) out.add(v);
      for (const [chat, id] of chats) if (v.includes(chat)) out.add(id);
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === "object") Object.values(v).forEach(visit);
  };
  visit(args);
  return [...out].filter((id) => ids.includes(id));
}

type Lines = { sourceId: string; from: number; to: number };

/**
 * 这次运行打开过哪几份、读到第几行：用 read_source 读到了这次要读的行才算。没读、但写入时指名了它的（画像、标注、关注级别都算），
 * 当作整份看过。检索和扫描只给出命中的片段，光凭它们不算打开。
 */
export async function openedSources(app: App, runId: string, reading: Lines[]): Promise<Map<string, number>> {
  const out = new Map<string, number>(), named = new Set<string>(), ids = reading.map(r => r.sourceId);
  if (!ids.length) return out;
  for (const e of await all<{ type: string; data: string }>(app.db,
    "select type, data from run_events where run_id=? and type in ('source-read','tool-write') order by seq", runId)) {
    const d = JSON.parse(e.data);
    if (e.type === "tool-write") for (const id of await namedSources(app, d.args, ids, true)) named.add(id);
    else for (const { sourceId, from, to } of reading) {
      // 空材料读回来的行尾比行首小。
      const last = Math.max(d.from, d.to);
      if (sourceId === d.source && d.from <= to && last >= from) out.set(sourceId, Math.max(last, out.get(sourceId) ?? 0));
    }
  }
  for (const id of named) if (!out.has(id)) out.set(id, Infinity);
  return out;
}

/**
 * 打开过的几份里哪些留下了东西：引用了谁就算谁的。指不回其中任何一份的，算给打开过的每一份，`spread` 为 false 时不算。
 * 引用的是这次运行重启前已经记过结果的那几份时，也不再算给别的。
 */
export async function keptSources(app: App, runId: string, opened: string[], spread = true) {
  const kept = new Set<string>();
  const before = new Set((await all<{ target: string }>(app.db, "select target from batch_results where task=? and run_id=? and result='wrote'", INGEST_RESULTS, runId)).map(r => r.target));
  for (const refs of Object.values(await products(app, runId)).flat()) {
    const cited = refs.flatMap(r => /^src:([\w-]+)/.exec(r)?.[1] ?? []), ids = cited.filter(id => opened.includes(id));
    for (const id of ids.length || !spread || cited.some(id => before.has(id)) ? ids : opened) kept.add(id);
  }
  return kept;
}

// ------------------------------------------------------------------ 逐份记的结果

/** 新材料精读在 batch_results 里的 task，一份材料一行。 */
export const INGEST_RESULTS = "ingest";
/** 没交给 Agent 细读的原因，数据页和材料详情共用。 */
export const INGEST_SKIPPED = {
  judged: "先粗看过，没有要留的",
  copy: "同一个群或文档的另一份在读，不重复读",
  moved: "归到了别的空间，由那边读",
  judging: "先判断归到哪个空间，判断完再读",
  merged: "并进了等着的下一批，还没读",
} satisfies Partial<Record<SkipReason, string>>;
type NotRead = keyof typeof INGEST_SKIPPED;

/** 读的是哪几行。聊天往后加行不算变；文档另带版本，改过就是新的一份。 */
export const linesOf = ({ from, to }: Pick<Lines, "from" | "to">, version = "") => `L${from}-L${to}${version && `@${version}`}`;
export function parseLines(text: string) {
  const [, from, to, version] = /^L(\d+)-L(\d+)(?:@(.*))?$/.exec(text) ?? [];
  return from === undefined ? null : { from: Number(from), to: Number(to), version };
}

/**
 * 这次没交给 Agent 读的几份，各留一行原因，粗看过的带上看的是哪几行。别的运行正在读的、没轮到过的并进下一批时不改，
 * 次数接着算；已经归到别的空间、那边记过的也不改。
 */
export async function noteNotRead(app: App, run: { id: string; spaceId: string | null }, ids: string[], why: NotRead, looked: Lines[] = []) {
  for (const id of ids) {
    const s = await one<{ space_id: string; result: string | null; run_id: string | null; at_space: string | null }>(app.db,
      "select s.space_id, b.result, b.run_id, b.space_id at_space from sources s left join batch_results b on b.task=? and b.target=s.id where s.id=?", INGEST_RESULTS, id);
    if (!s || (why === "merged" && (s.result === "reading" && s.run_id !== run.id || s.result === "missed")) || (s.space_id !== run.spaceId && s.at_space === s.space_id)) continue;
    const lines = looked.find(r => r.sourceId === id);
    await skip(app, { kind: INGEST_RESULTS, spaceId: run.spaceId!, runId: run.id }, { id, version: lines ? linesOf(lines) : "" }, why);
  }
}

const RESULT: Partial<Record<BatchResult, string>> = {
  wrote: "记下了东西",
  nothing: "看过，没什么可记",
  missed: "那一批没轮到它，下一批先读",
  "gave-up": "连着三批没轮到，先放下，有新内容再读",
};
const UNFINISHED: Record<string, string> = { queued: "正在读", running: "正在读", cancelled: "读到一半取消了", failed: "没读成，那次运行出错了" };

/** 材料详情里的一句话：最近一次精读对这一份的结果和原因，聊天带上是哪几行。 */
export async function lastIngest(app: App, sourceId: string) {
  const r = await one<{ version: string; result: BatchResult | ""; skipped: NotRead | ""; run_id: string; at: string; status: string }>(app.db,
    "select b.version, b.result, b.skipped, b.run_id, b.at, r.status from batch_results b join runs r on r.id=b.run_id where b.task=? and b.target=?", INGEST_RESULTS, sourceId);
  if (!r) return;
  const lines = parseLines(r.version);
  return { at: r.at, runId: r.run_id, text: r.skipped ? INGEST_SKIPPED[r.skipped] : RESULT[r.result as BatchResult] ?? UNFINISHED[r.status],
    ...(lines && !lines.version && { lines: [lines.from, lines.to] }) };
}
