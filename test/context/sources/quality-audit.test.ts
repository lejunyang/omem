import { afterEach, expect, it, vi } from "vitest";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { all, one, run, type SqlParams } from "../../../src/core/db.ts";
import { levelCandidates, levelEvidence, type LevelCandidate } from "../../../src/context/sources/quality/levels.ts";
import { levelOf, levelSql, reviewLevelAudit, reviewQueue, setAttention, setNodeLevel } from "../../../src/context/sources/intake/attention.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { catalog, catalogSourceChanged, ROW_SQL } from "../../../src/context/sources/catalog.ts";
import { rmSync } from "node:fs";
import { auditCandidates, flaggedPipelines, pickSamples, pipelineStats, qualityOverview, randomPages, randomStats, updateFlags, verdictOf, type Candidate } from "../../../src/context/sources/quality/audit.ts";
import { aiText, aiTextLabel } from "../../../src/kernel/agent/ai/model-names.ts";
import { saveProbe } from "../../../src/loops/improve/probe.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { recordCheck } from "../../../src/context/wiki/verify.ts";
import { pgMode, testApp } from "../../helpers.ts";
import { postgresPlan, usesIndex } from "../../db-backends.ts";

type TestApp = ReturnType<typeof testApp>;
const apps: TestApp[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });
function setup() {
  const app = testApp();
  apps.push(app);
  return app;
}
const write = (app: TestApp, slug: string, by: { runId?: string; actor?: "agent" | "user"; kind?: string } = {}) =>
  writePage(app, "personal", slug, { meta: { title: slug, summary: "", kind: by.kind ?? "howto" }, body: `关于 ${slug} 的内容。` }, { actor: by.actor ?? "agent", runId: by.runId, commit: false });
const runOf = (app: TestApp, kind: string) => createRun(app, { userId: "owner", kind: kind as never, spaceId: "personal", title: kind }).id;
let seq = 0;
function audited(app: TestApp, pipeline: string, verdict: string, extra: { target?: string; writerRun?: string; writtenAt?: string; at?: string } = {}) {
  run(
    app.db,
    "insert into quality_audits(id, at, pipeline, space_id, target, written_at, writer_run, verdict, wrong) values(?,?,?,?,?,?,?,?,?)",
    `qa${++seq}`, extra.at ?? new Date().toISOString(), pipeline, "personal", extra.target ?? `p${seq}`, extra.writtenAt ?? new Date().toISOString(), extra.writerRun ?? null, verdict, verdict === "wrong" ? 1 : 0,
  );
}

it("calls a page wrong only for findings about facts", () => {
  const f = (kind: string) => ({ quote: "x", kind, problem: "p", basis: "b" });
  expect(verdictOf(null)).toEqual({ verdict: "unchecked", wrong: 0, style: 0 });
  expect(verdictOf([])).toEqual({ verdict: "ok", wrong: 0, style: 0 });
  expect(verdictOf([f("hedge"), f("length")])).toEqual({ verdict: "style", wrong: 0, style: 2 });
  expect(verdictOf([f("wording"), f("cite"), f("code")])).toEqual({ verdict: "wrong", wrong: 2, style: 1 });
});

it("a statement that is right with a reference beside it, or a condition missing, is a small problem", () => {
  const f = (impact: "wrong" | "ref" | "gap") => ({ quote: "x", kind: "cite", impact, problem: "p", basis: "b" });
  expect(verdictOf([f("ref"), f("gap")])).toEqual({ verdict: "style", wrong: 0, style: 2 });
  expect(verdictOf([f("ref"), f("wrong")])).toEqual({ verdict: "wrong", wrong: 1, style: 1 });
});

