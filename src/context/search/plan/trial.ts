import { randomUUID } from "node:crypto";
import type { App } from "../../../core/app.ts";
import { apart } from "../../../core/db.ts";
import { HttpError, sameJson, truncate } from "../../../core/util.ts";
import { hitFilter, visibleHits } from "../../../kernel/identity/visibility.ts";
import { entryResolver } from "../../sources/shared/access.ts";
import { type Hit, search } from "../search.ts";
import { searchResultRef } from "../search-log.ts";
import { searchRun } from "../trace.ts";
import { planKinds, type PlanChange } from "./change.ts";
import { planFor, type PlanPlace } from "./layers.ts";
import { decidesPlan, type PlanCaller, planned } from "./manage.ts";
import type { PlanPatch } from "./plan.ts";
import { type PastQuestion, pastQuestions } from "./questions.ts";
import { namesOf } from "./scope.ts";

/**
 * 存之前先试：拿这一处最近真的搜过、结果也用上了的问题，改前改后各查一遍，看当时用上的材料各排第几。
 * 在后台一个个查，按要试的人自己的权限。重排很慢，先不重排地比，最后挑变化大的几个带上重排再比。
 */
export const QUESTIONS = 50;
/** 问题不到这么多，比出来的说明不了什么。 */
export const ENOUGH = 10;
/** 只看前这么多条，再往后的没人会翻到。 */
export const DEPTH = 30;
const MOVES = 10, RERANKED = 5;
const ORDER_MS = 150_000, ALL_MS = 240_000;

export type Move = { /** 别人问的不给原话。 */ question: string | null; kind: string; title: string; /** null 是没排进前 DEPTH 条。 */ before: number | null; after: number | null };
export type Compared = {
  questions: number;
  /** 当时用上的材料，一份算一条。 */
  better: number; worse: number; same: number;
  /** 改前改后都没排进来的。 */
  missing: number;
  moves: Move[];
};
export type TrialResult = {
  /** 归这一处的问题一共有几个。 */
  questions: number; enough: boolean;
  /** 没有时：只改了重排，不重排地比不出区别。 */
  order?: Compared;
  /** 没有时：没开重排，或者没有名次变了的。 */
  rerank?: Compared;
  /** 改的是重排，可重排没打开，现在比不出来。 */
  rerankOff?: boolean;
  /** 时间到了，后面的没比。 */
  late?: boolean;
};
export type Trial = {
  id: string; place: PlanPlace; patch: PlanPatch;
  /** 看的是所有人的问题，还是只有自己问过的。 */
  everyone: boolean;
  state: "waiting" | "running" | "done" | "failed"; stage: "order" | "rerank";
  done: number; total: number; result?: TrialResult; error?: string;
};
type Kept = { trial: Trial; userId: string; at: number; over: Promise<void>; dropped?: boolean };

const KEEP_MS = 3600_000, KEEP = 40;
const kept = new WeakMap<App, { list: Kept[]; line: Promise<void> }>();
const shelf = (app: App) => kept.get(app) ?? kept.set(app, { list: [], line: Promise.resolve() }).get(app)!;

/** 一次只跑一个，免得占着别人的搜索。同一个人又试一版时，前一版不用比完。 */
export async function startTrial(caller: PlanCaller, place: PlanPlace, change: PlanChange): Promise<Trial> {
  const { app, userId } = caller, { patch } = await planned(app, place, change), everyone = await decidesPlan(caller, place);
  const all = shelf(app), now = Date.now();
  for (const k of all.list) if (k.userId === userId && !k.trial.result && !k.trial.error) k.dropped = true;
  all.list = all.list.filter(k => !k.dropped && now - k.at < KEEP_MS).slice(-KEEP);
  const trial: Trial = { id: randomUUID(), place, patch, everyone, state: "waiting", stage: "order", done: 0, total: 0 };
  const own: Kept = { trial, userId, at: now, over: Promise.resolve() };
  all.list.push(own);
  // 和发起它的那次请求、那次运行都没有关系：只读，不占写库的位置，也不记成谁搜过。
  own.over = all.line = apart(() => searchRun.exit(() => all.line.then(() => work(caller, own)).catch((e: unknown) => {
    Object.assign(trial, { state: "failed", error: (e as Error).message });
  })));
  return trial;
}

/** 只有试的人自己看得到。 */
export function trialOf(app: App, userId: string, id: string): Kept {
  const found = kept.get(app)?.list.find(k => k.trial.id === id && k.userId === userId);
  if (!found) throw new HttpError(404, "没有这次试算，可能服务重启过或者过了一小时，再试一次");
  return found;
}

