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
import { writePage } from "../../../src/context/wiki/store.ts";
import * as verify from "../../../src/context/wiki/verify.ts";
import { testApp } from "../../helpers.ts";

const apps: ReturnType<typeof testApp>[] = [];
const userId = "writer", spaceId = "shop";
const wrong = { findings: [{ kind: "cite", quote: "退款", problem: "缺少依据", basis: "材料第一行" }], ai: "fake" } as NonNullable<Awaited<ReturnType<typeof verify.checkPublished>>>;
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

function setup() {
  const app = testApp();
  apps.push(app);
  app.config.quality.audit.enabled = true;
  app.config.quality.audit.fix = "wrong";
  app.config.quality.audit.levels = 5;
  createUser(app, { id: userId, name: "小林" });
  createSpace(app, { id: spaceId, name: "示例商城" });
  createSpace(app, { id: "other", name: "另一项目" });
  addMember(app, spaceId, userId, "editor");
  relateSpaces(app, spaceId, "other", { origin: "owner" });
  const writer = createRun(app, { kind: "ingest", spaceId, userId, title: "整理材料" });
  const page = (space: string, replace = false) => writePage(app, space, "refund", {
    meta: { title: "退款说明", kind: "guide" }, body: replace ? "手动改好的版本" : "退款在次日到账",
  }, { actor: replace ? "user" : "agent", runId: replace ? null : writer.id, commit: false });
  const level = (space: string) => {
    const doc = upsertSource(app, { spaceId: space, kind: "doc", uri: space + "/a.md", title: "材料 " + space, text: "本周的退款条件" });
    setAttention(app, [doc.id], "reference", "agent", { runId: writer.id, reason: "旧材料" });
    return doc.id;
  };
  const ctx = (job: Run) => ({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  const handle = (job: Run) => __testHandlers.get("quality-audit")!(ctx(job));
  return { app, writer, handle, ctx, page, level };
}

it("抽检记录原作者，抽检、报告和交回修改都归本机账号，不能借成员的角色启动全库抽检", async () => {
  const { app, writer, page, handle } = setup();
  page(spaceId);
  expect(() => scheduleAudit(app, userId)).toThrow();
  const memberRun = createRun(app, { kind: "quality-audit", spaceId, userId, title: "错误的抽检" });
  const check = vi.spyOn(verify, "checkPublished").mockResolvedValue(wrong);
  await expect(handle(memberRun)).rejects.toMatchObject({ status: 403 });
  expect(check).not.toHaveBeenCalled();
  const audit = scheduleAudit(app)!;
  expect(audit.spaceId).toBe("personal");
  expect(one(app.db, "select user_id,beneficiary_id,identity_id from runs where id=?", audit.id)).toMatchObject({
    user_id: "owner", beneficiary_id: "owner", identity_id: "owner",
  });
  await handle(audit);
  const row = qualityOverview(app).recent[0];
  expect(row).toMatchObject({ writerRun: writer.id, auditRun: audit.id, verdict: "wrong" });
  expect(runUser(app, row.writerRun)).toBe(userId);
  expect(row.fixRun).toBeTruthy();
  expect(getRun(app, row.fixRun!).parentId).toBe(audit.id);
  expect(runUser(app, row.fixRun)).toBe("owner");
  expect(all(app.db, "select user_id from notifications where link='#/quality'")).toEqual([{ user_id: "owner" }]);
});

it("受限运行只抽允许的空间。范围外的新定级不挤占名额，修改任务也不会自动加进关联空间", async () => {
  const { app, handle, page, level } = setup();
  page(spaceId);
  page("other");
  const id = level(spaceId);
  level("other");
  setNodeLevel(app, "other", "dir:other", "ignore", "agent");
  expect(levelCandidates(app, 1, [spaceId]).map(c => c.key)).toEqual([id]);
  const audit = createRun(app, { kind: "quality-audit", spaceId, userId: "owner", title: "抽检", input: { spaces: [spaceId] } });
  const check = vi.spyOn(verify, "checkPublished").mockResolvedValue(wrong);
  const role = vi.spyOn(runner, "runRole").mockImplementation(async () => {
    setRunOutput(app, audit.id, { levelCheck: { verdict: "ok" } });
    return { ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  await handle(audit);
  expect(check).toHaveBeenCalledOnce();
  expect(check.mock.calls[0][3]).toEqual([spaceId]);
  expect(role).toHaveBeenCalledOnce();
  expect(role.mock.calls[0][1]).toMatchObject({ userId: "owner", spaceId, readScope: [spaceId] });
  const rows = qualityOverview(app).recent;
  expect(rows.map(r => r.spaceId)).toEqual([spaceId, spaceId]);
  const fix = rows.find(r => r.category === "page")!.fixRun!;
  expect(getRun(app, fix).input.readSpaces).toEqual([spaceId]);
});

it("恢复旧样本时再查运行范围，坏掉的范围不能还原成全库", async () => {
  const { app, handle, page, level } = setup();
  page(spaceId);
  level(spaceId);
  const audit = scheduleAudit(app)!;
  setRunOutput(app, audit.id, { stageResults: { "audit/samples": { picks: auditCandidates(app), levels: levelCandidates(app) } } });
  const check = vi.spyOn(verify, "checkPublished");
  const role = vi.spyOn(runner, "runRole");
  run(app.db, "update runs set scope=? where id=?", JSON.stringify({ spaces: [spaceId] }), audit.id);
  expect(runSpaceLimit(app, audit.id)).toEqual([]);
  await handle(getRun(app, audit.id));
  expect(check).not.toHaveBeenCalled();
  expect(role).not.toHaveBeenCalled();
  expect(qualityOverview(app).recent).toEqual([]);
});

it("核对中途手工改页和重新定级，旧结论不能入库或发起改写", async () => {
  const { app, handle, page, level } = setup();
  page(spaceId);
  const id = level(spaceId);
  const audit = scheduleAudit(app)!;
  const check = vi.spyOn(verify, "checkPublished").mockImplementation(async () => { page(spaceId, true); return wrong; });
  const role = vi.spyOn(runner, "runRole").mockImplementation(async () => {
    setAttention(app, [id], "focus", "owner");
    setRunOutput(app, audit.id, { levelCheck: { verdict: "wrong" } });
    return { ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  await handle(audit);
  expect(check).toHaveBeenCalledOnce();
  expect(role).toHaveBeenCalledOnce();
  expect(qualityOverview(app).recent).toEqual([]);
  expect(all(app.db, "select id from runs where kind='wiki-write'")).toEqual([]);
});

it("材料移到别的空间后旧样本连新路径都读不到", async () => {
  const { app, ctx, level } = setup();
  const id = level(spaceId);
  const sample = levelCandidates(app)[0];
  const role = vi.spyOn(runner, "runRole");
  const audit = scheduleAudit(app)!;
  run(app.db, "update sources set space_id='other',uri='other/moved.md' where id=?", id);
  expect(levelEvidence(app, sample)).not.toContain("other/moved.md");
  await auditLevel(ctx(audit), sample);
  expect(role).not.toHaveBeenCalled();
  expect(qualityOverview(app).recent).toEqual([]);
});