it("draws pages at random from everything agents wrote, checked ones included, and gives them a figure of their own", () => {
  const app = setup();
  for (const n of [1, 2, 3]) write(app, `cases/checked-${n}`, { runId: runOf(app, "wiki-write") });
  write(app, "cases/mine", { actor: "user" });
  write(app, "cases/index", { runId: runOf(app, "ingest") });
  const audit = { at: Date.now() };
  const drawn = randomPages(app, 2, null, [], () => 0.5);
  expect(drawn).toHaveLength(2);
  expect(drawn.every((c) => c.slug.startsWith("cases/checked-") && c.why === "随机抽查")).toBe(true);
  expect(randomPages(app, 9, null, drawn)).toHaveLength(1);
  expect(randomPages(app, 0)).toEqual([]);
  expect(randomPages(app, 9, ["another"])).toEqual([]);
  // A page once looked at in this version is not drawn again.
  audited(app, "wiki-write", "wrong", { target: "cases/checked-1", writtenAt: new Date(audit.at + 1000).toISOString() });
  expect(randomPages(app, 9).map((c) => c.slug).sort()).toEqual(["cases/checked-2", "cases/checked-3"]);
  expect(randomStats(app)).toEqual({ judged: 0, wrong: 0 });
  run(app.db, "update quality_audits set why = '随机抽查'");
  expect(randomStats(app)).toEqual({ judged: 1, wrong: 1 });
});

it("counts nothing from before the verdicts meant what they do now", () => {
  const app = setup();
  audited(app, "ingest", "wrong", { at: new Date(Date.now() - 3600_000).toISOString() });
  expect(pipelineStats(app)).toMatchObject([{ pipeline: "ingest", wrong: 1 }]);
  run(app.db, "insert into kv(key,value) values('quality_since', ?)", new Date(Date.now() - 60_000).toISOString());
  expect(pipelineStats(app)).toEqual([]);
  audited(app, "ingest", "ok");
  expect(pipelineStats(app)).toMatchObject([{ pipeline: "ingest", audited: 1, ok: 1, wrong: 0 }]);
});

it("takes pages whose latest version an agent wrote outside a checked writing run, once per version", () => {
  const app = setup();
  const ingest = runOf(app, "ingest");
  write(app, "cases/a", { runId: ingest });
  write(app, "cases/checked", { runId: runOf(app, "wiki-write") });
  write(app, "cases/mine", { runId: ingest });
  write(app, "cases/mine", { actor: "user" });
  write(app, "state/work", { runId: ingest, kind: "log" });
  write(app, "cases/index", { runId: ingest });
  write(app, "outside", {});
  const got = auditCandidates(app);
  expect(got.map((c) => [c.slug, c.pipeline]).sort()).toEqual([["cases/a", "ingest"], ["outside", "external"]]);
  // Looked at in this version: not again, until it is rewritten.
  audited(app, "ingest", "ok", { target: "cases/a", writtenAt: new Date(Date.now() + 1000).toISOString() });
  expect(auditCandidates(app).map((c) => c.slug)).toEqual(["outside"]);
  run(app.db, "update quality_audits set written_at = ? where target = 'cases/a'", new Date(Date.now() - 60_000).toISOString());
  expect(auditCandidates(app).map((c) => c.slug).sort()).toEqual(["cases/a", "outside"]);
  // An audit the checker did not finish does not count as looked at: once more, then no more.
  run(app.db, "update quality_audits set verdict = 'unchecked', written_at = ? where target = 'cases/a'", new Date(Date.now() + 1000).toISOString());
  expect(auditCandidates(app).map((c) => c.slug).sort()).toEqual(["cases/a", "outside"]);
  audited(app, "ingest", "unchecked", { target: "cases/a", writtenAt: new Date(Date.now() + 1000).toISOString() });
  expect(auditCandidates(app).map((c) => c.slug)).toEqual(["outside"]);
  run(app.db, "delete from quality_audits where target = 'cases/a'");
  // Older than the look-back: left alone.
  run(app.db, "update page_writes set at = ?", new Date(Date.now() - 5 * 86400_000).toISOString());
  expect(auditCandidates(app)).toEqual([]);
});

