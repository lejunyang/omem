/**
 * Open questions of Wiki pages: what a writer or the checker was not sure of. They are kept here,
 * not in the page — readers see only what holds. docs/v2/context/wiki-verify.md §5.
 *
 * Status: `open` (nobody has looked yet) → an agent investigates (`wiki-resolve`, or a later writing
 * run of the page) → `resolved` (it found the answer and wrote it into the page) or `needs-owner` (it
 * looked and the material does not say: someone has to). Nobody is asked: the question waits on its
 * page until someone who uses the page needs that point — the agent reading it says the point is not
 * settled, asks whoever it is talking to when it matters, and hands the answer in (`answered`: a
 * writer is putting it into the page → `resolved`) — or until new material settles it (a rewrite of
 * the page, the nightly investigation coming back to it). The owner can answer or drop one in the
 * web list at any time. `dropped`: the owner said it does not matter. `lapsed`: an old one on a page
 * nobody reads. `asked` is the state of questions once put to the owner in a form (no longer done;
 * retireQuestionAsks turns them back into `needs-owner`).
 */
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { json, newId, now } from "../../core/util.ts";
import { lapseAsk } from "../../kernel/asks/asks.ts";

export type QuestionStatus = "open" | "needs-owner" | "asked" | "answered" | "resolved" | "dropped" | "lapsed";
export type WikiQuestion = {
  id: string;
  spaceId: string;
  page: string;
  question: string;
  why: string;
  refs: string[];
  source: "writer" | "checker" | "migration";
  status: QuestionStatus;
  /** 1 low – 3 high: how much a reader is misled while it stays open. */
  importance: number;
  answer: string | null;
  note: string;
  askId: string | null;
  runId: string | null;
  createdAt: string;
  updatedAt: string;
  reads30: number;
};
export type QuestionInput = { question: string; why?: string; refs?: string[] };

/** Not settled yet. */
export const UNSETTLED: QuestionStatus[] = ["open", "needs-owner", "asked", "answered"];
/** Questions one investigation run takes on. */
export const RESOLVE_LIMIT = 20;
/** A question an investigation could not settle is looked into again this many days later, while its page is still read. */
export const RETRY_DAYS = 30;
/** Unsettled questions `read_page` lists under a page. */
export const READER_LIMIT = 8;

type Row = { id: string; space_id: string; page: string; question: string; why: string; refs: string; source: string; status: string; importance: number; answer: string | null; note: string; ask_id: string | null; run_id: string | null; created_at: string; updated_at: string; reads30: number };
const toQuestion = (r: Row): WikiQuestion => ({
  id: r.id, spaceId: r.space_id, page: r.page, question: r.question, why: r.why, refs: json<string[]>(r.refs, []), source: r.source as WikiQuestion["source"],
  status: r.status as QuestionStatus, importance: r.importance, answer: r.answer, note: r.note, askId: r.ask_id, runId: r.run_id, createdAt: r.created_at, updatedAt: r.updated_at,
  reads30: r.reads30 ?? 0,
});

/** `src:…` references in a piece of text (a migrated item, a finding's basis). */
export const refsIn = (text: string) => [...new Set([...text.matchAll(/src:[^\s)\]，。、；]+/g)].map((m) => m[0]))];

/** Add questions to a page; one already there and unsettled (same text) is not added twice. Returns the ids. */
export function addQuestions(app: App, spaceId: string, page: string, items: QuestionInput[], opts: { source: WikiQuestion["source"]; runId?: string | null }) {
  const ids: string[] = [];
  const marks = UNSETTLED.map(() => "?").join(",");
  for (const it of items) {
    const question = it.question.trim();
    if (!question) continue;
    const have = one<{ id: string }>(app.db, `select id from wiki_questions where space_id = ? and page = ? and question = ? and status in (${marks})`, spaceId, page, question, ...UNSETTLED);
    if (have) {
      ids.push(have.id);
      continue;
    }
    const id = newId("wq");
    const at = now();
    run(app.db, "insert into wiki_questions(id,space_id,page,question,why,refs,source,status,importance,run_id,created_at,updated_at) values(?,?,?,?,?,?,?,'open',2,?,?,?)",
      id, spaceId, page, question.slice(0, 1000), (it.why ?? "").trim().slice(0, 1000), JSON.stringify([...new Set([...(it.refs ?? []), ...refsIn(question)])].slice(0, 20)), opts.source, opts.runId ?? null, at, at);
    ids.push(id);
  }
  if (ids.length) app.emit({ type: "changed", entity: "page", id: `${spaceId}/${page}`, spaceId });
  return ids;
}

