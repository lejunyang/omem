import { seqEach } from "../src/core/seq.ts";
/**
 * LongMemEval (cleaned, _s variant) on omem: each question's chat history is
 * stored as sources in its own space, then the assistant role answers using
 * omem tools. A judge model grades against the reference answer.
 *
 *   node scripts/eval-longmemeval.ts <longmemeval_s_cleaned.json> [--per-type 4] [--types a,b] [--profile id]
 *        [--judge-model haiku | --no-judge] [--home DIR] [--concurrency 3] [--out results.jsonl]
 *
 * This measures "retrieve and reason over raw history with tools" (no
 * pre-ingestion into memories). Use a cheap model for smoke runs; report the
 * model when quoting numbers. --no-judge leaves the answers ungraded; --rejudge
 * grades what is in --out later.
 *
 * Remember first, then answer:
 *
 *   node scripts/eval-longmemeval.ts <file.json> --memories [the options above]
 *
 * takes each history in as memories, a day at a time on that day's clock, and asks its questions of those memories
 * alone (docs/v2/loops/worlds.md 第 8 节). Every day is a replay in a process of its own, so --concurrency counts
 * histories. Settings and keys are those of --home; the answers go to results-memories.jsonl, what each day did beside it.
 *
 * Session-level retrieval only, no model (cheap; run it first):
 *
 *   node scripts/eval-longmemeval.ts <file.json> --recall [--per-type 1000] [--vector] [--home DIR]
 *
 * ranks each question's sessions with omem's search (one hit per session) and reports Recall@5/@10
 * (share of the evidence sessions `answer_session_ids` in the top k), All@10 (every evidence session
 * in the top 10) and NDCG@10, overall and by type; abstention questions (`_abs`) have no evidence and
 * are skipped. LoCoMo converted by scripts/bench/fetch.ts has the same shape.
 */
process.removeAllListeners("warning");
const { readFileSync, appendFileSync, existsSync } = await import("node:fs");
const { join } = await import("node:path");
const { spawn } = await import("node:child_process");
const { boot } = await import("../src/main.ts");
const { createSpace, findSpace } = await import("../src/core/spaces.ts");
const { upsertSource } = await import("../src/context/sources/store.ts");
const { runRole } = await import("../src/kernel/agent/run/runner.ts");

const args = process.argv.slice(2);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const dataPath = args[0];
const perType = Number(opt("--per-type", "4"));
const types = opt("--types", "knowledge-update,temporal-reasoning,multi-session,single-session-user,single-session-preference,single-session-assistant").split(",");
const profileId = opt("--profile", "");
const judgeModel = opt("--judge-model", "haiku");
const home = opt("--home", join(process.cwd(), ".scratch", "eval-lme"));
const concurrency = Number(opt("--concurrency", "3"));
const memoryMode = args.includes("--memories");
const out = opt("--out", join(home, memoryMode ? "results-memories.jsonl" : "results.jsonl"));

type Q = { question_id: string; question_type: string; question: string; question_date: string; answer: string; haystack_dates: string[]; haystack_session_ids: string[]; haystack_sessions: { role: string; content: string }[][]; answer_session_ids?: string[]; /** Questions sharing one history (LoCoMo) share a space. */ haystack_key?: string };
const data = JSON.parse(readFileSync(dataPath, "utf8")) as Q[];
const recallMode = args.includes("--recall");
// --types all: every type in the file (LoCoMo's categories differ from LongMemEval's).
const typeList = opt("--types", "") === "all" || (recallMode && !args.includes("--types")) ? [...new Set(data.map((q) => q.question_type))] : types;
const picked = typeList.flatMap((t) => data.filter((q) => q.question_type === t).slice(0, recallMode && !args.includes("--per-type") ? Infinity : perType));
const done = new Set(existsSync(out) ? readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l).id) : []);

if (recallMode) {
  await sessionRecall();
  process.exit(0);
}

if (memoryMode) {
  await fromMemories();
  summary();
  process.exit(0);
}

const { app, server } = await boot(home, { port: 0, quiet: true, background: false });