it("prioritizes split, off and open Wiki pages within the nightly and per-pipeline limits", () => {
  const app = setup();
  write(app, "popular", { runId: runOf(app, "ingest") });
  run(app.db, "insert into page_reads(space_id, slug, day, n) values('personal', 'popular', ?, 20)", new Date().toISOString().slice(0, 10));
  const finding = { kind: "cite", quote: "示例", problem: "引用不符", basis: "原文" };
  for (const status of ["passed", "off", "open"] as const) {
    const slug = status === "passed" ? "guide/start" : `guide/${status}`;
    const { id: runId } = createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "personal", title: slug, input: { brief: { slug } } });
    if (status === "passed") {
      write(app, "guide/part", { runId });
      write(app, "guide/part", { runId });
    }
    write(app, slug, { runId });
    recordCheck(app, "personal", slug, {
      runId, status, at: new Date().toISOString(), rounds: status === "open" ? 3 : status === "off" ? 0 : 1,
      open: status === "open" ? [finding, { ...finding, kind: "style" }] : [], fixed: 0, rejected: 0, restored: 0, history: [], notes: [],
    });
  }
  const cands = auditCandidates(app);
  const opts = { max: 3, perPipeline: 3, strictMax: 1, flagged: new Set<string>() };
  expect(cands.filter(c => c.pipeline === "wiki-write").map(c => [c.slug, c.rank, c.why]).sort()).toEqual([
    ["guide/off", 1, "这个空间关了核对"],
    ["guide/open", 1, "核对后仍有 2 条意见照发"],
    ["guide/part", 1, "从 guide/start 页拆出来的新页"],
  ]);
  expect(pickSamples(cands, opts).map(c => c.pipeline)).toEqual(["wiki-write", "wiki-write", "wiki-write"]);
  expect(pickSamples(cands, { ...opts, perPipeline: 1 }).map(c => c.pipeline)).toEqual(["wiki-write", "ingest"]);
  expect(pickSamples(cands, { ...opts, max: 1, flagged: new Set(["ingest"]) }).map(c => c.pipeline)).toEqual(["wiki-write", "ingest"]);
});

it("prioritizes frequently returned, unused knowledge pages within the existing audit budgets", () => {
  const app = setup();
  const at = Date.now();
  const writer = runOf(app, "wiki-write");
  const ingest = runOf(app, "ingest");
  const slugs = ["guide/one", "guide/two", "guide/three", "guide/four", "cases/example", "guide/mine"];
  for (const slug of slugs) write(app, slug, { runId: slug === "guide/one" ? writer : ingest });
  write(app, "guide/mine", { actor: "user" });
  const old = new Date(at - 40 * 86400_000).toISOString();
  run(app.db, "update page_writes set at = ?", old);
  recordCheck(app, "personal", "guide/one", { runId: writer, status: "passed", at: old, rounds: 1, open: [], fixed: 0, rejected: 0, restored: 0, history: [], notes: [] });
  audited(app, "ingest", "ok", { target: "guide/four", writtenAt: old });
  // An otherwise ineligible page enters on search history alone, even with a sibling finding.
  audited(app, "wiki-write", "wrong", { target: "guide/sibling", writerRun: writer, at: new Date(at).toISOString() });
  write(app, "guide/recent", { runId: ingest });
  const results = slugs.map(slug => ({ kind: "page", space: "personal", ref: `page:personal/${slug}` }));
  for (let i = 0; i < 10; i++) run(app.db,
    "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,results) values(?,?,'r','owner','answer','报销','q',?)",
    `s${i}`, new Date(at - i * 86400_000).toISOString(), JSON.stringify(results));
  const cands = auditCandidates(app, at);
  expect(cands.filter(c => c.rank === 1).map(c => c.slug).sort()).toEqual(["guide/one", "guide/three", "guide/two"]);
  expect(cands.find(c => c.slug === "guide/one")?.why).toContain("搜到 10 次");
  expect(cands.filter(c => c.rank !== 1).map(c => c.slug)).toEqual(["guide/recent"]);
  const opts = { max: 3, perPipeline: 1, strictMax: 1, flagged: new Set<string>() };
  expect(pickSamples(cands, opts).map(c => c.pipeline).sort()).toEqual(["ingest", "wiki-write"]);
  expect(pickSamples(cands, { ...opts, max: 1 }).map(c => c.rank)).toEqual([1]);
  expect(auditCandidates(app, at, [])).toEqual([]);
});