/** 这个人刚试过的、一模一样的改法。 */
export const triedAlready = (app: App, userId: string, place: PlanPlace, patch: PlanPatch) =>
  kept.get(app)?.list.findLast(k => k.userId === userId && k.trial.state === "done" && sameJson(k.trial.place, place) && sameJson(k.trial.patch, patch))?.trial;

type Seen = Map<string, { at: number; hit: Hit }>;
type Row = { question: PastQuestion; before: Seen; after: Seen };

async function work(caller: PlanCaller, own: Kept) {
  const { app } = caller, { trial } = own, started = Date.now();
  if (own.dropped) return;
  trial.state = "running";
  const questions = await pastQuestions(caller, trial.place, trial.everyone, QUESTIONS);
  const result: TrialResult = { questions: questions.length, enough: questions.length >= ENOUGH };
  const over = () => { trial.result = result; trial.state = "done"; };
  if (!result.enough) return over();
  trial.total = questions.length;
  const look = await looker(caller, { ...trial.place, patch: trial.patch });
  const rows: Row[] = [], onlyRerank: PastQuestion[] = [];
  for (const question of questions) {
    if (own.dropped) return;
    if (Date.now() - started > ORDER_MS) { result.late = true; break; }
    const [was, is] = [await look.plan(question), await look.plan(question, true)];
    if (!sameJson({ ...was, rerank: null }, { ...is, rerank: null })) {
      const [before, after] = await Promise.all([look.rank(question, { ...was, rerank: false }), look.rank(question, { ...is, rerank: false })]);
      rows.push({ question, before, after });
    } else if (!sameJson(was.rerank ?? null, is.rerank ?? null)) onlyRerank.push(question);
    trial.done++;
  }
  if (rows.length) result.order = compared(rows);
  if (onlyRerank.length && !app.config.rerank.enabled) result.rerankOff = true;
  const again = app.config.rerank.enabled ? [...new Set([...moved(rows).map(m => m.question), ...onlyRerank])].slice(0, onlyRerank.length ? RERANKED * 2 : RERANKED) : [];
  Object.assign(trial, { stage: "rerank", done: 0, total: again.length });
  const reranked: Row[] = [];
  for (const question of again) {
    if (own.dropped) return;
    if (Date.now() - started > ALL_MS) { result.late = true; break; }
    // 一个一个来：同时排两份，来不及时会各自少排几条，比出来的就不是改动的区别了。
    reranked.push({ question, before: await look.rank(question, await look.plan(question)), after: await look.rank(question, await look.plan(question, true)) });
    trial.done++;
  }
  if (reranked.length) result.rerank = compared(reranked);
  over();
}

async function looker(caller: PlanCaller, trying: PlanPlace & { patch: PlanPatch }) {
  const { app, userId } = caller, entryOf = entryResolver(app), visible = await hitFilter(app, userId, entryOf, true);
  return {
    plan: (q: PastQuestion, changed = false) => planFor(app, { spaceId: q.home, ...(changed ? { trying } : {}) }),
    async rank(q: PastQuestion, plan: PlanPatch): Promise<Seen> {
      // 问题里的话从哪来说不清，只对部分空间开放的服务不发。
      const hits = await visibleHits(app, userId, await search(app, q.query, {
        ...plan, userId, spaces: q.spaces, limit: DEPTH, visible, entries: true, sourceSpaces: null,
        conversationId: q.conversationId, record: false, countNotes: false,
      }), entryOf, true);
      const seen: Seen = new Map();
      hits.forEach((hit, i) => {
        const copies = [...hit.sameAs ?? [], ...hit.elsewhere ?? []].map(s => `src:${s.sourceId}`);
        for (const ref of [searchResultRef(hit), ...copies]) if (!seen.has(ref)) seen.set(ref, { at: i + 1, hit });
      });
      return seen;
    },
  };
}

/** 名次变了的，变得多的在前。没排进来的当成排在最后一名之后。 */
function moved(rows: Row[]) {
  return rows.flatMap(({ question, before, after }) => question.used.flatMap(ref => {
    const a = before.get(ref), b = after.get(ref), by = (b?.at ?? DEPTH + 1) - (a?.at ?? DEPTH + 1);
    return a || b ? [{ question, hit: (b ?? a)!.hit, before: a?.at ?? null, after: b?.at ?? null, by }] : [];
  })).filter(m => m.by).sort((x, y) => Math.abs(y.by) - Math.abs(x.by));
}

