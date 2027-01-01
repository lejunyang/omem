import { expect, it } from "vitest";
import { one, run } from "../../../src/core/db.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { collectCase, deleteCase, evalsDir, getCase, updateCase } from "../../../src/loops/improve/evals/cases.ts";
import { readLabel, reviewDraft, saveDraft, type Submission } from "../../../src/loops/improve/evals/knowledge/expectations.ts";
import { listCohorts, saveCohort } from "../../../src/loops/improve/evals/knowledge/cohorts.ts";
import { compare, criteria, score, totals, type Outcome, type Reference } from "../../../src/loops/improve/evals/knowledge/score.ts";
import { readReport, reportHistory, runKnowledge } from "../../../src/loops/improve/evals/knowledge/reports.ts";
import { freezeWorld } from "../../../src/loops/improve/worlds/freeze.ts";
import { enableDefinitions, sqliteOnly } from "../../helpers.ts";
import { oldSource, pastAsk, testApp } from "./eval-fixture.ts";

const user = "owner";
const source = (id: string, from?: number, to = from): Reference => ({ kind: "source", id, from, to });
const need = (label: string, ...anyOf: Reference[]) => ({ label, anyOf });

it("同名材料不同对象，错段、等价依据、缺口和干扰项分别计。对象名次按对象去重", () => {
  const key = criteria.parse({ required: [
    need("申请时间", source("a", 12, 13)), need("支付终态", source("b", 30), { kind: "page", id: "store/paid" }),
    need("关联条件", source("a", 18))], distractors: [source("c")] });
  const results = [source("a", 1), source("c"), source("a", 12), source("a", 12), { ...source("b", 30), titleOnly: true },
    { ...source("a", 18), later: true }, { kind: "page" as const, id: "store/paid" }, source("b", 30)];
  const bad = score(key, results);
  expect(bad).toMatchObject({ objectAt: 1, firstAt: 3, ranks: [3, 7, null], complete10: false, distractions: [2], coverage10: 2 / 3 });
  const good = score(key, [...results, source("a", 18)]);
  expect(good.complete10).toBe(true);
  expect(score(key, [source("c"), source("c"), source("c"), source("a", 12)])).toMatchObject({ objectAt: 2, firstAt: 4 });
  const lead = { ...source("a", 12), route: "entry" as const };
  const link = { ...source("a", 12), route: "verified" as const };
  expect(score(key, [lead, source("c")])).toMatchObject({ firstAt: null, objectAt: 1, originalAt: null, entryAt: 1, entries: 1 });
  expect(score(key, [lead, link, source("c"), source("a", 12)])).toMatchObject({ firstAt: 1, objectAt: 1, originalAt: 2, linked: 1, returned: 3 });
  const negative = score(criteria.parse({ required: [], gap: true, distractors: [source("c")] }), results);
  expect(negative).toMatchObject({ complete10: null, distractions: [2] });
  const rows: Outcome[] = [{ revision: "a", result: good, ms: 1 }, { revision: "b", result: bad, ms: 2 },
    { revision: "c", result: null, reason: "access", ms: 0 }, { revision: "d", result: negative, ms: 0 }];
  expect(totals(rows)).toMatchObject({ tested: 2, skipped: 1, negative: 1, complete10: 1 });
  const diff = compare(rows, [{ revision: "a", result: bad, ms: 1 }, { revision: "b", result: good, ms: 2 },
    { revision: "renamed", result: bad, ms: 1 }]);
  expect(diff).toMatchObject({ paired: 2, complete10: { gains: ["a"], losses: ["b"], difference: { told: false } } });
  expect(compare(rows, []).complete10.difference).toBe(null);
  expect(criteria.safeParse({ required: [need("重复", source("s"), source("s"))] }).success).toBe(false);
  expect(criteria.safeParse({ required: [need("行段", source("s", 7, 3))] }).success).toBe(false);
});

async function question() {
  const app = await testApp();
  const cited = await oldSource(app, "request.md", "申请成功", "申请成功只表示已收到申请。");
  const verified = await oldSource(app, "receipt.md", "到账终态", "结算核实\n到账终态由支付机构回执确定。");
  const base = await pastAsk(app, "怎么核实退款到了？", `[原来的引用](src:${cited}#L1-L1)`);
  const c = await collectCase(app, base.runId, { userId: user, by: "owner", scope: "turn" });
  const request: Submission = {
    base: null, query: "到账终态", family: "结算核对", key: { required: [need("终态", source(verified, 2))],
      distractors: [source(cited)] }, note: "核对支付机构回执", critical: true,
  };
  return { app, c, verified, cited, request };
}