it("excludes edits to existing pages, page subclasses and old check records from the new Wiki samples", () => {
  const app = setup();
  const slug = "guide/start";
  const old = runOf(app, "wiki-write");
  write(app, slug, { runId: old });
  recordCheck(app, "personal", slug, { runId: old, status: "off", at: new Date().toISOString(), rounds: 0, open: [], fixed: 0, rejected: 0, restored: 0, history: [], notes: [] });
  write(app, "guide/existing", { actor: "user" });
  const { id: runId } = createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "personal", title: slug, input: { brief: { slug } } });
  for (const page of [slug, "guide/existing", "state/work", "cases/example"]) write(app, page, { runId });
  write(app, "guide/profile", { runId, kind: "person" });
  expect(auditCandidates(app)).toEqual([]);
});

it("puts first the other pages of a run that got one wrong or was corrected by the owner, then pages that are read", () => {
  const app = setup();
  const bad = runOf(app, "ingest");
  const fixed = runOf(app, "digest");
  const plain = runOf(app, "ingest");
  write(app, "cases/sibling", { runId: bad });
  audited(app, "ingest", "wrong", { target: "cases/gone", writerRun: bad });
  write(app, "cases/corrected", { runId: fixed });
  run(app.db, "update page_writes set at = ? where slug = 'cases/corrected'", new Date(Date.now() - 3600_000).toISOString());
  write(app, "cases/corrected", { actor: "user" });
  write(app, "cases/same-run", { runId: fixed });
  write(app, "cases/read", { runId: plain });
  write(app, "cases/unread", { runId: plain });
  run(app.db, "insert into page_reads(space_id, slug, day, n) values('personal', 'cases/read', ?, 4)", new Date().toISOString().slice(0, 10));
  const by = new Map(auditCandidates(app).map((c) => [c.slug, c]));
  expect(by.get("cases/sibling")).toMatchObject({ rank: 0 });
  expect(by.get("cases/same-run")).toMatchObject({ rank: 1 });
  expect(by.get("cases/read")).toMatchObject({ rank: 2, reads: 4 });
  expect(by.get("cases/unread")).toMatchObject({ rank: 3 });
  // The owner's own version is not a candidate.
  expect(by.has("cases/corrected")).toBe(false);
});

it("samples within the nightly budget, a few per kind of run, and everything of a flagged kind", () => {
  const c = (slug: string, pipeline: string, rank = 3, reads = 0): Candidate => ({ spaceId: "personal", slug, writtenAt: "", pipeline, runId: null, ai: "", reads, rank, why: "随机抽到" });
  const cands = [
    ...Array.from({ length: 6 }, (_, i) => c(`i${i}`, "ingest")),
    ...Array.from({ length: 3 }, (_, i) => c(`l${i}`, "wiki-lint")),
    c("read", "ingest", 2, 9),
    c("s1", "ingest", 0),
    c("s2", "ingest", 0),
    c("s3", "ingest", 0),
  ];
  const opts = { max: 6, perPipeline: 2, strictMax: 4, flagged: new Set<string>() };
  const got = pickSamples(cands, opts, () => 0.5).map((x) => x.slug);
  // Siblings of a wrong page go in whatever the per-kind cap; they count towards it, so nothing more of that kind tonight.
  expect(got.slice(0, 3)).toEqual(["s1", "s2", "s3"]);
  expect(got).toHaveLength(5);
  expect(got.filter((s) => s.startsWith("i") || s === "read")).toEqual([]);
  expect(got.filter((s) => s.startsWith("l"))).toHaveLength(2);
  // Without siblings: the read page first, then two per kind at most.
  const plain = pickSamples(cands.filter((x) => x.rank > 0), opts, () => 0.5).map((x) => x.slug);
  expect(plain[0]).toBe("read");
  expect(plain.filter((s) => s.startsWith("i") || s === "read")).toHaveLength(2);
  expect(plain.filter((s) => s.startsWith("l"))).toHaveLength(2);
  // A flagged kind is looked at in full, up to its own budget, and does not use up the others'.
  const strict = pickSamples(cands.filter((x) => x.rank > 0), { ...opts, flagged: new Set(["ingest"]) }, () => 0.5);
  expect(strict.filter((x) => x.pipeline === "ingest")).toHaveLength(4);
  expect(strict.filter((x) => x.pipeline === "wiki-lint")).toHaveLength(2);
  expect(strict.find((x) => x.pipeline === "ingest" && x.rank === 3)?.why).toContain("加严");
});

