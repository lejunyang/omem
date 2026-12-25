import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { all, one, run, dbTurn } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { customizeRole, resetRole, roleSourceText, saveRoleOverride } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import { loadRole, prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun } from "../../../src/kernel/agent/run/runs.ts";
import { saveAgentSpec, saveSkill } from "../../../src/kernel/agent/prompt/specs.ts";
import * as channelPoints from "../../../src/kernel/channels/points.ts";
import { contextConsumers } from "../../../src/kernel/modules/context-registry.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { ensureDefaultSchedules, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { attachSkills } from "../../../src/context/profiles/proposals/apply.ts";
import { createProposal } from "../../../src/context/profiles/proposals/store.ts";
import { profileDetail } from "../../../src/context/profiles/profiles.ts";
import { notePersonalSkillRead } from "../../../src/context/skills/skill-promote.ts";
import { savePersonalSkill } from "../../../src/context/skills/personal-skills.ts";
import { startServer } from "../../../src/app/http/server.ts";
import "../../../src/main.ts";
import { testApp, writeHomeConfig } from "../../helpers.ts";

const closed = { modules: { disabled: ["profiles"] } };
const reviewRoute = "POST /api/profiles/:name/review";
const consumers = ["profile-review", "role-merge", "profiles.maintenance"];
const reviewAt = "2026-12-01T08:00:00.000Z";

type Fixture = Awaited<ReturnType<typeof testApp>>;

function makeConflict(app: Fixture) {
  const source = roleSourceText("reviewer");
  saveRoleOverride(app, "reviewer", source.replace("你是独立评审者。", "你是严格的评审者。"));
  writeFileSync(join(app.libraryDir, "_roles", ".base", "reviewer.md"), source.replace("你是独立评审者。", "你是宽松的评审者。"));
}

function makeCleanMerge(app: Fixture) {
  const source = roleSourceText("reviewer");
  customizeRole(app, "reviewer");
  const lines = source.split("\n");
  const last = lines.length - 2;
  saveRoleOverride(app, "reviewer", lines.map((line, i) => i === last ? `${line}（补充：先列依据）` : line).join("\n"));
  writeFileSync(join(app.libraryDir, "_roles", ".base", "reviewer.md"), source.replace("你是独立评审者。", "你是评审者。"));
}

function consumerIds() {
  return contextConsumers().map(({ consumer }) => consumer.id);
}

async function runCounts(app: Fixture) {
  return Object.fromEntries((await all<{ kind: string; n: number }>(app.db,
    "select kind, count(*) n from runs where kind in ('profile-review','role-merge') group by kind"))
    .map(({ kind, n }) => [kind, n]));
}

afterEach(async () => {
  vi.restoreAllMocks();
  syncModules({});
  await vi.dynamicImportSettled();
});

