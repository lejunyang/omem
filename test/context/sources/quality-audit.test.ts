import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, expect, it, vi } from "vitest";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import * as db from "../../../src/core/db.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { levelCandidates, levelEvidence, type LevelCandidate } from "../../../src/context/sources/quality/levels.ts";
import { levelOf, reviewLevelAudit, reviewQueue, setAttention, setNodeLevel } from "../../../src/context/sources/intake/attention.ts";
import { levelSql } from "../../../src/context/sources/intake/level-sql.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { catalog, catalogSourceChanged, ROW_SQL } from "../../../src/context/sources/catalog.ts";
import { rmSync } from "node:fs";
import { auditCandidates, flaggedPipelines, pickSamples, pipelineStats, qualityOverview, randomPages, randomStats, updateFlags, verdictOf, type Candidate } from "../../../src/context/sources/quality/audit.ts";
import { aiText, aiTextLabel } from "../../../src/kernel/agent/ai/model-names.ts";
import { saveProbe } from "../../../src/loops/improve/probe.ts";
import { pageBase, writePage } from "../../../src/context/wiki/store.ts";
import { recordCheck } from "../../../src/context/wiki/verify.ts";
import { advanceAndWait, testApp } from "../../helpers.ts";
import { queryPlan } from "../../db-backends.ts";
import { testBackend } from "../../test-database.ts";

type TestApp = Awaited<ReturnType<typeof testApp>>;
const apps: TestApp[] = [];
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });
async function setup() {
  const app = await testApp();
  apps.push(app);
  return app;
}
const write = (app: TestApp, slug: string, by: { runId?: string; actor?: "agent" | "user"; kind?: string } = {}) =>
  writePage(app, "personal", slug, { meta: { title: slug, summary: "", kind: by.kind ?? "howto" }, body: `关于 ${slug} 的内容。` }, { base: pageBase(app, "personal", slug), actor: by.actor ?? "agent", runId: by.runId, commit: false });