it("原引用不变，试跑核实后固定版本，改答案、标签或另拟预期都不能暗换基线", async () => {
  const { app, c, request, cited } = await question();
  const draft = await saveDraft(app, user, c.id, request);
  expect(draft).toMatchObject({ state: "draft", edition: 1, stale: false });
  await expect(saveDraft(app, user, c.id, request)).rejects.toMatchObject({ status: 409 });
  await expect(reviewDraft(app, user, draft.id, { trial: "other", note: "不能跳过试跑" })).rejects.toThrow("试跑");
  const trial = await runKnowledge(app, user, { revision: draft.id });
  expect(trial.rows[0]).toMatchObject({ result: { objectAt: 1, firstAt: 1, complete10: true } });
  const reviewed = await reviewDraft(app, user, draft.id, { trial: trial.id, note: "终态与申请分开核对" });
  expect(reviewed).toMatchObject({ state: "reviewed", edition: 2, reviewer: user, previous: draft.id });
  const group = { name: "结算核对", purpose: "debug" as const, base: null };
  await expect(saveCohort(app, user, { ...group, revisions: [draft.id] })).rejects.toThrow("核实");
  const cohort = await saveCohort(app, user, { ...group, revisions: [reviewed.id] });
  await expect(saveCohort(app, user, { ...group, name: "另取名字", purpose: "holdout", revisions: [reviewed.id] })).rejects.toThrow("共用");
  const report = await runKnowledge(app, user, { cohort: cohort.id });
  await updateCase(app, c.id, { tags: ["其他"], reference: "改了答案" }, user);
  expect((await getCase(app, c.id, user)).materials.gold.sources[0].id).toBe(cited);
  const v3 = await saveDraft(app, user, c.id, { ...request, query: "unfindablephrasesample", base: reviewed.id });
  expect(v3.edition).toBe(3);
  const miss = await runKnowledge(app, user, { revision: v3.id });
  expect(miss.totals).toMatchObject({ tested: 1, empty: 1, skipped: 0 });
  const next = await runKnowledge(app, user, { cohort: cohort.id, baseline: report.id, arm: "text" });
  expect(next.rows[0]).toMatchObject({ revision: reviewed.id, previous: { firstAt: 1 } });
  expect(next.comparison).toMatchObject({ paired: 1 });
  expect((await reportHistory(app, user, cohort.id)).items).toHaveLength(2);
  expect((await listCohorts(app, user)).items).toHaveLength(1);
  await expect(runKnowledge(app, user, { cohort: cohort.id, baseline: report.id, moment: "original" })).rejects.toThrow("不能直接比较");
  expect((await runKnowledge(app, user, { cohort: cohort.id, moment: "original" })).rows[0].reason).toBe("history");
  await expect(readLabel(app, "other", reviewed.id)).rejects.toThrow();
  await expect(readReport(app, "other", next.id)).rejects.toThrow();
  const stored = await one<{ outcomes: string }>(app.db, "select outcomes from eval_retrieval_reports where id=?", next.id);
  // A successful report persists scores and a revision key. The key can itself contain "md".
  const strings: [string, string][] = [];
  JSON.parse(stored!.outcomes, (key, value: unknown) => {
    if (typeof value === "string") strings.push([key, value]);
    return value;
  });
  expect(strings).toEqual([["revision", reviewed.id]]);
  expect(stored!.outcomes).not.toMatch(/到账|终态|申请|\.md/);
  await deleteCase(app, c.id, user);
  expect((await readReport(app, user, next.id)).rows[0]).toMatchObject({ reason: "access", result: null });
  expect(await one(app.db, "select 1 from eval_expectations where case_id=?", c.id)).toBeUndefined();
});

it("改材料、换权限、删证据后重读旧报告，不能继续显示旧名次与失权题面", async () => {
  const { app, c, request, verified } = await question();
  const d = await saveDraft(app, user, c.id, { ...request, origin: "cited" });
  const trial = await runKnowledge(app, user, { revision: d.id });
  const r = await reviewDraft(app, user, d.id, { trial: trial.id, note: "核对了原文" });
  await expect(saveCohort(app, user, { name: "保留", purpose: "holdout", base: null, revisions: [r.id] })).rejects.toThrow("诊断");
  await upsertSource(app, { spaceId: "personal", kind: "doc", title: "到账终态", uri: "receipt.md", text: "最新版本\n改了处理方式" });
  expect((await readReport(app, user, trial.id)).rows[0]).toMatchObject({ result: null, reason: "revision" });
  expect((await runKnowledge(app, user, { revision: r.id })).totals.skipped).toBe(1);
  await run(app.db, "update sources set deleted_at=updated_at where id=?", verified);
  const hidden = await readReport(app, user, trial.id);
  expect(hidden.rows[0].reason).toBe("access");
  expect(JSON.stringify(hidden)).not.toMatch(/结算核对|终态|receipt\.md/);
});

