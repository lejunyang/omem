/**
 * Measure the Wiki on a frozen library (docs/v2/loops/worlds.md 第 7 节). The library is assembled for the occasion and
 * thrown away; questions stay in <evals>/wiki/<world>/, what it comes to goes to <evals>/results/.
 *
 *   node scripts/eval-world-wiki.ts <what> --evals <dir> --world <id> [--space ID] [--setups FILE] [--vectors MODEL] [--minutes N]
 *
 * To have questions first:
 *   draft     points and questions, by the judge: --points 40 --asked 30 --days 30 --material 30 --none 10 --seed 1; then tick points.md
 *   points    takes points.md over once it is ticked
 *   changes   documents to change, for `update`: --count 12 --seed 1; --later <world>: what changed until that library of the same space
 * To measure ([--runs 3] [--parallel 2]):
 *   holdout   independent questions after all writing, with page and line evidence [--exam FILE] [--pages N]
 *   zero      written from nothing and examined, [--pages N], [--no-memories]
 *   update    every change of changes.json made, and what became of the pages
 *   growth    the same material by the week and all at once: [--from DATE] [--to DATE] [--every 7] [--pages N]
 *   worth     the questions answered from the materials, with the Wiki, with the memories: [--conditions materials,wiki,memories,all,wrong]
 *
 * --setups    a JSON list of {name, config}, config as in config.json; the first is what the others are compared with. An
 *             AI for the role `eval-judge` has to be in it (agents.roles), of another make than the one that writes.
 * --reader    who answers the questions: <backend>[:<model>[:<effort>]], the same one in all that is to be compared.
 * --vectors   as `omem eval world restore`; without them the replays search by words alone.
 * --minutes   for one replay (180 when a whole Wiki is written in it, otherwise 60).
 */
process.removeAllListeners("warning");
const { existsSync, mkdtempSync, readFileSync, writeFileSync } = await import("node:fs");
const { rm } = await import("node:fs/promises");
const { join, resolve } = await import("node:path");
const { parseArgs } = await import("node:util");
const { App } = await import("../src/core/app.ts");
const { all } = await import("../src/core/db.ts");
const { getSpace } = await import("../src/core/spaces.ts");
const { runInWorld } = await import("../src/loops/improve/worlds/host.ts");
const { materialDays } = await import("../src/loops/improve/worlds/memory/timeline.ts");
const { restoreWorld } = await import("../src/loops/improve/worlds/restore.ts");
const { readManifest } = await import("../src/loops/improve/worlds/store.ts");
const { CHANGES, materialsBetween } = await import("../src/loops/improve/worlds/wiki/changes.ts");
const { exportPoints, importPoints, readChanges, readExam, readPoints, saveChanges, saveExam, savePoints, wikiFile } = await import("../src/loops/improve/worlds/wiki/files.ts");
const { runGrowth, weeksOf } = await import("../src/loops/improve/worlds/wiki/growth.ts");
const { citedText } = await import("../src/loops/improve/worlds/wiki/materials.ts");
const { runUpdates, runZero } = await import("../src/loops/improve/worlds/wiki/suite.ts");
const { CONDITIONS, runWorth } = await import("../src/loops/improve/worlds/wiki/worth.ts");
type Setup = import("../src/loops/improve/worlds/suite.ts").Setup;
type Part = import("../src/loops/improve/worlds/tables.ts").Part;
type Condition = import("../src/loops/improve/worlds/wiki/worth.ts").Condition;

const text = { type: "string" } as const;
const { positionals: [what], values: o } = parseArgs({ allowPositionals: true, options: { evals: text, world: text, space: text, setups: text, vectors: text, minutes: text, runs: text, parallel: text, reader: text, pages: text, "no-memories": { type: "boolean" },
  exam: text, points: text, asked: text, days: text, material: text, none: text, seed: text, count: text, later: text, from: text, to: text, every: text, conditions: text } });