const runOf = async (app: TestApp, kind: string) => (await createRun(app, { userId: "owner", kind: kind as never, spaceId: "personal", title: kind })).id;
let seq = 0;
async function audited(app: TestApp, pipeline: string, verdict: string, extra: { target?: string; writerRun?: string; writtenAt?: string; at?: string } = {}) {
  await run(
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

it("draws pages at random from everything agents wrote, checked ones included, and gives them a figure of their own", async () => {
  const app = await setup();
  for (const n of [1, 2, 3]) await write(app, `cases/checked-${n}`, { runId: await runOf(app, "wiki-write") });
  await write(app, "cases/mine", { actor: "user" });
  await write(app, "cases/index", { runId: await runOf(app, "ingest") });
  const audit = { at: Date.now() };
  const drawn = await randomPages(app, 2, null, [], () => 0.5);
  expect(drawn).toHaveLength(2);
  expect(drawn.every((c) => c.slug.startsWith("cases/checked-") && c.why === "随机抽查")).toBe(true);
  expect(await randomPages(app, 9, null, drawn)).toHaveLength(1);
  expect(await randomPages(app, 0)).toEqual([]);
  expect(await randomPages(app, 9, ["another"])).toEqual([]);
  // A page once looked at in this version is not drawn again.
  await audited(app, "wiki-write", "wrong", { target: "cases/checked-1", writtenAt: new Date(audit.at + 1000).toISOString() });
  expect((await randomPages(app, 9)).map((c) => c.slug).sort()).toEqual(["cases/checked-2", "cases/checked-3"]);
  expect(await randomStats(app)).toEqual({ judged: 0, wrong: 0 });
  await run(app.db, "update quality_audits set why = '随机抽查'");
  expect(await randomStats(app)).toEqual({ judged: 1, wrong: 1 });
});

it("counts nothing from before the verdicts meant what they do now", async () => {
  const app = await setup();
  await audited(app, "ingest", "wrong", { at: new Date(Date.now() - 3600_000).toISOString() });
  expect(await pipelineStats(app)).toMatchObject([{ pipeline: "ingest", wrong: 1 }]);
  await run(app.db, "insert into kv(key,value) values('quality_since', ?)", new Date(Date.now() - 60_000).toISOString());
  expect(await pipelineStats(app)).toEqual([]);
  await audited(app, "ingest", "ok");
  expect(await pipelineStats(app)).toMatchObject([{ pipeline: "ingest", audited: 1, ok: 1, wrong: 0 }]);
});

it("takes pages whose latest version an agent wrote outside a checked writing run, once per version", async () => {
  const app = await setup();
  const ingest = await runOf(app, "ingest");
  await write(app, "cases/a", { runId: ingest });
  await write(app, "cases/checked", { runId: await runOf(app, "wiki-write") });
  await write(app, "cases/mine", { runId: ingest });
  await write(app, "cases/mine", { actor: "user" });
  await write(app, "state/work", { runId: ingest, kind: "log" });
  await write(app, "cases/index", { runId: ingest });
  await write(app, "outside", {});
  const got = await auditCandidates(app);
  expect(got.map((c) => [c.slug, c.pipeline]).sort()).toEqual([["cases/a", "ingest"], ["outside", "external"]]);
  // Looked at in this version: not again, until it is rewritten.
  await audited(app, "ingest", "ok", { target: "cases/a", writtenAt: new Date(Date.now() + 1000).toISOString() });
  expect((await auditCandidates(app)).map((c) => c.slug)).toEqual(["outside"]);
  await run(app.db, "update quality_audits set written_at = ? where target = 'cases/a'", new Date(Date.now() - 60_000).toISOString());
  expect((await auditCandidates(app)).map((c) => c.slug).sort()).toEqual(["cases/a", "outside"]);
  // An audit the checker did not finish does not count as looked at: once more, then no more.
  await run(app.db, "update quality_audits set verdict = 'unchecked', written_at = ? where target = 'cases/a'", new Date(Date.now() + 1000).toISOString());
  expect((await auditCandidates(app)).map((c) => c.slug).sort()).toEqual(["cases/a", "outside"]);
  await audited(app, "ingest", "unchecked", { target: "cases/a", writtenAt: new Date(Date.now() + 1000).toISOString() });
  expect((await auditCandidates(app)).map((c) => c.slug)).toEqual(["outside"]);
  await run(app.db, "delete from quality_audits where target = 'cases/a'");
  // Older than the look-back: left alone.
  await run(app.db, "update page_writes set at = ?", new Date(Date.now() - 5 * 86400_000).toISOString());
  expect(await auditCandidates(app)).toEqual([]);
});

it("prioritizes split, off and open Wiki pages within the nightly and per-pipeline limits", async () => {
  const app = await setup();
  await write(app, "popular", { runId: await runOf(app, "ingest") });
  await run(app.db, "insert into page_reads(space_id, slug, day, n) values('personal', 'popular', ?, 20)", new Date().toISOString().slice(0, 10));
  const finding = { kind: "cite", quote: "示例", problem: "引用不符", basis: "原文" };
  for (const status of ["passed", "off", "open"] as const) {
    const slug = status === "passed" ? "guide/start" : `guide/${status}`;
    const { id: runId } = await createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "personal", title: slug, input: { brief: { slug } } });
    if (status === "passed") {
      await write(app, "guide/part", { runId });
      await write(app, "guide/part", { runId });
    }
    await write(app, slug, { runId });
    await recordCheck(app, "personal", slug, {
      runId, status, at: new Date().toISOString(), rounds: status === "open" ? 3 : status === "off" ? 0 : 1,
      open: status === "open" ? [finding, { ...finding, kind: "style" }] : [], fixed: 0, rejected: 0, restored: 0, history: [], notes: [],
    });
  }
  const cands = await auditCandidates(app);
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

it("prioritizes frequently returned, unused knowledge pages within the existing audit budgets", async () => {
  const app = await setup();
  const at = Date.now();
  const writer = await runOf(app, "wiki-write");
  const ingest = await runOf(app, "ingest");
  const slugs = ["guide/one", "guide/two", "guide/three", "guide/four", "cases/example", "guide/mine"];
  for (const slug of slugs) await write(app, slug, { runId: slug === "guide/one" ? writer : ingest });
  await write(app, "guide/mine", { actor: "user" });
  const old = new Date(at - 40 * 86400_000).toISOString();
  await run(app.db, "update page_writes set at = ?", old);
  await recordCheck(app, "personal", "guide/one", { runId: writer, status: "passed", at: old, rounds: 1, open: [], fixed: 0, rejected: 0, restored: 0, history: [], notes: [] });
  await audited(app, "ingest", "ok", { target: "guide/four", writtenAt: old });
  // An otherwise ineligible page enters on search history alone, even with a sibling finding.
  await audited(app, "wiki-write", "wrong", { target: "guide/sibling", writerRun: writer, at: new Date(at).toISOString() });
  await write(app, "guide/recent", { runId: ingest });
  const results = slugs.map(slug => ({ kind: "page", space: "personal", ref: `page:personal/${slug}` }));
  for (let i = 0; i < 10; i++) await run(app.db,
    "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,results) values(?,?,'r','owner','answer','报销','q',?)",
    `s${i}`, new Date(at - i * 86400_000).toISOString(), JSON.stringify(results));
  const cands = await auditCandidates(app, at);
  expect(cands.filter(c => c.rank === 1).map(c => c.slug).sort()).toEqual(["guide/one", "guide/three", "guide/two"]);
  expect(cands.find(c => c.slug === "guide/one")?.why).toContain("搜到 10 次");
  expect(cands.filter(c => c.rank !== 1).map(c => c.slug)).toEqual(["guide/recent"]);
  const opts = { max: 3, perPipeline: 1, strictMax: 1, flagged: new Set<string>() };
  expect(pickSamples(cands, opts).map(c => c.pipeline).sort()).toEqual(["ingest", "wiki-write"]);
  expect(pickSamples(cands, { ...opts, max: 1 }).map(c => c.rank)).toEqual([1]);
  expect(await auditCandidates(app, at, [])).toEqual([]);
});

it("excludes edits to existing pages, page subclasses and old check records from the new Wiki samples", async () => {
  const app = await setup();
  const slug = "guide/start";
  const old = await runOf(app, "wiki-write");
  await write(app, slug, { runId: old });
  await recordCheck(app, "personal", slug, { runId: old, status: "off", at: new Date().toISOString(), rounds: 0, open: [], fixed: 0, rejected: 0, restored: 0, history: [], notes: [] });
  await write(app, "guide/existing", { actor: "user" });
  const { id: runId } = await createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "personal", title: slug, input: { brief: { slug } } });
  for (const page of [slug, "guide/existing", "state/work", "cases/example"]) await write(app, page, { runId });
  await write(app, "guide/profile", { runId, kind: "person" });
  expect(await auditCandidates(app)).toEqual([]);
});

