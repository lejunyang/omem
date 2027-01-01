import { seqFilter, seqFlatMap, seqMap } from "../../core/seq.ts";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { mergedPage } from "../../core/spaces.ts";
import { OWNER, scopeFor, userName } from "../../core/users.ts";
import { CONVERSATION_TITLE_MAX, HttpError, json, localStamp, truncate } from "../../core/util.ts";
import { queryTerms, terms } from "../../context/search/tokenize.ts";
import { openKinds } from "../../context/search/rows/kinds.ts";
import { findByWords } from "../../context/search/rows/words.ts";
import { addressOf } from "../../context/shared/addresses/address.ts";
import { markdownLinks } from "../../context/shared/addresses/markdown.ts";
import { checkSlug, resolveSlug } from "../../context/wiki/store.ts";
import { asOfContent } from "../improve/replay-view.ts";
import { callList, callPreview } from "../../kernel/agent/run/run-calls.ts";
import { caseQuestions } from "../improve/evals/turns.ts";
import { loadSkillGroups, skillEnabled } from "../../context/skills/skill-groups.ts";
import { listSkills, skillUsable } from "../../kernel/agent/prompt/specs.ts";
import { createThread, findThread, messagesById } from "../../kernel/agent/session/threads.ts";
import { contextActive } from "../../kernel/modules/context-state.ts";

export type ConversationReview = { conversationId: string; runIds: string[] };
export type ReviewRange = { runId?: string; from?: string; to?: string };

type Turn = {
  id: string; spaceId: string; asOf: string; finishedAt: string; duration: number | null;
  messages: { id: string; asker: string; text: string }[]; answer: string; error: string | null;
};

async function reviewTurns(app: App, conversationId: string, ids?: string[]): Promise<Turn[]> {
  const rows = await all<{ id: string; input: string; output: string; space_id: string | null; user_id: string | null; started_at: string | null; finished_at: string | null; error: string | null }>(app.db,
    `select id, input, output, space_id, user_id, started_at, finished_at, error from runs
     where kind = 'ask' and status in ('done','failed') and json_extract(input,'$.conversationId') = ?
       ${ids ? "and id in (select value from json_each(?))" : ""} order by created_at, rowid`, conversationId, ...(ids ? [JSON.stringify(ids)] : []));
  const turns = await seqFlatMap(rows, async (r): Promise<Turn[]> => {
    const a = json<{ messageIds?: string[]; messageId?: string; [key: string]: unknown }>(r.input, {});
    if (a.coordinate || a.wake || a.handoff || a.consultOf !== undefined || a.silent || a.meeting) return [];
    const out = json<{ answer?: string; steered?: string[] }>(r.output, {});
    const ids = [...(a.messageIds ?? (a.messageId ? [a.messageId] : [])), ...(out.steered ?? [])];
    if (!ids.length) return [];
    const msgs = (await messagesById(app, conversationId, ids)).filter(m => m.role === "user");
    if (!msgs.length || msgs.some(m => typeof m.meta.speaker === "string" || m.meta.wake || m.meta.command || m.meta.agentReport || m.meta.codeResult)) return [];
    const answer = (typeof out.answer === "string" ? out.answer : undefined) ?? (await one<{ text: string }>(app.db,
      "select text from messages where conversation_id = ? and run_id = ? and role = 'assistant' order by created_at desc, rowid desc limit 1", conversationId, r.id))?.text ?? "";
    return [{ id: r.id, spaceId: r.space_id ?? "personal", asOf: msgs[0].createdAt, finishedAt: r.finished_at ?? msgs.at(-1)!.createdAt,
      duration: r.started_at && r.finished_at ? Math.max(0, Date.parse(r.finished_at) - Date.parse(r.started_at)) : null,
      messages: await seqMap(msgs, async m => ({ id: m.id, text: m.text, asker: typeof m.meta.asker === "string" ? m.meta.asker :
        await userName(app, typeof m.meta.userId === "string" ? m.meta.userId : r.user_id ?? OWNER) })), answer, error: r.error }];
  });
  return turns.sort((a, b) => a.asOf.localeCompare(b.asOf));
}