export function getQuestion(app: App, id: string): WikiQuestion | null {
  const r = one<Row>(app.db, `select q.*, ${reads30Sql} reads30 from wiki_questions q where id = ?`, id);
  return r ? toQuestion(r) : null;
}

export function listQuestions(app: App, opts: { spaceId: string; page?: string; status?: QuestionStatus[]; ids?: string[]; limit?: number }): WikiQuestion[] {
  const where = ["q.space_id = ?"];
  const params: (string | number)[] = [opts.spaceId];
  if (opts.page) where.push("page = ?"), params.push(opts.page);
  const status = opts.status ?? UNSETTLED;
  where.push(`status in (${status.map(() => "?").join(",")})`), params.push(...status);
  if (opts.ids) {
    if (!opts.ids.length) return [];
    where.push(`id in (${opts.ids.map(() => "?").join(",")})`), params.push(...opts.ids);
  }
  return all<Row>(app.db, `select q.*, ${reads30Sql} reads30 from wiki_questions q where ${where.join(" and ")} order by importance desc, created_at limit ?`, ...params, opts.limit ?? 500).map(toQuestion);
}

// Only answer/action runs record page_reads; opening a page in the web does not inflate it.
const reads30Sql = "coalesce((select sum(n) from page_reads r where r.space_id = q.space_id and r.slug = q.page and r.day >= date('now', '-30 days')), 0)";

/** Lapse only old open questions on pages nobody has used throughout the expiry window. */
export function lapseQuestions(app: App) {
  const days = app.config.wiki.questions.expireDays;
  const cutoff = new Date(Date.now() - days * 86400_000).toISOString();
  const qs = all<{ id: string }>(app.db, `select q.id from wiki_questions q where q.status = 'open' and q.created_at < ?
    and not exists(select 1 from page_reads r where r.space_id = q.space_id and r.slug = q.page and r.day >= ? and r.n > 0)`, cutoff, cutoff.slice(0, 10));
  for (const q of qs) updateQuestion(app, q.id, { status: "lapsed", note: `这页 ${days} 天没有被读到，问题不再追` });
  return qs.length;
}

/**
 * Tonight's pick: one budget for all spaces, the questions on the most read pages first. Besides the
 * ones nobody has looked into, those an earlier investigation could not settle come round again
 * RETRY_DAYS later while their page is still read (new material may hold the answer by then). A space
 * with an investigation under way, or already visited tonight (`day`, UTC), waits for the next night.
 */
export function nightlyQuestionCandidates(app: App, day = new Date().toISOString().slice(0, 10)) {
  // Looked up once through the status index: a subquery per question would scan the runs table each time.
  const busy = all<{ space_id: string | null }>(app.db, `select space_id from runs where status in ('queued','running') and kind = 'wiki-resolve'
    union select space_id from runs where status in ('done','failed','cancelled') and created_at >= ? and kind = 'wiki-resolve' and json_extract(input, '$.nightly') = ?`,
    `${day}T00:00:00.000Z`, day).flatMap((r) => (r.space_id ? [r.space_id] : []));
  const retryBefore = new Date(Date.parse(`${day}T00:00:00.000Z`) - RETRY_DAYS * 86400_000).toISOString();
  return all<Row>(app.db, `select * from (select q.*, ${reads30Sql} reads30 from wiki_questions q where q.status in ('open','needs-owner')
    ${busy.length ? `and q.space_id not in (${busy.map(() => "?").join(",")})` : ""})
    where status = 'open' or (updated_at < ? and reads30 > 0)
    order by reads30 desc, status = 'open' desc, importance desc, created_at, id limit ?`, ...busy, retryBefore, app.config.wiki.questions.nightly).map(toQuestion);
}

export function reopenQuestion(app: App, id: string) {
  const q = getQuestion(app, id);
  if (!q || q.status !== "lapsed") return null;
  return updateQuestion(app, id, { status: "open", note: "本人重新打开" });
}

/** Unsettled questions per page of a space (what the web shows next to each page). */
export function questionCounts(app: App, spaceId: string): Record<string, number> {
  const marks = UNSETTLED.map(() => "?").join(",");
  return Object.fromEntries(all<{ page: string; n: number }>(app.db, `select page, count(*) n from wiki_questions where space_id = ? and status in (${marks}) group by page`, spaceId, ...UNSETTLED).map((r) => [r.page, r.n]));
}