it("puts first the other pages of a run that got one wrong or was corrected by the owner, then pages that are read", async () => {
  const app = await setup();
  const bad = await runOf(app, "ingest");
  const fixed = await runOf(app, "digest");
  const plain = await runOf(app, "ingest");
  await write(app, "cases/sibling", { runId: bad });
  await audited(app, "ingest", "wrong", { target: "cases/gone", writerRun: bad });
  await write(app, "cases/corrected", { runId: fixed });
  await run(app.db, "update page_writes set at = ? where slug = 'cases/corrected'", new Date(Date.now() - 3600_000).toISOString());
  await write(app, "cases/corrected", { actor: "user" });
  await write(app, "cases/same-run", { runId: fixed });
  await write(app, "cases/read", { runId: plain });
  await write(app, "cases/unread", { runId: plain });
  await run(app.db, "insert into page_reads(space_id, slug, day, n) values('personal', 'cases/read', ?, 4)", new Date().toISOString().slice(0, 10));
  const by = new Map((await auditCandidates(app)).map((c) => [c.slug, c]));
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

it("flags a kind of run when too many of its pages are wrong, and lifts the flag when it is back", async () => {
  const app = await setup();
  for (let i = 0; i < 3; i++) await audited(app, "ingest", "wrong");
  for (let i = 0; i < 2; i++) await audited(app, "ingest", "ok");
  // Not enough judged yet (minSamples 6); unchecked pages do not count.
  await audited(app, "ingest", "unchecked");
  expect((await updateFlags(app)).flagged).toEqual([]);
  await audited(app, "ingest", "style");
  const first = await updateFlags(app);
  expect(first.flagged).toEqual(["ingest"]);
  expect(first.added[0]).toMatchObject({ pipeline: "ingest", wrong: 3, ok: 2, style: 1, unchecked: 1 });
  expect((await pipelineStats(app)).find((s) => s.pipeline === "ingest")).toMatchObject({ accuracy: 0.5, flagged: true });
  // Said once, kept while it stays low.
  expect((await updateFlags(app)).added).toEqual([]);
  for (let i = 0; i < 10; i++) await audited(app, "ingest", "ok");
  const later = await updateFlags(app);
  expect(later.cleared.map((s) => s.pipeline)).toEqual(["ingest"]);
  expect(await flaggedPipelines(app)).toEqual([]);
});

const doc = async (app: TestApp, path: string, text = "示例材料正文") => (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: path, title: path, text })).id;
async function levelRecord(app: TestApp, c: LevelCandidate, verdict: "ok" | "wrong" | "unchecked" = "wrong") {
  const id = `level-audit-${++seq}`;
  await run(app.db, `insert into quality_audits(id,at,pipeline,space_id,target,written_at,verdict,category,level,suggested_level,review_reason,wrong)
    values(?,?,?,?,?,?,?,'level',?,'normal','材料仍有日常使用价值',?)`, id, new Date().toISOString(), c.pipeline, c.spaceId, c.target, c.writtenAt, verdict, c.level, verdict === "wrong" ? 1 : 0);
  return id;
}