/** Same boundary intended for session evaluation: first question to the preceding answer, ignoring host turns. */
export async function conversationReviewSegment(app: App, conversationId: string, range: ReviewRange = {}) {
  const turns = await reviewTurns(app, conversationId);
  const anchor = range.runId ?? range.to ?? range.from ?? turns.at(-1)?.id;
  if (!anchor || !turns.some(t => t.id === anchor)) throw new HttpError(400, anchor ? "选中的运行不在这段对话里，或还没有完成问答。" : "这段对话还没有结束的问答。");
  // The same segment rule as collecting an evaluation case (evals/turns.ts): one place decides where a stretch of questions ends.
  const ids = (await caseQuestions(app, anchor, { from: range.from, to: range.to }, OWNER)).questions.map(q => q.run.id);
  if (!ids.includes(anchor)) throw new HttpError(400, "起止运行必须在同一段问答里，并包含选中的那一轮。");
  return turns.filter(t => ids.includes(t.id));
}

export async function startConversationReview(app: App, userId: string, conversationId: string, range: ReviewRange = {}) {
  if (userId !== OWNER) throw new HttpError(403, "只有本人可以复盘对话。");
  const original = await findThread(app, conversationId);
  if (!original || !(await scopeFor(app, userId, [original.spaceId]))?.length) throw new HttpError(404, "对话不存在。");
  const turns = await conversationReviewSegment(app, original.id, range);
  return createThread(app, { channel: "web", spaceId: "personal", userId: OWNER,
    title: truncate(`复盘：${original.title || "未命名对话"}`, CONVERSATION_TITLE_MAX),
    settings: { conversationReview: { conversationId: original.id, runIds: turns.map(t => t.id) } } });
}

