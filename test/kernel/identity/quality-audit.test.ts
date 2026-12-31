import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { createSpace, relateSpaces } from "../../../src/core/spaces.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, getRun, runUser, setRunOutput, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { runSpaceLimit } from "../../../src/kernel/identity/run-subjects.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { setAttention, setNodeLevel } from "../../../src/context/sources/intake/attention.ts";
import { auditCandidates, qualityOverview, scheduleAudit } from "../../../src/context/sources/quality/audit.ts";
import { auditLevel, levelCandidates, levelEvidence } from "../../../src/context/sources/quality/levels.ts";
import { pageBase, writePage } from "../../../src/context/wiki/store.ts";
import * as verify from "../../../src/context/wiki/verify.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const userId = "writer", spaceId = "shop";
const wrong = { findings: [{ kind: "cite", quote: "退款", problem: "缺少依据", basis: "材料第一行" }], ai: "fake" } as NonNullable<Awaited<ReturnType<typeof verify.checkPublished>>>;
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.quality.audit.enabled = true;
  app.config.quality.audit.fix = "wrong";
  app.config.quality.audit.levels = 5;
  await createUser(app, { id: userId, name: "小林" });
  await createSpace(app, { id: spaceId, name: "示例商城" });
  await createSpace(app, { id: "other", name: "另一项目" });
  await addMember(app, spaceId, userId, "editor");
  await relateSpaces(app, spaceId, "other", { origin: "owner" });
  const writer = await createRun(app, { kind: "ingest", spaceId, userId, title: "整理材料" });
  const page = (space: string, replace = false) => writePage(app, space, "refund", {
    meta: { title: "退款说明", kind: "guide" }, body: replace ? "手动改好的版本" : "退款在次日到账",
  }, { base: pageBase(app, space, "refund"), actor: replace ? "user" : "agent", runId: replace ? null : writer.id, commit: false });
  const level = async (space: string) => {
    const doc = await upsertSource(app, { spaceId: space, kind: "doc", uri: space + "/a.md", title: "材料 " + space, text: "本周的退款条件" });
    await setAttention(app, [doc.id], "reference", "agent", { runId: writer.id, reason: "旧材料" });
    return doc.id;
  };
  const ctx = (job: Run) => ({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  const handle = (job: Run) => __testHandlers.get("quality-audit")!(ctx(job));
  return { app, writer, handle, ctx, page, level };
}

it("成员核对页面只交页面结论，定级抽检仍只给本机账号", async () => {
  const { app, ctx } = await setup();
  const job = await createRun(app, { userId, spaceId, kind: "wiki-write", title: "核对示例页" });
  const spy = vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
    await setRunOutput(app, job.id, { pageCheck: { findings: [] } });
    return { text: "", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
  });
  await verify.checkPublished(ctx(job), spaceId, { slug: "refund", title: "示例", summary: "", kind: "guide", body: "退款" }, [spaceId]);
  expect(spy.mock.calls[0][1]).toMatchObject({ userId, role: "wiki-checker", denyTools: ["submit_level_check"] });
});

it("补核指定的未核完版本，跳过已更新或已抽检的页，不夹带定级抽检", async () => {
  const { app, handle, level } = await setup();
  const writer = await createRun(app, { userId, kind: "wiki-write", spaceId, title: "写示例页" });
  const ids = [writer.id];
  const page = async (slug: string, status: "unchecked" | "passed") => {
    await writePage(app, spaceId, slug, { meta: { title: slug, kind: "guide" }, body: "示例" }, { actor: "agent", runId: writer.id, commit: false });
    await verify.recordCheck(app, spaceId, slug, { runId: writer.id, status, at: new Date().toISOString(), rounds: 0, fixed: 0, rejected: 0, restored: 0, open: [], notes: [], history: [] });
  };
  await page("ready", "unchecked");
  const at = new Date().toISOString();
  for (const id of ["one", "two"]) await run(app.db,
    "insert into quality_audits(id, at, pipeline, space_id, target, written_at, writer_run, verdict, wrong) values(?,?,?,?,?,?,?,?,?)",
    id, at, "wiki-write", spaceId, "ready", at, writer.id, "unchecked", 0);
  expect(await auditCandidates(app)).toEqual([]);
  await page("later", "unchecked");
  await page("checked", "passed");
  await level(spaceId);
  await expect(() => scheduleAudit(app, userId, ids)).rejects.toThrow();
  expect(await scheduleAudit(app, "owner", ["unknown"])).toBeNull();
  const job = (await scheduleAudit(app, "owner", ids))!;
  await writePage(app, spaceId, "later", { meta: { title: "已更新", kind: "guide" }, body: "新版" }, { base: pageBase(app, spaceId, "later"), actor: "user", commit: false });
  const check = vi.spyOn(verify, "checkPublished").mockResolvedValue({ findings: [], ai: "fake" });
  await handle(job);
  expect(check).toHaveBeenCalledTimes(1);
  expect(check.mock.calls[0][2].slug).toBe("ready");
  expect(await all(app.db, "select category,writer_run from quality_audits where verdict != 'unchecked'")).toEqual([{ category: "page", writer_run: writer.id }]);
  expect(await auditCandidates(app, Date.now(), null, ids)).toEqual([]);
});