it("samples folders before documents, hiding levels before others, larger folders then newer decisions, within the cap", async () => {
  const app = await setup();
  const writer = await runOf(app, "ingest");
  const a = await doc(app, "large/a.md"), b = await doc(app, "large/b.md"), c = await doc(app, "small/c.md");
  const d = await doc(app, "focus/d.md"), mine = await doc(app, "owner/e.md");
  await setNodeLevel(app, "personal", "dir:large", "reference", "agent", { runId: writer });
  await setNodeLevel(app, "personal", "dir:small", "ignore", "agent");
  await setNodeLevel(app, "personal", "dir:focus", "focus", "agent");
  await setNodeLevel(app, "personal", "dir:owner", "ignore", "owner");
  await setAttention(app, [a, b], "focus", "agent");
  await setAttention(app, [c], "ignore", "agent");
  await setAttention(app, [d], "reference", "agent", { reason: "历史背景", runId: writer });
  await setAttention(app, [mine], "ignore", "owner");
  await run(app.db, "update sources set attention_at = '2026-11-15T02:00:00Z' where id = ?", c);
  await run(app.db, "update sources set attention_at = '2026-11-15T01:00:00Z' where id = ?", d);
  const picked = await levelCandidates(app);
  expect(picked.map((r) => r.key)).toEqual(["dir:large", "dir:small", "dir:focus", c, d, expect.any(String)]);
  expect(picked[0]).toMatchObject({ sources: 2, pipeline: "ingest" });
  expect(picked[1]).toMatchObject({ sources: 1, pipeline: "level" });
  expect(picked.find((r) => r.key === d)).toMatchObject({ pipeline: "ingest", reason: "历史背景" });
  expect((await levelCandidates(app, 2)).map((r) => r.key)).toEqual(["dir:large", "dir:small"]);
  expect((await levelCandidates(app, 100)).some((r) => r.key === mine || r.key === "dir:owner")).toBe(false);
  app.config.quality.audit.levels = 0;
  expect(await levelCandidates(app)).toEqual([]);
});