it("全开、关闭和再开都从真实入口保持档案语义，关闭只停复盘与统计", async () => {
  const feedbackCounts = { positive: 1, negative: 0, ack: 0, neutral: 0 };
  let feedbackMustNotRun = false;
  const feedbackStats = vi.fn(() => {
    if (feedbackMustNotRun) throw new Error("关闭档案统计后不应读取反馈");
    const row = { key: "code-review", owner: feedbackCounts, others: feedbackCounts, guests: feedbackCounts };
    return { days: 30, since: "2026-11-01T00:00:00.000Z", total: row, byProfile: [row], byModel: [], lastReactionAt: null, botMessages: 1 };
  });
  vi.spyOn(channelPoints, "runFeedbackHandlers").mockReturnValue([{
    channel: "test",
    ofRun: () => [],
    textOfRun: () => "",
    stats: feedbackStats,
    unrestrictedStats: feedbackStats,
    negative: () => [],
    positiveCount: () => 0,
  }]);

  let app = await testApp();
  const home = app.home;
  let server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  let queuedReview = "";
  let queuedMerge = "";
  let proposal = "";
  try {
    saveAgentSpec(app, { name: "code-review", description: "评审代码", prompt: "先核对材料，再列依据。" }, "user");
    await saveSkill(app, { name: "evidence-check", description: "核对材料和依据", body: "先找原文，再判断。" }, "user");
    saveRoleOverride(app, "assistant", `${roleSourceText("assistant").trim()}\n\n关闭档案复盘后也保留这段档案说明。\n`);
    attachSkills(app, "assistant", ["evidence-check"], [], "user");
    attachSkills(app, "code-review", ["evidence-check"], [], "user");
    await run(app.db, "insert into kv(key,value) values(?,?)", "profile_review_at:code-review", reviewAt);

    for (const status of ["done", "done", "failed"] as const) {
      const item = await dbTurn(async () => {
        const item = await createRun(app, { kind: "agent", title: "代码评审", userId: "owner", spaceId: "personal", input: { spec: "code-review" } });
        await run(app.db, "update runs set status=?, finished_at=?, error=? where id=?", status, new Date().toISOString(), status === "failed" ? "示例失败" : null, item.id);
        return item;
      });
    }

    expect(__testHandlers.has("profile-review")).toBe(true);
    expect(__testHandlers.has("role-merge")).toBe(true);
    expect(consumerIds()).toEqual(expect.arrayContaining(consumers));
    expect(ROUTE_RULES[reviewRoute]).toBe("owner");
    const scheduled = await server.inject({ method: "POST", url: "/api/profiles/code-review/review" });
    expect(scheduled.statusCode).toBe(200);
    queuedReview = scheduled.json().id;
    expect(queuedReview).toBeTruthy();

    makeConflict(app);
    const merge = await server.inject({ method: "POST", url: "/api/roles/reviewer/merge" });
    expect(merge.statusCode).toBe(200);
    expect(merge.json()).toMatchObject({ merged: false, conflicts: expect.any(Number), runId: expect.any(String) });
    queuedMerge = merge.json().runId;

    const on = await profileDetail(app, "code-review");
    expect(on.skills.map(skill => skill.name)).toContain("evidence-check");
    expect(on.usage).toMatchObject({ runs30d: { done: 2, failed: 1 }, recalls30d: 0, recallHits30d: 0, lastReviewAt: reviewAt });
    expect(on.usage.feedback30d).toEqual({ owner: feedbackCounts, others: feedbackCounts, guests: feedbackCounts });
    expect(feedbackStats).toHaveBeenCalledTimes(1);

    proposal = await createProposal(app, { target: "assistant", kind: "prompt", title: "先列依据", reason: "多次补充", content: { prompt: "先列依据，再给结论。" }, runId: null });
    await run(app.db, "update profile_proposals set created_at=?, expiry_notice_at=? where id=?",
      new Date(Date.now() - 30 * 86400_000).toISOString(), new Date(Date.now() - 5 * 86400_000).toISOString(), proposal);
    await createUser(app, { id: "member-a", name: "小王" });
    savePersonalSkill(app, "member-a", { name: "weekly-check", description: "核对每周进展", body: "逐项核对。" }, "user");
    for (let i = 0; i < 5; i++) await notePersonalSkillRead(app, "member-a", "weekly-check", `run-${i}`);
    await ensureDefaultSchedules(app);
  } finally {
    await server.close();
    app.db.close();
  }

  writeHomeConfig(home, closed);
  const workerScript = `
    import assert from "node:assert/strict";
    import { openHome } from "./test/helpers.ts";
    import { getRun, startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    const app = await openHome(${JSON.stringify(home)});
    try {
      await startWorker(app);
      for (const id of ${JSON.stringify([queuedReview, queuedMerge])}) {
        const result = await waitForRun(app, id);
        assert.equal(result.status, "cancelled");
        assert.equal(result.error, "模块 profiles 已关闭");
        assert.equal((await getRun(app, id)).error, "模块 profiles 已关闭");
      }
    } finally {
      stopWorker();
      app.db.close();
    }
  `;
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", workerScript], {
    windowsHide: true, encoding: "utf8", timeout: 120000,
  });
  expect(worker.status, worker.error?.message ?? worker.stderr + worker.stdout).toBe(0);

  app = await testApp(home);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    expect(__testHandlers.has("profile-review")).toBe(false);
    expect(__testHandlers.has("role-merge")).toBe(false);
    for (const id of consumers) expect(consumerIds()).not.toContain(id);
    expect(ROUTE_RULES[reviewRoute]).toBeUndefined();
    expect((await server.inject({ method: "POST", url: "/api/profiles/code-review/review" })).statusCode).toBe(404);

    app.baseUrl ||= "http://127.0.0.1:1";
    const prepared = await prepareRun(app, { actor: { role: "assistant" }, spaceId: "personal", runId: null });
    expect(prepared.system).toContain("关闭档案复盘后也保留这段档案说明");
    expect(prepared.system).toContain("核对材料和依据");
    expect(loadRole("assistant", app).skills).toContain("evidence-check");

    feedbackMustNotRun = true;
    const off = await profileDetail(app, "code-review");
    expect(off.skills.map(skill => skill.name)).toContain("evidence-check");
    expect(off.memories).toEqual([]);
    expect((await one<{ status: string }>(app.db, "select status from profile_proposals where id=?", proposal))?.status).toBe("pending");
    expect(off.usage).toEqual({
      runs30d: {}, lastRun: null, recalls30d: 0, recallHits30d: 0,
      lastReviewAt: reviewAt, feedback30d: null,
    });
    expect(feedbackStats).toHaveBeenCalledTimes(1);

    const conflict = await server.inject({ method: "POST", url: "/api/roles/reviewer/merge" });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error).toBe("档案复盘已关闭，有冲突的合并要打开后再做");
    resetRole(app, "reviewer");
    makeCleanMerge(app);
    const clean = await server.inject({ method: "POST", url: "/api/roles/reviewer/merge" });
    expect(clean.statusCode).toBe(200);
    expect(clean.json()).toMatchObject({ merged: true, state: { sourceChanged: false } });

    const before = await runCounts(app);
    expect((await server.inject("/api/schedules")).json().schedules.map((item: { id: string }) => item.id)).toContain("profile-review");
    expect(await triggerSchedule(app, "profile-review")).toBe(true);
    await expect.poll(async () => (await one<{ status: string }>(app.db, "select status from profile_proposals where id=?", proposal))?.status,
      { timeout: 10000 }).toBe("expired");
    await expect.poll(async () => (await one<{ value: string }>(app.db, "select value from kv where key=?", "personal-skill-asked:member-a/weekly-check"))?.value,
      { timeout: 10000 }).toBeTruthy();
    await vi.dynamicImportSettled();
    expect(await runCounts(app)).toEqual(before);
    expect(await all(app.db, "select id from runs where kind in ('profile-review','role-merge') and status='queued'")).toEqual([]);
  } finally {
    await server.close();
    app.db.close();
  }

  feedbackMustNotRun = false;
  writeHomeConfig(home, {});
  app = await testApp(home);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    expect(__testHandlers.has("profile-review")).toBe(true);
    expect(__testHandlers.has("role-merge")).toBe(true);
    expect(consumerIds()).toEqual(expect.arrayContaining(consumers));
    expect(ROUTE_RULES[reviewRoute]).toBe("owner");
    const resumed = await server.inject({ method: "POST", url: "/api/profiles/code-review/review" });
    expect(resumed.statusCode).toBe(200);
    expect(resumed.json()).toMatchObject({ kind: "profile-review", status: "queued", input: { target: "code-review" } });
    expect((await profileDetail(app, "code-review")).usage).toMatchObject({ runs30d: { done: 2, failed: 1 }, lastReviewAt: reviewAt });
    expect((await one<{ status: string }>(app.db, "select status from profile_proposals where id=?", proposal))?.status).toBe("expired");
    expect(readFileSync(join(app.libraryDir, "_roles", "reviewer.md"), "utf8")).toContain("（补充：先列依据）");
  } finally {
    await server.close();
    app.db.close();
  }
}, 180000);