it("flags a kind of run when too many of its pages are wrong, and lifts the flag when it is back", () => {
  const app = setup();
  for (let i = 0; i < 3; i++) audited(app, "ingest", "wrong");
  for (let i = 0; i < 2; i++) audited(app, "ingest", "ok");
  // Not enough judged yet (minSamples 6); unchecked pages do not count.
  audited(app, "ingest", "unchecked");
  expect(updateFlags(app).flagged).toEqual([]);
  audited(app, "ingest", "style");
  const first = updateFlags(app);
  expect(first.flagged).toEqual(["ingest"]);
  expect(first.added[0]).toMatchObject({ pipeline: "ingest", wrong: 3, ok: 2, style: 1, unchecked: 1 });
  expect(pipelineStats(app).find((s) => s.pipeline === "ingest")).toMatchObject({ accuracy: 0.5, flagged: true });
  // Said once, kept while it stays low.
  expect(updateFlags(app).added).toEqual([]);
  for (let i = 0; i < 10; i++) audited(app, "ingest", "ok");
  const later = updateFlags(app);
  expect(later.cleared.map((s) => s.pipeline)).toEqual(["ingest"]);
  expect(flaggedPipelines(app)).toEqual([]);
});

const doc = (app: TestApp, path: string, text = "示例材料正文") => upsertSource(app, { spaceId: "personal", kind: "doc", uri: path, title: path, text }).id;
function levelRecord(app: TestApp, c: LevelCandidate, verdict: "ok" | "wrong" | "unchecked" = "wrong") {
  const id = `level-audit-${++seq}`;
  run(app.db, `insert into quality_audits(id,at,pipeline,space_id,target,written_at,verdict,category,level,suggested_level,review_reason,wrong)
    values(?,?,?,?,?,?,?,'level',?,'normal','材料仍有日常使用价值',?)`, id, new Date().toISOString(), c.pipeline, c.spaceId, c.target, c.writtenAt, verdict, c.level, verdict === "wrong" ? 1 : 0);
  return id;
}

it("samples folders before documents, hiding levels before others, larger folders then newer decisions, within the cap", () => {
  const app = setup();
  const writer = runOf(app, "ingest");
  const a = doc(app, "large/a.md"), b = doc(app, "large/b.md"), c = doc(app, "small/c.md");
  const d = doc(app, "focus/d.md"), mine = doc(app, "owner/e.md");
  setNodeLevel(app, "personal", "dir:large", "reference", "agent", { runId: writer });
  setNodeLevel(app, "personal", "dir:small", "ignore", "agent");
  setNodeLevel(app, "personal", "dir:focus", "focus", "agent");
  setNodeLevel(app, "personal", "dir:owner", "ignore", "owner");
  setAttention(app, [a, b], "focus", "agent");
  setAttention(app, [c], "ignore", "agent");
  setAttention(app, [d], "reference", "agent", { reason: "历史背景", runId: writer });
  setAttention(app, [mine], "ignore", "owner");
  run(app.db, "update sources set attention_at = '2026-11-15T02:00:00Z' where id = ?", c);
  run(app.db, "update sources set attention_at = '2026-11-15T01:00:00Z' where id = ?", d);
  const picked = levelCandidates(app);
  expect(picked.map((r) => r.key)).toEqual(["dir:large", "dir:small", "dir:focus", c, d, expect.any(String)]);
  expect(picked[0]).toMatchObject({ sources: 2, pipeline: "ingest" });
  expect(picked[1]).toMatchObject({ sources: 1, pipeline: "level" });
  expect(picked.find((r) => r.key === d)).toMatchObject({ pipeline: "ingest", reason: "历史背景" });
  expect(levelCandidates(app, 2).map((r) => r.key)).toEqual(["dir:large", "dir:small"]);
  expect(levelCandidates(app, 100).some((r) => r.key === mine || r.key === "dir:owner")).toBe(false);
  app.config.quality.audit.levels = 0;
  expect(levelCandidates(app)).toEqual([]);
});