it("audits each decision once including legacy timestamps and unchecked results, and picks a changed decision again", async () => {
  const app = await setup();
  const id = await doc(app, "legacy/a.md");
  await setAttention(app, [id], "ignore", "agent");
  await run(app.db, "update sources set attention_at = null where id = ?", id);
  await setNodeLevel(app, "personal", "dir:legacy", "reference", "agent");
  for (const c of await levelCandidates(app)) await levelRecord(app, c, "unchecked");
  expect(await levelCandidates(app)).toEqual([]);
  await setAttention(app, [id], "focus", "agent");
  expect((await levelCandidates(app)).map((r) => r.key)).toEqual([id]);
  const c = (await levelCandidates(app))[0];
  await levelRecord(app, c, "ok");
  expect(await levelCandidates(app)).toEqual([]);
  await setNodeLevel(app, "personal", "dir:legacy", "ignore", "agent");
  expect((await levelCandidates(app)).map((r) => r.key)).toEqual(["dir:legacy"]);
  await levelRecord(app, (await levelCandidates(app))[0], "ok");
  // Direct legacy writes (for example merging duplicate copies) also get a fresh timestamp.
  await run(app.db, "update sources set attention = 'reference' where id = ?", id);
  expect((await levelCandidates(app)).map((r) => r.key)).toEqual([id]);
});

it.each(["source", "node"] as const)("lets the owner accept or keep a wrong %s level and ignores superseded suggestions", async (type) => {
  const app = await setup();
  const id = await doc(app, "review/a.md");
  const key = type === "source" ? id : "dir:review";
  const set = async (level: "ignore" | "focus") => type === "source" ? await setAttention(app, [id], level, "agent") : await setNodeLevel(app, "personal", key, level, "agent");
  await set("ignore");
  const a = await levelRecord(app, (await levelCandidates(app))[0]);
  expect((await reviewQueue(app, "personal")).levels.find((r) => r.key === key)).toMatchObject({ auditId: a, suggestedLevel: "normal", reviewReason: "材料仍有日常使用价值" });
  await set("focus");
  expect((await reviewQueue(app, "personal")).levels.some((r) => r.auditId === a)).toBe(false);
  await expect(() => reviewLevelAudit(app, "personal", a, "accept")).rejects.toThrow("原定级已变化");
  // A current suggestion can be kept: same level, now owned, no queue entry.
  const kept = await levelRecord(app, (await levelCandidates(app))[0]);
  await reviewLevelAudit(app, "personal", kept, "keep");
  expect((await reviewQueue(app, "personal")).levels).toEqual([]);
  expect(await levelOf(app, id, type === "node")).toMatchObject({ level: "focus", by: "owner" });
  // A separate decision exercises acceptance without overriding that owner's choice.
  if (type === "node") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const next = await doc(app, "accept/b.md");
  if (type === "source") await setAttention(app, [next], "ignore", "agent");
  else await setNodeLevel(app, "personal", "dir:accept", "ignore", "agent");
  const accepted = await levelRecord(app, (await levelCandidates(app))[0]);
  await reviewLevelAudit(app, "personal", accepted, "accept");
  if (type === "node") await advanceAndWait(3000);
  expect(await levelOf(app, next, type === "node")).toMatchObject({ level: "normal", by: "owner" });
  expect(await one(app.db, `select ${levelSql()} level from sources s where s.id = ?`, next)).toMatchObject({ level: null });
  expect((await reviewQueue(app, "personal")).levels).toEqual([]);
  await expect(() => reviewLevelAudit(app, "personal", accepted, "accept")).rejects.toThrow();
});