it.skipIf(sqliteOnly("用本机 SQLite 副本验证固定题组"))("同一题目可以在隔离的冻结索引上直接比对行段", async () => {
  const { app, c, request } = await question();
  const d = await saveDraft(app, user, c.id, request);
  await enableDefinitions(app, "personal");
  await upsertSource(app, { spaceId: "personal", kind: "work", title: "支付状态", uri: "work/数据/口径/示例/支付状态.md",
    text: "# 支付状态\n种类：指标\n## 问法\n- 到账终态怎么核实" });
  const w = await freezeWorld({ home: app.home }, evalsDir(app), { spaces: ["personal"], user, name: "结算" });
  const trial = await runKnowledge(app, user, { revision: d.id, world: w.id, arm: "text" });
  expect(trial.rows[0]).toMatchObject({ result: { complete10: true, firstAt: 1 } });
  expect(trial.settings).toMatchObject({ world: w.id, at: w.at });
  const other = await runKnowledge(app, user, { revision: d.id, world: w.id, arm: "usage" });
  expect(other.rows[0]).toMatchObject({ result: { entries: 1, entryAt: null, originalAt: 1, objectAt: 2, firstAt: 1 } });
}, 60_000);

it("过程记录专查按文件名、路径和正文核对。普通检索不把它计为漏搜", async () => {
  const { app, c } = await question();
  const { writeWorkFile } = await import("../../../src/context/sources/work.ts");
  const f = await writeWorkFile(app, { spaceId: "personal", path: "本月/明细.md", text: "核对上一批对账差额", process: true });
  const key = { required: [need("明细", source(f.id))] };
  const request = { base: null, key, family: "对账", note: "上次导出", query: "对账差额" };
  const d = await saveDraft(app, user, c.id, request);
  expect((await runKnowledge(app, user, { revision: d.id })).rows[0].reason).toBe("process");
  const dedicated = await saveDraft(app, user, c.id, { ...request, mode: "work", base: d.id });
  expect((await runKnowledge(app, user, { revision: dedicated.id })).rows[0].result).toMatchObject({ firstAt: 1, complete10: true });
  await expect(saveDraft(app, user, c.id, { ...request, mode: "work", base: dedicated.id,
    key: { required: [need("错误的行段", source(f.id,1))] } })).rejects.toThrow("只对文件计分");
});

it("行段标记影响对应依据，变化后需重核，独立建题不能采纳已过时材料", async () => {
  const { app, c, request, verified } = await question();
  const { addSourceNote, removeSourceNote } = await import("../../../src/context/sources/intake/attention.ts");
  const { openEvidence } = await import("../../../src/loops/improve/evals/knowledge/evidence.ts");
  const d = await saveDraft(app, user, c.id, request);
  const trial = await runKnowledge(app, user, { revision: d.id, arm: "text" });
  const reviewed = await reviewDraft(app, user, d.id, { trial: trial.id, note: "核对到账记录" });
  const note = { sourceId: verified, kind: "outdated" as const, note: "已另行修订", by: "owner" as const };
  await addSourceNote(app, { ...note, lineStart: 1 });
  expect((await readLabel(app, user, reviewed.id)).stale).toBe(false);
  const check = () => openEvidence(app, user, ["personal"], source(verified, 2));
  expect((await check()).text).toContain("到账终态");
  const outdated = await addSourceNote(app, { ...note, lineStart: 2 });
  const read = await readLabel(app, user, reviewed.id);
  expect(read.stale).toBe(true);
  expect(read.evidence[0].notice).toBe("带“已过时”标记");
  expect(JSON.stringify(read)).not.toContain(note.note);
  await expect(check()).rejects.toMatchObject({ status: 409 });
  expect((await readReport(app, user, trial.id)).rows[0]).toMatchObject({ result: null, reason: "revision" });
  const marked = await saveDraft(app, user, c.id, { ...request, base: reviewed.id });
  expect(marked).toMatchObject({ state: "draft", stale: false });
  await removeSourceNote(app, outdated.id, "owner");
  expect((await readLabel(app, user, marked.id)).stale).toBe(true);
  expect((await readLabel(app, user, reviewed.id)).stale).toBe(false);
});