if (o.exam && what !== "holdout") throw new Error("--exam 只用于 holdout");
if (!o.evals || !o.world) throw new Error("--evals 要给评测目录，--world 给冻结库的 id");
const evals = resolve(o.evals), id = o.world, world = readManifest(evals, id), { at, user: userId } = world, spaceId = o.space ?? world.spaces.find(s => s.why === "asked")!.id;
const n = (name: "minutes" | "runs" | "parallel" | "pages" | "points" | "asked" | "days" | "material" | "none" | "seed" | "count" | "every", otherwise: number) => {
  const v = Number(o[name] ?? otherwise);
  if (!(v >= 0)) throw new Error(`--${name} 要写数字`);
  return v;
};
const setups: Setup[] = o.setups ? JSON.parse(readFileSync(o.setups, "utf8")) : [{ name: "冻结时的设置" }];
const work = mkdtempSync(join(evals, "work-")), drop = () => rm(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
/** The library without some of it, in a directory of its own. */
const library = async (name: string, without: Part[] = [], of = id) => { const home = join(work, name); await restoreWorld(evals, of, home, { without, vectors: o.vectors }); return home; };
const minutes = (usual: number) => n("minutes", usual) * 60_000;
const measure = async (home: string, usual: number) => ({ home, at, evals, world: id, setups, runs: n("runs", 3), parallel: n("parallel", 2), timeoutMs: minutes(usual) });
const ai = () => {
  const [profile, model, effort] = (o.reader ?? "").split(":");
  if (!profile) throw new Error("--reader 要写由哪个后端答题");
  return { profile, ...(model && { model }), ...(effort && { effort }) };
};
const asked = () => {
  const { questions, conversations } = readExam(evals, id), points = readPoints(evals, id);
  if (!questions.length) throw new Error(`${wikiFile(evals, id, "exam.json")} 里没有考题，先跑 draft`);
  const waiting = points.filter(p => !p.confirmed && p.want !== "may").length;
  if (waiting) console.error(`有 ${waiting} 条“必写”“不该写”的知识点还没确认，没确认的不算分（勾好 points.md 后跑 points）`);
  if (conversations.length) console.error("真问题出自的对话不带进去");
  return { questions, points };
};
/** A replay on its own, for making questions. */
const once = async <N extends "wiki-draft" | "wiki-changes">(name: N, home: string, params: import("../src/loops/improve/worlds/inside.ts").JobParams<N>) => {
  const r = await runInWorld<N>({ home, at, name, params, out: join(work, "out"), config: setups[0].config, timeoutMs: minutes(60) } as import("../src/loops/improve/worlds/host.ts").WorldJob<N>);
  if (r.status !== "done") throw new Error(`没有跑完：${r.error}\n${r.log ?? ""}`);
  return r.output!;
};
const report = ({ dir }: { dir: string }) => console.log(join(dir, "report.md"));

try {
  if (what === "draft") {
    if (existsSync(wikiFile(evals, id, "points.json"))) throw new Error(`${wikiFile(evals, id, "points.json")} 已经有了；要重新起草先把它和 exam.json 挪走`);
    const home = await library("whole"), made = await once("wiki-draft", home, { spaceId, points: n("points", 40), asked: { days: n("days", 30), limit: n("asked", 30) }, material: n("material", 30), none: n("none", 10), seed: n("seed", 1) });
    savePoints(evals, id, made.points);
    saveExam(evals, id, made.exam);
    const app = await App.open(home);
    const { refused, asked: seen } = made;
    try { console.log(`知识点 ${made.points.length} 条、考题 ${made.exam.questions.length} 道（看过 ${seen} 次问答；行号对不上或查到答案的扔掉了 ${refused.points + refused.material + refused.none} 条）。去勾一遍：${await exportPoints(evals, id, c => citedText(app, c))}`); } finally { app.db.close(); }
  } else if (what === "points") {
    const points = importPoints(evals, id);
    console.log(`读回 ${points.length} 条，确认过的 ${points.filter(p => p.confirmed).length} 条`);
  } else if (what === "changes") {
    const home = await library("whole"), real = !o.later ? [] : await (async () => {
      const [then, later] = [await App.open(home), await App.open(await library("later", [], o.later))];
      try { return await materialsBetween(then, later, [spaceId]); } finally { then.db.close(); later.db.close(); }
    })();
    const { cases } = await once("wiki-changes", home, { spaceId, ...(real.length ? { real } : { made: { count: n("count", 12), seed: n("seed", 1) } }) });
    saveChanges(evals, id, cases);
    console.log(cases.map(c => `${c.id} ${CHANGES[c.what]}（${c.page ?? c.materials[0].title}）${c.claims.map(x => `\n  原来：${x.was ?? "没说过"}\n  现在：${x.now ?? "没有了"}`).join("")}`).join("\n"));
    console.log(`${cases.length} 道，写到 ${wikiFile(evals, id, "changes.json")}；看一遍，不合适的删掉`);
  } else if (what === "holdout") {
    const { runHoldout } = await import("../src/loops/improve/worlds/wiki/holdout-suite.ts");
    const { examSchema } = await import("../src/loops/improve/worlds/wiki/exam.ts");
    const { questions } = o.exam ? examSchema.parse(JSON.parse(readFileSync(o.exam, "utf8"))) : readExam(evals, id);
    if (!questions.length) throw new Error("没有留出题，请先跑 draft，或用 --exam 指定题卷");
    const reader = ai();
    const empty = await library("empty", ["pages", "conversations", "memories"]);
    report(await runHoldout({ ...await measure(empty, 180), spaceId, userId, ai: reader, questions, pages: o.pages ? n("pages", 0) : undefined }));
  } else if (what === "zero") {
    const exam = { ...asked(), ai: ai() };
    report(await runZero({ ...await measure(await library("empty", ["pages", "conversations", ...(o["no-memories"] ? ["memories" as const] : [])]), 180), ...exam, spaceId, userId, pages: o.pages ? n("pages", 0) : undefined }));
  } else if (what === "update") {
    const cases = readChanges(evals, id);
    if (!cases.length) throw new Error("还没有更新题，先跑 changes");
    report(await runUpdates({ ...await measure(await library("whole"), 60), spaceId, userId, cases }));
  } else if (what === "growth") {
    const exam = { ...asked(), ai: ai() }, home = await library("whole", ["conversations"]), app = await App.open(home);
    const { space, days, uris } = await (async () => {
      try {
        const { id, name, kind } = await getSpace(app, spaceId), rows = await all<{ id: string; uri: string; at: string }>(app.db, "select id, uri, captured_at at from sources where space_id = ? and deleted_at is null order by captured_at", spaceId);
        if (!rows.length) throw new Error(`空间 ${spaceId} 里没有材料`);
        return { space: { id, name, kind }, days: await materialDays(app, id, new Date(o.from ?? rows[0].at.slice(0, 10)).toISOString(), new Date(o.to ?? at).toISOString()), uris: Object.fromEntries(rows.map(r => [r.id, r.uri])) };
      } finally { app.db.close(); }
    })();
    if (days.length < 2) throw new Error("这段时间里进来的材料不够两天");
    report(await runGrowth({ ...await measure(home, 180), ...exam, space, userId, weeks: weeksOf(days, n("every", 7)), uris, pages: o.pages ? n("pages", 0) : undefined }));
  } else if (what === "worth") {
    const conditions = (o.conditions ?? Object.keys(CONDITIONS).join(",")).split(",") as Condition[], unknown = conditions.filter(c => !(c in CONDITIONS));
    if (unknown.length) throw new Error(`没有这种条件：${unknown.join("、")}（可用 ${Object.keys(CONDITIONS).join("、")}）`);
    const { questions } = asked(), reader = ai();
    report(await runWorth({ ...await measure(await library("whole", ["conversations"]), 60), spaceId, ai: reader, questions, conditions, seed: n("seed", 1) }));
  } else throw new Error("要做什么：draft、points、changes 出题，zero、holdout、update、growth、worth 跑");
} finally { await drop(); }