it("uses bounded source evidence and 15 titles spread over a folder, updating nested membership after arrivals and moves", async () => {
  const app = await setup();
  const ids = await seqMap(Array.from({ length: 30 }), (_, i) => doc(app, `spread/sub/${String(i).padStart(2, '0')}.md`, "正文".repeat(5000)));
  await setNodeLevel(app, "personal", "dir:spread", "ignore", "agent");
  await setNodeLevel(app, "personal", "dir:spread/sub", "reference", "agent");
  let picked = await levelCandidates(app);
  expect(picked.map((r) => r.sources)).toEqual([30, 30]);
  const evidence = await levelEvidence(app, picked[0]);
  expect(evidence.split("\n").filter((s) => s.startsWith("- "))).toHaveLength(15);
  expect(evidence).toContain("00.md");
  expect(evidence).toContain("29.md");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const added = await doc(app, "spread/new.md");
  await run(app.db, "update sources set uri = 'elsewhere/a.md' where id = ?", ids[0]);
  // Written around upsertSource: the cached tree is told, as every such write in src does.
  await catalogSourceChanged(app, ids[0]);
  picked = await levelCandidates(app);
  expect(picked.find((r) => r.key === "dir:spread")?.sources).toBe(30);
  expect(picked.find((r) => r.key === "dir:spread/sub")?.sources).toBe(29);
  await setAttention(app, [ids[1]], "ignore", "agent");
  const source = (await levelCandidates(app)).find((r) => r.key === ids[1])!;
  expect((await levelEvidence(app, source)).length).toBeLessThan(4500);
  expect(await all(app.db, "select name from sqlite_master where name glob 'source_catalog_*'")).toEqual([]);
  await advanceAndWait(3000);
  expect(await levelOf(app, added, true)).toMatchObject({ level: "ignore", inherited: true });
});

it("shows the writer's and the checker's AI by name on the quality page, and keeps their IDs in the record", async () => {
  const app = await setup();
  await saveProbe(app, "codex-cli", { at: "", agent: "示例后端", models: ["71110001"], efforts: [], modelNames: { "71110001": "GPT 6.2 Sol" } });
  const add = async (writer: string, checker: string) => {
    const id = `qa${++seq}`;
    await run(app.db, "insert into quality_audits(id, at, pipeline, space_id, target, written_at, writer_ai, checker_ai, verdict, wrong) values(?,?,?,?,?,?,?,?,?,?)",
      id, new Date().toISOString(), "ingest", "personal", `p${seq}`, new Date().toISOString(), writer, checker, "ok", 0);
    return id;
  };
  const ids = await add("codex-cli · 71110001", "codex · 71110001");
  // An older checker line had the model's name already; a lone part is a model, or a backend that goes by it.
  const older = await add("71110001", "codex-cli · GPT 6.2 Sol");
  const shown = async (id: string) => (await qualityOverview(app)).recent.find((a) => a.id === id)!;
  expect(await shown(ids)).toMatchObject({ writerAi: "codex-cli · 71110001", writerAiLabel: "Codex (CLI) · GPT 6.2 Sol", checkerAiLabel: "Codex (ACP) · GPT 6.2 Sol" });
  expect(await shown(older)).toMatchObject({ writerAiLabel: "GPT 6.2 Sol", checkerAiLabel: "Codex (CLI) · GPT 6.2 Sol" });
  expect(await aiTextLabel("codex-cli")).toBe("Codex (CLI)");
  expect(aiText({ profile: "codex-cli", model: "71110001" })).toBe("codex-cli · 71110001");
  // The record keeps the IDs.
  expect(await one(app.db, "select writer_ai, checker_ai from quality_audits where id = ?", ids)).toEqual({ writer_ai: "codex-cli · 71110001", checker_ai: "codex · 71110001" });
});

it("aggregates level accuracy across writer pipelines in the same window without tightening them", async () => {
  const app = await setup();
  const id = await doc(app, "figures.md");
  await setAttention(app, [id], "ignore", "agent");
  const c = (await levelCandidates(app))[0];
  for (let i = 0; i < 6; i++) await levelRecord(app, { ...c, pipeline: i % 2 ? "ingest" : "digest" }, i < 3 ? "wrong" : i < 5 ? "ok" : "unchecked");
  const expired = await levelRecord(app, c, "wrong");
  await run(app.db, "update quality_audits set at = '2000-01-01' where id = ?", expired);
  expect(await pipelineStats(app)).toEqual([expect.objectContaining({ pipeline: "level", audited: 6, wrong: 3, unchecked: 1, accuracy: 0.4, flagged: false })]);
  app.config.quality.audit.minSamples = 1;
  expect((await updateFlags(app)).flagged).toEqual([]);
  expect(await one(app.db, "select pipeline from quality_audits where id = ?", expired)).toMatchObject({ pipeline: "level" });
});