it("audits each decision once including legacy timestamps and unchecked results, and picks a changed decision again", () => {
  const app = setup();
  const id = doc(app, "legacy/a.md");
  setAttention(app, [id], "ignore", "agent");
  run(app.db, "update sources set attention_at = null where id = ?", id);
  setNodeLevel(app, "personal", "dir:legacy", "reference", "agent");
  for (const c of levelCandidates(app)) levelRecord(app, c, "unchecked");
  expect(levelCandidates(app)).toEqual([]);
  setAttention(app, [id], "focus", "agent");
  expect(levelCandidates(app).map((r) => r.key)).toEqual([id]);
  const c = levelCandidates(app)[0];
  levelRecord(app, c, "ok");
  expect(levelCandidates(app)).toEqual([]);
  setNodeLevel(app, "personal", "dir:legacy", "ignore", "agent");
  expect(levelCandidates(app).map((r) => r.key)).toEqual(["dir:legacy"]);
  levelRecord(app, levelCandidates(app)[0], "ok");
  // Direct legacy writes (for example merging duplicate copies) also get a fresh timestamp.
  run(app.db, "update sources set attention = 'reference' where id = ?", id);
  expect(levelCandidates(app).map((r) => r.key)).toEqual([id]);
});

it.each(["source", "node"] as const)("lets the owner accept or keep a wrong %s level and ignores superseded suggestions", (type) => {
  const app = setup();
  const id = doc(app, "review/a.md");
  const key = type === "source" ? id : "dir:review";
  const set = (level: "ignore" | "focus") => type === "source" ? setAttention(app, [id], level, "agent") : setNodeLevel(app, "personal", key, level, "agent");
  set("ignore");
  const a = levelRecord(app, levelCandidates(app)[0]);
  expect(reviewQueue(app, "personal").levels.find((r) => r.key === key)).toMatchObject({ auditId: a, suggestedLevel: "normal", reviewReason: "材料仍有日常使用价值" });
  set("focus");
  expect(reviewQueue(app, "personal").levels.some((r) => r.auditId === a)).toBe(false);
  expect(() => reviewLevelAudit(app, "personal", a, "accept")).toThrow("原定级已变化");
  // A current suggestion can be kept: same level, now owned, no queue entry.
  const kept = levelRecord(app, levelCandidates(app)[0]);
  reviewLevelAudit(app, "personal", kept, "keep");
  expect(reviewQueue(app, "personal").levels).toEqual([]);
  expect(levelOf(app, id, type === "node")).toMatchObject({ level: "focus", by: "owner" });
  // A separate decision exercises acceptance without overriding that owner's choice.
  const next = doc(app, "accept/b.md");
  if (type === "source") setAttention(app, [next], "ignore", "agent");
  else setNodeLevel(app, "personal", "dir:accept", "ignore", "agent");
  const accepted = levelRecord(app, levelCandidates(app)[0]);
  reviewLevelAudit(app, "personal", accepted, "accept");
  expect(levelOf(app, next, type === "node")).toMatchObject({ level: "normal", by: "owner" });
  expect(one(app.db, `select ${levelSql()} level from sources s where s.id = ?`, next)).toMatchObject({ level: null });
  expect(reviewQueue(app, "personal").levels).toEqual([]);
  expect(() => reviewLevelAudit(app, "personal", accepted, "accept")).toThrow();
});