it("抽检记录原作者，抽检、报告和交回修改都归本机账号，不能借成员的角色启动全库抽检", async () => {
  const { app, writer, page, handle } = await setup();
  await page(spaceId);
  await expect(() => scheduleAudit(app, userId)).rejects.toThrow();
  const memberRun = await createRun(app, { kind: "quality-audit", spaceId, userId, title: "错误的抽检" });
  const check = vi.spyOn(verify, "checkPublished").mockResolvedValue(wrong);
  await expect(handle(memberRun)).rejects.toMatchObject({ status: 403 });
  expect(check).not.toHaveBeenCalled();
  const audit = (await scheduleAudit(app))!;
  expect(audit.spaceId).toBe("personal");
  expect(await one(app.db, "select user_id,beneficiary_id,identity_id from runs where id=?", audit.id)).toMatchObject({
    user_id: "owner", beneficiary_id: "owner", identity_id: "owner",
  });
  await handle(audit);
  const row = (await qualityOverview(app)).recent[0];
  expect(row).toMatchObject({ writerRun: writer.id, auditRun: audit.id, verdict: "wrong" });
  expect(await runUser(app, row.writerRun)).toBe(userId);
  expect(row.fixRun).toBeTruthy();
  expect((await getRun(app, row.fixRun!)).parentId).toBe(audit.id);
  expect(await runUser(app, row.fixRun)).toBe("owner");
  expect(await all(app.db, "select user_id from notifications where link='#/quality'")).toEqual([{ user_id: "owner" }]);
});

it("受限运行只抽允许的空间。范围外的新定级不挤占名额，修改任务也不会自动加进关联空间", async () => {
  const { app, handle, page, level } = await setup();
  await page(spaceId);
  await page("other");
  const id = await level(spaceId);
  await level("other");
  await setNodeLevel(app, "other", "dir:other", "ignore", "agent");
  expect((await levelCandidates(app, 1, [spaceId])).map(c => c.key)).toEqual([id]);
  const audit = await createRun(app, { kind: "quality-audit", spaceId, userId: "owner", title: "抽检", input: { spaces: [spaceId] } });
  const check = vi.spyOn(verify, "checkPublished").mockResolvedValue(wrong);
  const role = vi.spyOn(runner, "runRole").mockImplementation(async () => {
    await setRunOutput(app, audit.id, { levelCheck: { verdict: "ok" } });
    return { ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  await handle(audit);
  expect(check).toHaveBeenCalledOnce();
  expect(check.mock.calls[0][3]).toEqual([spaceId]);
  expect(role).toHaveBeenCalledOnce();
  expect(role.mock.calls[0][1]).toMatchObject({ userId: "owner", spaceId, readScope: [spaceId] });
  const rows = (await qualityOverview(app)).recent;
  expect(rows.map(r => r.spaceId)).toEqual([spaceId, spaceId]);
  const fix = rows.find(r => r.category === "page")!.fixRun!;
  expect((await getRun(app, fix)).input.readSpaces).toEqual([spaceId]);
});

it("恢复旧样本时再查运行范围，坏掉的范围不能还原成全库", async () => {
  const { app, handle, page, level } = await setup();
  await page(spaceId);
  await level(spaceId);
  const audit = (await scheduleAudit(app))!;
  await setRunOutput(app, audit.id, { stageResults: { "audit/samples": { picks: await auditCandidates(app), levels: await levelCandidates(app) } } });
  const check = vi.spyOn(verify, "checkPublished");
  const role = vi.spyOn(runner, "runRole");
  await run(app.db, "update runs set scope=? where id=?", JSON.stringify({ spaces: [spaceId] }), audit.id);
  expect(await runSpaceLimit(app, audit.id)).toEqual([]);
  await handle(await getRun(app, audit.id));
  expect(check).not.toHaveBeenCalled();
  expect(role).not.toHaveBeenCalled();
  expect((await qualityOverview(app)).recent).toEqual([]);
});

it("核对中途手工改页和重新定级，旧结论不能入库或发起改写", async () => {
  const { app, handle, page, level } = await setup();
  await page(spaceId);
  const id = await level(spaceId);
  const audit = (await scheduleAudit(app))!;
  const check = vi.spyOn(verify, "checkPublished").mockImplementation(async () => { await page(spaceId, true); return wrong; });
  const role = vi.spyOn(runner, "runRole").mockImplementation(async () => {
    await setAttention(app, [id], "focus", "owner");
    await setRunOutput(app, audit.id, { levelCheck: { verdict: "wrong" } });
    return { ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  await handle(audit);
  expect(check).toHaveBeenCalledOnce();
  expect(role).toHaveBeenCalledOnce();
  expect((await qualityOverview(app)).recent).toEqual([]);
  expect(await all(app.db, "select id from runs where kind='wiki-write'")).toEqual([]);
});

it("材料移到别的空间后旧样本连新路径都读不到", async () => {
  const { app, ctx, level } = await setup();
  const id = await level(spaceId);
  const sample = (await levelCandidates(app))[0];
  const role = vi.spyOn(runner, "runRole");
  const audit = (await scheduleAudit(app))!;
  await run(app.db, "update sources set space_id='other',uri='other/moved.md' where id=?", id);
  expect(await levelEvidence(app, sample)).not.toContain("other/moved.md");
  await auditLevel(ctx(audit), sample);
  expect(role).not.toHaveBeenCalled();
  expect((await qualityOverview(app)).recent).toEqual([]);
});