it("bounds a nightly pass over 100k sources, sharing one catalog across four folders and reading only sampled titles", async () => {
  const app = await setup();
  // 分批写入同一批材料，给每条插入语句留出建索引和运行触发器的时间。
  const at = (await one<{ stamp: string }>(app.db, "select datetime('now') stamp"))!.stamp;
  for (let from = 0; from < 100_000; from += 10_000) {
    await run(app.db, `with recursive n(i) as (values(${from + 1}) union all select i+1 from n where i<${from + 10_000})
      insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,attention,attention_by,attention_at)
      select 'large-'||i,'personal','doc','library/' || case when i%2=0 then 'a/' else 'b/' end || case when i%4=0 then 'deep/' else '' end || i||'.md',
        '示例材料 '||i,'hash','示例正文',?,?,
        case when i%14=0 then 'ignore' else null end, case when i%14=0 then 'agent' else 'owner' end,? from n`, at, at, at);
  }
  // Seed decisions without warming the catalog: measure the cold nightly pass, not setting levels.
  for (const [key, level] of [['dir:library', 'reference'], ['dir:library/a', 'ignore'], ['dir:library/b', 'normal'], ['dir:library/a/deep', 'focus']])
    await run(app.db, "insert into source_node_levels(space_id,node_key,level,by,updated_at) values('personal',?,?,'agent',?)", key, level, new Date().toISOString());
  const queries = vi.spyOn(db, 'all');
  const start = performance.now();
  await catalog(app, 'personal');
  const built = performance.now();
  const picked = await levelCandidates(app);
  const chosen = performance.now();
  const evidence = await levelEvidence(app, picked[0]);
  const finished = performance.now();
  expect(picked).toHaveLength(6);
  expect(picked[0]).toMatchObject({ key: "dir:library", sources: 100000 });
  expect(picked.filter((c) => c.type === 'node')).toHaveLength(4);
  expect(picked[0].path).toBe('library');
  let documentRows = 0, titleRows = 0, titleIds = 0;
  for (const [i, [, sql, ...params]] of queries.mock.calls.slice().entries()) {
    if (sql.includes('from sources s left join runs')) documentRows += (await queries.mock.results[i].value).length;
    if (!sql.startsWith('select s.id, s.title from json_each(?)')) continue;
    titleRows += (await queries.mock.results[i].value).length;
    titleIds += JSON.parse(String(params[0])).length;
    const plan = await queryPlan(app.db, sql, params, ['sources_pkey']);
    if (plan.sqlite) expect(plan.sqlite).toContain('sqlite_autoindex_sources_1 (id=?)');
    if (plan.mysql) expect(plan.mysql.find(row => row.table === 's')?.key, JSON.stringify(plan.mysql)).toBe('PRIMARY');
    else expect(plan.sqlite ?? plan.postgres).not.toContain('sources_space');
  }
  expect(documentRows).toBe(2);
  expect(titleRows).toBe(15);
  expect(titleIds).toBe(15);
  expect(queries.mock.calls.filter(([, sql]) => sql.startsWith(ROW_SQL))).toHaveLength(1);
  expect(evidence.split("\n").filter((s) => s.startsWith("- "))).toHaveLength(15);
  expect(finished - start).toBeLessThan(10000);
  console.info(`定级审计规模：100000 材料、4 个目录、7142 个单篇定级；冷目录构建 ${(built - start).toFixed(1)} ms；选样 ${(chosen - built).toFixed(1)} ms；15 个标题 ${(finished - chosen).toFixed(1)} ms；主线程合计 ${(finished - start).toFixed(1)} ms`);
  // A folder-only budget never queries single-document candidates.
  queries.mockClear();
  expect((await levelCandidates(app, 2)).map((c) => c.type)).toEqual(['node', 'node']);
  expect(queries.mock.calls.some(([, sql]) => sql.includes('from sources s left join runs'))).toBe(false);
  // 外部数据库装十万条要三十秒上下，读取本身仍要在十秒内。
}, testBackend === "sqlite" ? undefined : 120_000);