it("uses bounded source evidence and 15 titles spread over a folder, updating nested membership after arrivals and moves", () => {
  const app = setup();
  const ids = Array.from({ length: 30 }, (_, i) => doc(app, `spread/sub/${String(i).padStart(2, '0')}.md`, "正文".repeat(5000)));
  setNodeLevel(app, "personal", "dir:spread", "ignore", "agent");
  setNodeLevel(app, "personal", "dir:spread/sub", "reference", "agent");
  let picked = levelCandidates(app);
  expect(picked.map((r) => r.sources)).toEqual([30, 30]);
  const evidence = levelEvidence(app, picked[0]);
  expect(evidence.split("\n").filter((s) => s.startsWith("- "))).toHaveLength(15);
  expect(evidence).toContain("00.md");
  expect(evidence).toContain("29.md");
  doc(app, "spread/new.md");
  run(app.db, "update sources set uri = 'elsewhere/a.md' where id = ?", ids[0]);
  // Written around upsertSource: the cached tree is told, as every such write in src does.
  catalogSourceChanged(app, ids[0]);
  picked = levelCandidates(app);
  expect(picked.find((r) => r.key === "dir:spread")?.sources).toBe(30);
  expect(picked.find((r) => r.key === "dir:spread/sub")?.sources).toBe(29);
  setAttention(app, [ids[1]], "ignore", "agent");
  const source = levelCandidates(app).find((r) => r.key === ids[1])!;
  expect(levelEvidence(app, source).length).toBeLessThan(4500);
  expect(all(app.db, "select name from sqlite_master where name glob 'source_catalog_*'")).toEqual([]);
});

it("shows the writer's and the checker's AI by name on the quality page, and keeps their IDs in the record", () => {
  const app = setup();
  saveProbe(app, "codex-cli", { at: "", agent: "示例后端", models: ["71110001"], efforts: [], modelNames: { "71110001": "GPT 6.2 Sol" } });
  const add = (writer: string, checker: string) => {
    const id = `qa${++seq}`;
    run(app.db, "insert into quality_audits(id, at, pipeline, space_id, target, written_at, writer_ai, checker_ai, verdict, wrong) values(?,?,?,?,?,?,?,?,?,?)",
      id, new Date().toISOString(), "ingest", "personal", `p${seq}`, new Date().toISOString(), writer, checker, "ok", 0);
    return id;
  };
  const ids = add("codex-cli · 71110001", "codex · 71110001");
  // An older checker line had the model's name already; a lone part is a model, or a backend that goes by it.
  const older = add("71110001", "codex-cli · GPT 6.2 Sol");
  const shown = (id: string) => qualityOverview(app).recent.find((a) => a.id === id)!;
  expect(shown(ids)).toMatchObject({ writerAi: "codex-cli · 71110001", writerAiLabel: "Codex (CLI) · GPT 6.2 Sol", checkerAiLabel: "Codex (ACP) · GPT 6.2 Sol" });
  expect(shown(older)).toMatchObject({ writerAiLabel: "GPT 6.2 Sol", checkerAiLabel: "Codex (CLI) · GPT 6.2 Sol" });
  expect(aiTextLabel("codex-cli")).toBe("Codex (CLI)");
  expect(aiText({ profile: "codex-cli", model: "71110001" })).toBe("codex-cli · 71110001");
  // The record keeps the IDs.
  expect(one(app.db, "select writer_ai, checker_ai from quality_audits where id = ?", ids)).toEqual({ writer_ai: "codex-cli · 71110001", checker_ai: "codex · 71110001" });
});

it("aggregates level accuracy across writer pipelines in the same window without tightening them", () => {
  const app = setup();
  const id = doc(app, "figures.md");
  setAttention(app, [id], "ignore", "agent");
  const c = levelCandidates(app)[0];
  for (let i = 0; i < 6; i++) levelRecord(app, { ...c, pipeline: i % 2 ? "ingest" : "digest" }, i < 3 ? "wrong" : i < 5 ? "ok" : "unchecked");
  const expired = levelRecord(app, c, "wrong");
  run(app.db, "update quality_audits set at = '2000-01-01' where id = ?", expired);
  expect(pipelineStats(app)).toEqual([expect.objectContaining({ pipeline: "level", audited: 6, wrong: 3, unchecked: 1, accuracy: 0.4, flagged: false })]);
  app.config.quality.audit.minSamples = 1;
  expect(updateFlags(app).flagged).toEqual([]);
  expect(one(app.db, "select pipeline from quality_audits where id = ?", expired)).toMatchObject({ pipeline: "level" });
});