/** Session-level Recall@k with omem's search, no model. */
async function sessionRecall() {
  const { App } = await import("../src/core/app.ts");
  const { search } = await import("../src/context/search/search.ts");
  const { embedPending } = await import("../src/context/search/vectors/embeddings.ts");
  const { all } = await import("../src/core/db.ts");
  const vector = args.includes("--vector");
  const recallHome = opt("--home", join(process.cwd(), ".scratch", vector ? "eval-lme-recall-vector" : "eval-lme-recall"));
  const lib = await App.open(recallHome);
  lib.config.embeddings.provider = vector ? "local" : "none";
  const qs = picked.filter((q) => !q.question_id.endsWith("_abs") && q.answer_session_ids?.length);
  const t0 = Date.now();
  for (const q of qs) await loadInto(lib, q);
  console.error(`loaded ${qs.length} questions in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  if (vector) for (let n = await embedPending(lib, 64); n; n = await embedPending(lib, 64));
  const sessionOf = new Map((await all<{ id: string; uri: string }>(lib.db, "select id, uri from sources")).map((r) => [r.id, r.uri.replace(/^session-|\.md$/g, "")]));
  const dcg = (rel: boolean[]) => rel.reduce((s, r, i) => s + (r ? 1 / Math.log2(i + 2) : 0), 0);
  type Acc = { n: number; r5: number; r10: number; all10: number; ndcg: number };
  const zero = (): Acc => ({ n: 0, r5: 0, r10: 0, all10: 0, ndcg: 0 });
  const total = zero();
  const byType = new Map<string, Acc>();
  let ms = 0;
  for (const q of qs) {
    const t = performance.now();
    const hits = await search(lib, q.question, { userId: "owner", spaces: [spaceOf(q)], only: ["sources"], limit: 50, perSource: 1 });
    ms += performance.now() - t;
    const ranked = hits.map((h) => sessionOf.get(h.sourceId!)).filter((x): x is string => !!x);
    const gold = new Set(q.answer_session_ids!.map(String));
    const top = (k: number) => ranked.slice(0, k).filter((s) => gold.has(s)).length;
    const ideal = dcg([...gold].slice(0, 10).map(() => true));
    const acc = byType.get(q.question_type) ?? zero();
    byType.set(q.question_type, acc);
    for (const a of [acc, total]) {
      a.n++;
      a.r5 += top(5) / gold.size;
      a.r10 += top(10) / gold.size;
      a.all10 += top(10) === gold.size ? 1 : 0;
      a.ndcg += dcg(ranked.slice(0, 10).map((s) => gold.has(s))) / (ideal || 1);
    }
  }
  const fmt = (a: Acc) => ({ n: a.n, "Recall@5": +((100 * a.r5) / a.n).toFixed(2), "Recall@10": +((100 * a.r10) / a.n).toFixed(2), "All@10": +((100 * a.all10) / a.n).toFixed(2), "NDCG@10": +((100 * a.ndcg) / a.n).toFixed(2) });
  console.log(JSON.stringify({ data: dataPath.split(/[\\/]/).pop(), mode: vector ? "fts+vector (RRF)" : "fts", ...fmt(total), avgMs: +(ms / Math.max(1, qs.length)).toFixed(1), byType: Object.fromEntries([...byType].map(([k, v]) => [k, fmt(v)])) }, null, 1));
}

function spaceOf(q: Q) {
  return `lme-${(q.haystack_key ?? q.question_id).toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

function sessionText(session: Q["haystack_sessions"][number], date: string) {
  return `# Chat session ${date}\n\n` + session.map((t) => `**${t.role}** (${date}): ${t.content}`).join("\n\n");
}

/** One space per question; one chat source per history session (uri session-<id>.md). */
async function loadInto(target: import("../src/core/app.ts").App, q: Q) {
  const spaceId = spaceOf(q);
  if (await findSpace(target, spaceId)) return spaceId;
  await createSpace(target, { id: spaceId, name: spaceId, kind: "personal" });
  await seqEach(q.haystack_sessions, async (session, i) => {
    const date = q.haystack_dates[i];
    await upsertSource(target, { spaceId, kind: "chat", uri: `session-${q.haystack_session_ids[i]}.md`, title: `Chat ${date}`, text: sessionText(session, date), meta: { date } });
  });
  return spaceId;
}

async function load(q: Q) {
  return loadInto(app, q);
}

async function judge(q: Q, response: string): Promise<{ ok: boolean; raw: string }> {
  const abstention = q.question_id.endsWith("_abs");
  const prompt = abstention
    ? `I will give you an unanswerable question, an explanation, and a response from a model. Answer "yes" if the model correctly identifies the question as unanswerable (says it lacks the information), otherwise "no".\n\nQuestion: ${q.question}\nExplanation: ${q.answer}\nModel Response: ${response}\n\nAnswer yes or no only.`
    : `I will give you a question, a correct answer, and a response from a model. Answer "yes" if the response contains the correct answer or is equivalent to it (it may be in another language, add details, or show steps). If the response only contains a subset of the needed information, answer "no".${q.question_type === "temporal-reasoning" ? " Do not penalize off-by-one errors in the number of days." : ""}${q.question_type === "knowledge-update" ? " If the response mentions old information together with the correct updated answer, it is correct." : ""}${q.question_type === "single-session-preference" ? " The answer is a rubric of the user's preference; answer yes if the response satisfies it." : ""}\n\nQuestion: ${q.question}\nCorrect Answer: ${q.answer}\nModel Response: ${response}\n\nAnswer yes or no only.`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = await new Promise<string>((resolve) => {
      const child = spawn("claude", ["-p", "--model", judgeModel, "--no-session-persistence"], { cwd: "/tmp", stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      const timer = setTimeout(() => child.kill(), 180_000);
      child.on("close", () => {
        clearTimeout(timer);
        resolve(out.trim());
      });
      child.stdin.end(prompt);
    });
    if (/\b(yes|no)\b/i.test(raw)) return { ok: /^\W*yes\b/i.test(raw), raw: raw.slice(0, 200) };
  }
  return { ok: false, raw: "JUDGE_FAILED" };
}

async function solve(q: Q) {
  const spaceId = await load(q);
  const started = Date.now();
  let answer = "";
  let error = "";
  try {
    const r = await runRole(app, {
      role: "assistant",
      spaceId,
      spaces: [spaceId],
      runId: null,
      profileId: profileId || undefined,
      task: `## 本人刚发来的消息\n\n${q.question}\n\n（提问时间：${q.question_date}。“我”指本人；资料是本人和助手过去的聊天记录，按需检索。直接给出答案，资料里没有就明确说不知道。）`,
    });
    answer = r.text.trim();
  } catch (e) {
    error = (e as Error).message;
  }
  await record(q, answer, error, started);
}

async function record(q: Q, answer: string, error: string, started: number) {
  const verdict = error ? { ok: false, raw: "" } : args.includes("--no-judge") ? { ok: null, raw: "" } : await judge(q, answer);
  const correct = verdict.ok;
  const row = { id: q.question_id, type: q.question_type, correct, judge: verdict.raw, seconds: Math.round((Date.now() - started) / 1000), question: q.question, gold: q.answer, answer: answer.slice(0, 2000), error };
  appendFileSync(out, JSON.stringify(row) + "\n");
  console.error(`${correct === null ? "·" : correct ? "✓" : "✗"} [${q.question_type}] ${q.question.slice(0, 70)}  (${row.seconds}s)${error ? " ERR " + error.slice(0, 80) : ""}`);
}

/** “2023/05/20 (Sat) 02:21” (LongMemEval) or “1:56 pm on 8 May, 2023” (LoCoMo), taken as UTC. */
function moment(date: string) {
  const d = /^(\d+)\/(\d+)\/(\d+)\D+(\d+):(\d+)/.exec(date)?.slice(1).map(Number);
  return new Date(d ? Date.UTC(d[0], d[1] - 1, d[2], d[3], d[4]) : `${date.split(" on ").reverse().join(" ")} UTC`).toISOString();
}

function groupBy<T>(list: T[], key: (x: T) => string) {
  const groups = new Map<string, T[]>();
  for (const x of list) groups.set(key(x), [...(groups.get(key(x)) ?? []), x]);
  return groups;
}

async function fromMemories() {
  const { rm } = await import("node:fs/promises");
  const { readConfigDocument } = await import("../src/core/config.ts");
  const { readKeys } = await import("../src/kernel/agent/ai/ai-keys.ts");
  const { emptyLibrary, worldSteps } = await import("../src/loops/improve/worlds/memory/timeline.ts");
  const settings = readConfigDocument(home) as import("../src/loops/improve/worlds/host.ts").Settings;
  const config = { ...settings, agents: { ...settings.agents, ...(profileId && { default: profileId }) } };
  const left = [...groupBy(picked.filter((q) => !done.has(q.question_id)), spaceOf)];
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let next = left.shift(); next; next = left.shift()) {
      const [spaceId, qs] = next, [{ haystack_sessions, haystack_dates, haystack_session_ids }] = qs, dir = join(`${out}.steps`, spaceId), started = Date.now();
      const sessions = haystack_sessions.map((s, i) => ({ at: moment(haystack_dates[i]), uri: `session-${haystack_session_ids[i]}.md`, title: `Chat ${haystack_dates[i]}`, kind: "chat" as const, text: sessionText(s, haystack_dates[i]) })).sort((a, b) => (a.at < b.at ? -1 : 1));
      const answers = new Map<string, string>();
      let error = "", n = 0;
      try {
        // What an earlier try that did not finish left there.
        await rm(dir, { recursive: true, force: true });
        const steps = worldSteps({ dir: what => join(dir, `${String(++n).padStart(3, "0")}-${what}`), work: dir, spaceId, config, keys: readKeys(home), timeoutMs: 30 * 60_000 });
        let library = await emptyLibrary(join(dir, "start"), { id: spaceId, name: spaceId, kind: "personal" });
        for (const day of groupBy(sessions, (s) => s.at.slice(0, 10)).values()) library = (await steps.write(library, { at: day.at(-1)!.at, materials: day.map(({ at: _at, ...m }) => m) })).home;
        // LoCoMo asks everything when the last session is held.
        for (const [at, asked] of groupBy(qs, (q) => [moment(q.question_date), sessions.at(-1)!.at].sort()[1])) for (const a of await steps.ask(library, at, asked.map((q) => ({ id: q.question_id, question: q.question })))) answers.set(a.id, a.answer);
      } catch (e) {
        error = (e as Error).message;
      }
      for (const q of qs) await record(q, answers.get(q.question_id) ?? "", error, started);
    }
  }));
}