function compared(rows: Row[]): Compared {
  const labels = new Map(planKinds().map(k => [k.name, k.label])), moves = moved(rows);
  const better = moves.filter(m => m.by < 0), worse = moves.filter(m => m.by > 0);
  const used = rows.reduce((n, r) => n + r.question.used.length, 0), missing = rows.reduce((n, r) => n + r.question.used.filter(ref => !r.before.has(ref) && !r.after.has(ref)).length, 0);
  // 两头都给几条看，免得一边把另一边挤掉。
  const shown = new Set([...new Set([...better.slice(0, MOVES / 2), ...worse.slice(0, MOVES / 2), ...moves])].slice(0, MOVES));
  return {
    questions: rows.length, better: better.length, worse: worse.length, same: used - missing - moves.length, missing,
    moves: moves.filter(m => shown.has(m)).map(({ question, hit, before, after }) => ({
      question: question.shown ? question.query : null, before, after,
      kind: namesOf(hit).map(name => labels.get(name)).find(Boolean) ?? "", title: hit.type === "memory" ? truncate(hit.snippet, 40) : hit.title || hit.path,
    })),
  };
}

const place = (n: number | null) => n === null ? `前 ${DEPTH} 条里没有` : `第 ${n}`;
const moveLine = (m: Move) => `- ${place(m.before)} → ${place(m.after)}：${m.kind ? `[${m.kind}] ` : ""}${m.title}（${m.question ? `问的是“${truncate(m.question, 60)}”` : "成员的一个问题"}）`;
const few = (n: number) => `${n ? `只有 ${n} 个` : "一个也没有"}，样本不够，看不出好坏。`;
const counts = (c: Compared) => `名次变好 ${c.better} 份，变差 ${c.worse} 份，没变 ${c.same} 份${c.missing ? `，${c.missing} 份改前改后都没排进前 ${DEPTH} 条` : ""}`;

/** 一句话说清好坏，提议和网页历史用。 */
export function trialSummary({ everyone, result }: Pick<Trial, "everyone" | "result">): string {
  if (!result) return "没有先试过。";
  const whose = everyone ? "最近" : "提的人自己最近";
  if (!result.enough) return `${whose}能拿来试的问题${few(result.questions)}`;
  const c = result.order ?? result.rerank;
  return c ? `拿${whose} ${c.questions} 个真实问题试过${result.order ? "（没带重排）" : "（带重排）"}：当时用上的材料，${counts(c)}。` : `拿${whose} ${result.questions} 个真实问题试过，结果没有区别。`;
}

/** 给助手看的全部结果。`alone`：回答只有他自己看得到。有别人在场时只说数，不列问过什么、用过哪份材料。 */
export function trialText({ place: at, everyone, state, stage, done, total, result, error }: Trial, alone: boolean): string {
  if (error) return `没试成：${error}`;
  if (!result) return state === "waiting" ? "前面还有别的在试，排着队。" : `还在试，${stage === "order" ? "不重排地比" : "带重排再比"}，${total ? `${done}/${total}` : "在找能用的问题"}。`;
  const whose = `${at.scope === "space" ? "这个空间" : "全部空间"}里${everyone ? "大家" : "你自己"}`;
  if (!result.enough) return `${whose}最近搜过、结果也用上了的问题${few(result.questions)}照样可以存。`;
  const { order, rerank } = result;
  return [
    order ? `拿${whose}最近 ${order.questions} 个真实问题，改前改后各查了一遍（没带重排）。当时打开过或引用过的材料，${counts(order)}。` : rerank || result.rerankOff ? "" : `拿${whose}最近 ${result.questions} 个真实问题试过，结果没有区别。`,
    ...(alone && order?.moves.length ? ["变化最大的几条：", ...order.moves.map(moveLine)] : []),
    rerank ? `${order ? "变化大的" : `这次只改了重排，直接带重排比了`} ${rerank.questions} 个问题${order ? "带上重排又比了一次" : ""}：${counts(rerank)}。` : "",
    ...(alone && rerank?.moves.length ? rerank.moves.map(moveLine) : []),
    result.rerankOff ? "这次改的是重排，可重排还没打开，存了也要等打开以后才有区别。" : "",
    result.late ? "时间到了，后面的没比完。" : "",
    order || rerank ? "只看得出当时用上的还在不在前面，看不出新找到的好不好。" : "",
    !alone && (order || rerank) ? "这里还有别人看得到，没列是哪些问题和材料，想看到私聊或网页里试。" : "",
  ].filter(Boolean).join("\n");
}