it("bounds a nightly pass over 100k sources, sharing one catalog across four folders and reading only sampled titles", () => {
  const app = setup();
  run(app.db, `with recursive n(i) as (values(1) union all select i+1 from n where i<100000)
    insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,attention,attention_by,attention_at)
    select 'large-'||i,'personal','doc','library/' || case when i%2=0 then 'a/' else 'b/' end || case when i%4=0 then 'deep/' else '' end || i||'.md',
      '示例材料 '||i,'hash','示例正文',datetime('now'),datetime('now'),
      case when i%14=0 then 'ignore' else null end, case when i%14=0 then 'agent' else 'owner' end,datetime('now') from n`);
  // Seed decisions without warming the catalog: measure the cold nightly pass, not setting levels.
  for (const [key, level] of [['dir:library', 'reference'], ['dir:library/a', 'ignore'], ['dir:library/b', 'normal'], ['dir:library/a/deep', 'focus']])
    run(app.db, "insert into source_node_levels(space_id,node_key,level,by,updated_at) values('personal',?,?,'agent',?)", key, level, new Date().toISOString());
  const prepare = app.db.prepare.bind(app.db);
  let documentRows = 0;
  let titleRows = 0;
  let titleIds = 0;
  let titleQuery: [string, SqlParams] | undefined;
  const queries = vi.spyOn(app.db, 'prepare').mockImplementation((sql) => {
    const stmt = prepare(sql);
    const documents = sql.includes('from sources s left join runs');
    const titles = sql.startsWith('select s.id, s.title from json_each(?)');
    if (documents || titles) {
      const read = stmt.all.bind(stmt);
      vi.spyOn(stmt, 'all').mockImplementation((...params) => {
        const rows = read(...params);
        if (documents) documentRows += rows.length;
        else {
          titleRows += rows.length;
          titleIds += JSON.parse(String(params[0])).length;
          // PostgreSQL: the statement is planned after the pass, outside this spy.
          if (pgMode) titleQuery = [sql, params];
          else {
            const plan = prepare('explain query plan ' + sql).all(...params).map((r) => String(r.detail));
            expect(plan.some((detail) => detail.includes('sqlite_autoindex_sources_1 (id=?)'))).toBe(true);
            expect(plan.some((detail) => detail.includes('sources_space'))).toBe(false);
          }
        }
        return rows;
      });
    }
    return stmt;
  });
  const start = performance.now();
  catalog(app, 'personal');
  const built = performance.now();
  const picked = levelCandidates(app);
  const chosen = performance.now();
  const evidence = levelEvidence(app, picked[0]);
  const finished = performance.now();
  expect(picked).toHaveLength(6);
  expect(picked[0]).toMatchObject({ key: "dir:library", sources: 100000 });
  expect(picked.filter((c) => c.type === 'node')).toHaveLength(4);
  expect(picked[0].path).toBe('library');
  expect(documentRows).toBe(2);
  expect(titleRows).toBe(15);
  expect(titleIds).toBe(15);
  if (titleQuery) {
    const pg = postgresPlan(app.db, titleQuery[0], titleQuery[1], ['sources_pkey'])!;
    expect(usesIndex(pg, 'sources_pkey'), pg).toBe(true);
    expect(pg).not.toContain('sources_space');
  }
  expect(queries.mock.calls.filter(([sql]) => sql.startsWith(ROW_SQL))).toHaveLength(1);
  expect(evidence.split("\n").filter((s) => s.startsWith("- "))).toHaveLength(15);
  expect(finished - start).toBeLessThan(10000);
  console.info(`定级审计规模：100000 材料、4 个目录、7142 个单篇定级；冷目录构建 ${(built - start).toFixed(1)} ms；选样 ${(chosen - built).toFixed(1)} ms；15 个标题 ${(finished - chosen).toFixed(1)} ms；主线程合计 ${(finished - start).toFixed(1)} ms`);
  // A folder-only budget never queries single-document candidates.
  queries.mockClear();
  expect(levelCandidates(app, 2).map((c) => c.type)).toEqual(['node', 'node']);
  expect(queries.mock.calls.some(([sql]) => sql.includes('from sources s left join runs'))).toBe(false);
});