if (args.includes("--rejudge") && existsSync(out)) {
  const { writeFileSync } = await import("node:fs");
  const rows = readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const byId = new Map(data.map((q) => [q.question_id, q]));
  for (const r of rows) if (!r.error) Object.assign(r, await judge(byId.get(r.id)!, r.answer).then((v) => ({ correct: v.ok, judge: v.raw })));
  writeFileSync(out, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}
const queue = args.includes("--rejudge") ? [] : picked.filter((q) => !done.has(q.question_id));
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    for (let q = queue.shift(); q; q = queue.shift()) await solve(q);
  }),
);
await server.close();
summary();

function summary() {
  const all = readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { type: string; correct: boolean | null });
  const rows = all.filter((r) => r.correct !== null);
  if (rows.length < all.length) console.error(`${all.length - rows.length} 题还没有判对错：--rejudge 补判`);
  if (!rows.length) return;
  const byType = new Map<string, { n: number; ok: number }>();
  for (const r of rows) {
    const t = byType.get(r.type) ?? { n: 0, ok: 0 };
    t.n++;
    t.ok += r.correct ? 1 : 0;
    byType.set(r.type, t);
  }
  const total = rows.filter((r) => r.correct).length;
  console.log(JSON.stringify({ total: rows.length, accuracy: ((100 * total) / rows.length).toFixed(1), byType: Object.fromEntries([...byType].map(([k, v]) => [k, `${v.ok}/${v.n}`])) }, null, 1));
}