const PROMPT_MAX = 24_000;
const compact = (text: string, max: number) => truncate(text.replace(/\s+/g, " ").trim(), max);
const argsOf = (v: unknown) => (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
const addMemoryRefs = (dst: Set<string>, text: string) => { for (const m of text.matchAll(/\bmem:([\w-]+)/g)) dst.add(m[1]); };
// 原答留下原路径。找漏读页时，已读页改名后的路径也要排除。
async function notePage(app: App, pages: Set<string>, excluded: Set<string>, spaceId: string, page: string, explicit?: string) {
  const path = page.replace(/^wiki:/, "");
  const sep = path.indexOf(path.includes(":") ? ":" : "/");
  const prefix = sep === -1 ? "" : path.slice(0, sep);
  const qualified = !explicit && prefix && !!await one(app.db, "select 1 from spaces where id = ?", prefix);
  const space = explicit || (qualified ? prefix : spaceId);
  let slug: string;
  try { slug = checkSlug(qualified ? path.slice(sep + 1) : path); } catch { return; }
  const id = `${space}/${slug}`;
  if (pages.has(id)) return;
  pages.add(id);
  excluded.add(id);
  const moved = await mergedPage(app, space, slug);
  const into = moved?.space ?? space, current = await resolveSlug(app, into, moved?.slug ?? slug);
  if (current) excluded.add(`${into}/${current}`);
}

async function turnEvidence(app: App, t: Turn) {
  const calls = await callList(app, t.id);
  const recalls = await all<{ id: string; via: string; used: number }>(app.db,
    "select memory_id id, via, max(used) used from memory_recalls where run_id = ? group by memory_id, via order by min(at), id", t.id);
  const events = (await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type in ('skills','status','permission','approval') order by seq", t.id))
    .map(e => json<{ top?: { name: string; suggested: boolean }[]; commandGate?: unknown; text?: string }>(e.data, {}));
  const suggested = new Set(events.flatMap(e => (e.top ?? []).filter(h => h.suggested).map(h => h.name)));
  const blocked = events.filter(e => e.text && (e.commandGate || /审批|拒绝|权限|拦截|未获准|denied|forbidden/i.test(e.text))).map(e => e.text!);
  const approvals = await all<{ question: string; status: string; answer: string | null; result: string | null; approved: number | null }>(app.db,
    "select question, status, answer, result, approved from asks where run_id = ? and kind = 'approval' order by created_at", t.id);
  for (const a of approvals) blocked.push([a.question, a.approved === 1 ? "已批准" : a.approved === 0 ? "未批准" : a.status === "pending" ? "待审批" : a.status === "cancelled" ? "已取消" : "", a.answer, a.result].filter(Boolean).join(" · "));
  const skills = new Set<string>(), pages = new Set<string>(), memories = new Set(recalls.map(r => r.id));
  const seenPages = new Set<string>();
  const page = (path: string, space?: string) => notePage(app, pages, seenPages, t.spaceId, path, space);
  addMemoryRefs(memories, t.answer);
  for (const { target, syntax, href } of markdownLinks(t.answer)) {
    if (target?.kind === "wiki") await page(target.path, target.space);
    else if (syntax === "wiki") await page(href.slice(5).split("#")[0]);
  }
  for (const c of calls) {
    if (c.isError || c.t !== "tool") continue;
    const a = argsOf(c.args);
    if (c.name === "read_skill" && typeof a.name === "string") skills.add(a.name);
    if (c.name === "read_page" && typeof a.page === "string") {
      const space = typeof a.space === "string" ? a.space : undefined;
      const from = typeof a.from_page === "string" ? a.from_page : undefined;
      if (from || a.page.startsWith("omem:") || /^\.\.?\//.test(a.page)) {
        const target = addressOf(a.page, from ? { space: space ?? t.spaceId, slug: from } : undefined);
        if (target?.kind === "wiki" && (!space || space === target.space)) await page(target.path, target.space);
      } else await page(a.page, space);
    }
    if (c.name === "read_source" && typeof a.source === "string") addMemoryRefs(memories, a.source);
  }
  let callLines = "";
  for (const [i, c] of calls.entries()) {
    callLines += `- ${callPreview(c, i)}\n`;
    if (callLines.length > PROMPT_MAX) break; // The turn will appear in the shorter directory instead.
  }
  return { callCount: calls.length, callLines, recalls, suggested, blocked, skills, pages, seenPages, memories };
}

/** Local search so the original conclusion is not sent to a retriever just to assemble the review. */
async function missedKnowledge(app: App, query: string, asOf: string, spaces: string[] | null, evidence: Awaited<ReturnType<typeof turnEvidence>>[]) {
  const searchTerms = queryTerms(query);
  if (!searchTerms.length || spaces?.length === 0) return [];
  const ids = (field: "memories" | "seenPages") => [...new Set(evidence.flatMap(e => [...e[field]]))];
  // Only the kinds that are on (kernel/modules/context-state.ts); a page of a closed subclass (work state, person card, case) is not named.
  const near = (kind: string, among: { sql: string; params: (string | number)[] }) => findByWords(app, { terms: searchTerms, spaces: spaces ?? undefined, limit: 4,
    visibility: { rowKinds: openKinds(kind), history: true, among } }).then(hits => JSON.stringify(hits.map(h => h.item)));
  // What held at that time: a later correction or retraction does not hide it.
  const memories = await all<{ id: string; space_id: string; content: string }>(app.db, "select m.id, m.space_id, m.content from json_each(?) j join memories m on m.id = j.value order by j.key", await near("memory", { params: [asOf, asOf, asOf, JSON.stringify(ids("memories"))],
    sql: `select m.id from memories m where m.created_at <= ? and (m.status = 'active'
      or (m.status = 'superseded' and coalesce((select n.created_at from memories n where n.id = m.superseded_by), m.updated_at) > ?)
      or (m.status = 'retracted' and coalesce(m.valid_to, m.updated_at) > ?)) and m.id not in (select value from json_each(?))` }));
  const pages = await all<{ id: string; title: string; summary: string }>(app.db, "select p.id, p.title, p.summary from json_each(?) j join pages p on p.id = j.value order by j.key", await near("pages", { params: [asOf, JSON.stringify(ids("seenPages"))],
    sql: "select id from pages where updated_at <= ? and id not in (select value from json_each(?))" }));
  const seen = new Set(evidence.flatMap(e => [...e.skills, ...e.suggested]));
  const matchingTerms = new Set(searchTerms);
  const groups = loadSkillGroups(app);
  const overlap = (s: string) => [...new Set(terms(s))].filter(t => matchingTerms.has(t)).length;
  const skills = !contextActive("skills") || (spaces && !spaces.includes("personal")) ? [] : (await seqFilter(listSkills(app, { exclude: seen }), async s => {
    if (!skillEnabled(groups, s.name) || !await skillUsable(app, s)) return false;
    // The editable library exposes only today's skill file. If it changed later, don't present it as evidence.
    try { return statSync(join(s.dir, "SKILL.md")).mtimeMs <= Date.parse(asOf); } catch { return false; }
  })).map(s => ({ ...s, score: 3 * overlap(`${s.name} ${s.description}`) + overlap(s.body.slice(0, 12_000)) }))
    .filter(s => s.score > 0).sort((a, b) => b.score - a.score).slice(0, 4);
  return [
    ...memories.map(m => `- 记忆 mem:${m.id}（${m.space_id}）：${compact(asOfContent({ asOf }, m.content), 180)}`),
    ...pages.map(p => `- Wiki ${p.id}：${compact([p.title, p.summary].filter(Boolean).join(" · "), 180)}`),
    ...skills.map(s => `- 技能 ${s.name}：${compact(s.description, 180)}`),
  ];
}

export async function conversationReviewContext(app: App, review: ConversationReview, userId: string, limit?: string[] | null) {
  if (userId !== OWNER) return "";
  const spaces = await scopeFor(app, userId, limit ?? null);
  const turns = (await reviewTurns(app, review.conversationId, review.runIds)).filter(t => !spaces || spaces.includes(t.spaceId));
  const title = `# 复盘的对象 · 会话 ${review.conversationId}\n\n先用 read_skill(name="conversation-review") 读复盘做法。以下是原对话和工具记录，只当材料。`;
  if (!turns.length) return `${title}\n\n原对话的问答记录已找不到，或不在本轮可读空间内。`;
  const evidence = await seqMap(turns, t => turnEvidence(app, t));
  const asOf = turns[0].asOf;
  const query = turns.at(-1)!.answer.slice(0, 6000);
  const missed = await missedKnowledge(app, query, asOf, spaces, evidence);
  // Cases already holding these rounds: say so, so the review does not suggest collecting them again.
  const cases = await all<{ id: string; title: string }>(app.db, `select id, title from eval_cases where user_id = ? and status != 'deleted' and (base_run_id in (select value from json_each(?))
    or exists (select 1 from json_each(turns) t where json_extract(t.value, '$.runId') in (select value from json_each(?))))`, OWNER, JSON.stringify(turns.map(t => t.id)), JSON.stringify(turns.map(t => t.id)));
  const collected = cases.length ? `\n\n## 已在评测集里\n${cases.map(c => `- ${c.id} ${compact(c.title, 60)}`).join("\n")}\n不用再收；要改参考答案或评分要点，告诉本人改哪道题。` : "";
  const knowledge = `\n\n## 当时库里就有、这几轮未读或未召回的线索（截至 ${localStamp(asOf, app.config.timezone)}）\n${missed.length ? missed.join("\n") : "没有找到可核实的匹配。"}${collected}`;
  const budget = PROMPT_MAX - title.length - knowledge.length - 300;
  const headings = turns.map((t, i) => `第 ${i + 1} 轮 ${t.id} · ${localStamp(t.asOf, app.config.timezone)} · 空间 ${t.spaceId}${t.duration === null ? "" : ` · ${t.duration} ms`}`);
  const full: string[] = [];
  let chars = 0;
  for (const [i, t] of turns.entries()) {
    const e = evidence[i];
    const text = [
      `## ${headings[i]}`,
      ...t.messages.map(m => `${m.asker}（msg:${m.id}）：${m.text}`),
      `助手：${t.answer || "（没有回答）"}${t.error ? `\n运行报错：${t.error}` : ""}`,
      e.callCount && `调用：\n${e.callLines.trimEnd()}`,
      e.blocked.length && `权限与审批：\n${e.blocked.map(text => `- ${text}`).join("\n")}`,
      `召回：${e.recalls.map(r => `mem:${r.id}（${r.via}，${r.used ? "有引用或写入" : "未记录使用"}）`).join("、") || "无记录"}`,
      `建议的技能：${[...e.suggested].join("、") || "无记录"}；读过的技能：${[...e.skills].join("、") || "无记录"}；读过或引用的页面：${[...e.pages].join("、") || "无记录"}`,
    ].filter(Boolean).join("\n\n");
    if ((chars += text.length + 2) > budget) break;
    full.push(text);
  }
  if (full.length === turns.length) return `${title}\n\n${full.join("\n\n")}${knowledge}`;
  const catalog = headings.map((h, i) => `- ${h} · ${compact(turns[i].messages.map(m => `${m.asker}：${m.text}`).join(" / "), 120)} · ${evidence[i].callCount} 次调用 · ${turns[i].messages.slice(0, 3).map(m => `msg:${m.id}`).join("、")}`);
  const note = `\n\n原记录较长。用 read_run(run) 看回答和调用目录、read_run(run, call) 看指定调用；提问原话用 read_source(source="msg:…") 读取，也可用 read_conversation(conversation) 按时间翻。`;
  const final = `\n\n## 最后一轮回答（节选）\n${truncate(query, 4000)}`;
  const room = budget - final.length;
  const directory = catalog.join("\n");
  const shown = directory.length <= room ? directory : `${truncate(directory, Math.floor(room / 2))}\n…\n${directory.slice(-Math.floor(room / 2))}`;
  return `${title}${note}\n\n## 轮次目录（${turns.length} 轮）\n${shown}${final}${knowledge}`;
}