export function updateQuestion(app: App, id: string, patch: { status?: QuestionStatus; importance?: number; answer?: string | null; note?: string; askId?: string | null }) {
  const q = getQuestion(app, id);
  if (!q) return null;
  run(app.db, "update wiki_questions set status = ?, importance = ?, answer = ?, note = ?, ask_id = ?, updated_at = ? where id = ?",
    patch.status ?? q.status, Math.min(3, Math.max(1, patch.importance ?? q.importance)), patch.answer === undefined ? q.answer : patch.answer, patch.note ?? q.note, patch.askId === undefined ? q.askId : patch.askId, now(), id);
  app.emit({ type: "changed", entity: "page", id: `${q.spaceId}/${q.page}`, spaceId: q.spaceId });
  return getQuestion(app, id);
}

/** For a writer's or checker's task: the page's unsettled questions, numbered by id. */
export function questionsText(qs: WikiQuestion[]) {
  return qs.map((q) => `- ${q.id}：${q.question}${q.why ? `（为什么拿不准：${q.why}）` : ""}${q.refs.length ? ` 相关：${q.refs.join(" ")}` : ""}${q.status === "needs-owner" && q.note ? `\n  上次查过：${q.note}` : ""}${q.answer ? `\n  已有的回答：${q.answer}` : ""}`).join("\n");
}

/**
 * What `read_page` adds under a page for an agent that answers or acts: the points the page leaves
 * open, so it does not take the page's silence on them for an answer. `canAnswer`: the run can hand an
 * answer in (answer_wiki_question), so ids and how to do it are given; a read-only run (a guest's)
 * gets the questions alone.
 */
export function readerNote(app: App, spaceId: string, page: string, opts: { canAnswer: boolean; canSettle?: boolean }) {
  const list = listQuestions(app, { spaceId, page, status: ["needs-owner", "asked", "open"] });
  if (!list.length) return "";
  const shown = list.slice(0, READER_LIMIT);
  const withId = opts.canAnswer || opts.canSettle;
  const line = (q: WikiQuestion) => `- ${withId ? `${q.id}：` : ""}${q.question.replace(/\s+/g, " ").slice(0, 300)}${q.status === "open" ? "" : "（查过，材料里没有答案）"}`;
  return [
    `---\n这页还有 ${list.length} 个没查清的点，没有写进正文（正文没提，不等于有结论）：`,
    ...shown.map(line),
    list.length > shown.length ? `…另有 ${list.length - shown.length} 个` : "",
    opts.canAnswer
      ? "你要用的结论落在其中一点上时：回答里明说这一点还没确认；它对眼下的事要紧，就问正在和你说话的人，或指出该找谁确认；拿到答案（对方说的，或你自己在材料、代码里查到的）用 answer_wiki_question(id, answer, from) 交回，宿主会补进页面并关掉这条。"
      : opts.canSettle
        ? "这次读到的材料能定下其中一点时：把结论写进页面（带引用），再 settle_wiki_question(id, outcome=resolved, note)。"
        : "你要用的结论落在其中一点上时，回答里明说这一点还没确认，不要猜。",
  ].filter(Boolean).join("\n");
}

/**
 * Forms that once put questions to the owner (`wiki-questions` asks, one a space a night) are closed:
 * nobody is asked any more. Their questions go back to waiting on their pages (`needs-owner`); one
 * the table no longer has is put back first, so nothing is lost. Run at start (main.ts, once the Feishu bot is up so the cards say so); does nothing once clean.
 */
export function retireQuestionAsks(app: App) {
  const asks = all<{ id: string; context: string }>(app.db, "select id, context from asks where status = 'pending' and json_extract(context, '$.handler') = 'wiki-questions'");
  let restored = 0;
  for (const a of asks) {
    const ctx = json<{ spaceId?: string; items?: { id?: string; slug?: string; question?: string }[] }>(a.context, {});
    for (const it of ctx.items ?? []) {
      if (!it.id || !ctx.spaceId || !it.slug || !it.question?.trim() || getQuestion(app, it.id)) continue;
      const at = now();
      run(app.db, "insert into wiki_questions(id,space_id,page,question,why,refs,source,status,importance,note,created_at,updated_at) values(?,?,?,?,'','[]','writer','needs-owner',2,?,?,?)",
        it.id, ctx.spaceId, it.slug, it.question.trim().slice(0, 1000), "从以前发给本人的问题卡片里补回", at, at);
      restored++;
    }
    lapseAsk(app, a.id, "Wiki 的未决问题不再发卡片来问，留在页面的未决问题清单里，用到时再确认");
  }
  // `asked` only ever meant "in a form to the owner": with the forms gone they wait on their pages like the rest.
  const back = run(app.db, "update wiki_questions set status = 'needs-owner', ask_id = null, updated_at = ? where status = 'asked'", now()).changes;
  return { asks: asks.length, questions: Number(back), restored };
}
