import { seqMap } from "../../../../src/core/seq.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import "../../../../src/kernel/agent/jobs.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { saveAgentSpec, saveSkill } from "../../../../src/kernel/agent/prompt/specs.ts";
import { __testHandlers, addRunEvent, createRun, getRun, runEvents, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { createBranchReview } from "../../../../src/loops/coding/code.ts";
import { keepSession, sessionFor, sessionOf } from "../../../../src/loops/coding/branch/code-overlap.ts";
import { reviewsOf } from "../../../../src/loops/coding/review/review.ts";
import { setReviewRetryDelayForTests } from "../../../../src/loops/coding/review/review-chain.ts";
import { reviewSessions, sessionExecution } from "../../../../src/loops/coding/review/sessions.ts";
import { workState } from "../../../../src/loops/coding/tasks/code-tasks.ts";
import { all, run, dbLater } from "../../../../src/core/db.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { lessonsOfTask } from "../../../../src/kernel/agent/run/lessons.ts";
import { prepareRun } from "../../../../src/kernel/agent/run/prepare.ts";
import { updateRoleMeta } from "../../../../src/kernel/agent/prompt/builtin-roles.ts";
import { callTool, revokeToolToken } from "../../../../src/agents/tools.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const appFor = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(async () => {
  await new Promise<void>((r) => setImmediate(r));
  for (const app of apps.splice(0)) app.db.close();
});
const ALL = ["reviewer", "review-business", "review-arch", "review-style", "review-history", "review-simplify"];
const names = (s: { names: string[] }[]) => s.map((x) => x.names);

describe("which checks share a session", () => {
  it("puts the built-in checks together unless review-lead divides them, and a profile's check on its own", async () => {
    const app = await appFor();
    saveAgentSpec(app, { name: "security-review", description: "只看鉴权", prompt: "评审", tools: ["search"] }, "user");
    app.config.review = { checks: { "security-review": { label: "安全", blocks: "major", guide: "", when: null } }, rereviewAllEvery: 2 };
    expect(names(reviewSessions(app, { checks: [...ALL].reverse() }))).toEqual([ALL]);
    expect(reviewSessions(app, { checks: ["security-review", "review-business", "reviewer"] })).toEqual([{ names: ["reviewer", "review-business"], at: 0 }, { names: ["security-review"], at: null }]);
    expect(names(reviewSessions(app, { checks: ALL, sessions: { "review-arch": 2, "review-simplify": 2 } }))).toEqual([["reviewer", "review-business", "review-style", "review-history"], ["review-arch", "review-simplify"]]);
    // A check whose AI the owner named runs on that AI, so apart from the others.
    const ai = { profile: "p1", source: "user" as const, reason: "本人指定" };
    expect(names(reviewSessions(app, { checks: ALL.slice(0, 3) }, { reviewExecutions: { "review-business": ai } }))).toEqual([["reviewer", "review-arch"], ["review-business"]]);
    // The single functional pick must not choose the model for its unnamed neighbours.
    const plan = { checks: ALL.slice(0, 3) };
    expect(reviewSessions(app, plan, { reviewExecution: ai })).toEqual([
      { names: ["reviewer"], at: null }, { names: ["review-business", "review-arch"], at: 0 },
    ]);
    // A named check keeps its own session even when two picks happen to use the same AI.
    expect(names(reviewSessions(app, plan, { reviewExecutions: { reviewer: ai }, roundReview: { ais: { "review-business": ai } } }))).toEqual(plan.checks.map(n => [n]));
    // A study names one AI for the whole review, so it can still share a session.
    expect(names(reviewSessions(app, plan, { studyFindingId: "study-1", reviewExecution: ai }))).toEqual([plan.checks]);
    app.config.review.sessions = "two";
    expect(names(reviewSessions(app, { checks: ALL }))).toEqual([["reviewer", "review-arch", "review-history"], ["review-business", "review-style", "review-simplify"]]);
    expect(names(reviewSessions(app, { checks: ["reviewer"] }))).toEqual([["reviewer"]]);
    app.config.review.sessions = "separate";
    expect(names(reviewSessions(app, { checks: ["review-business", "reviewer"] }))).toEqual([["review-business"], ["reviewer"]]);
  });

  it("gives the sessions beside the first, and the later rounds, the models of the rotation", async () => {
    const app = await appFor();
    for (const id of ["m1", "m2"]) app.config.agents.profiles.push({ id, name: id, transport: "acp", command: process.execPath, args: [], env: {}, idleTimeoutMs: 1000 });
    app.config.review = { checks: {}, rereviewAllEvery: 2, rotation: [{ profile: "m1" }, { profile: "m2" }] };
    const plan = { checks: ALL, maxRounds: 3, reasons: [], metrics: {} as never };
    const pick = async (at: number, round: number | null, rotate = true) => (await sessionExecution(app, { names: ["reviewer"], at }, plan, round, rotate))?.profile ?? null;
    expect([await pick(0, 1), await pick(1, 1), await pick(2, 1)]).toEqual([null, "m1", "m2"]);
    expect([await pick(0, 2), await pick(1, 2)]).toEqual(["m1", "m2"]);
    expect([await pick(0, null), await pick(1, null)]).toEqual([null, "m1"]);
    expect(await pick(1, 1, false)).toBeNull();
  });

  it("gives a shared session what each of its checks learned and the skills each was given, no other check's", async () => {
    const app = await appFor();
    const learned = Object.fromEntries(await seqMap(ALL, async (agent) => [agent, (await remember(app, { spaceId: "personal", kind: "experience", subject: agent, content: `${agent} 看退款改动时先对照订单行的发货状态。`, agent, createdBy: "user" })).id]));
    for (const name of ["refund-words", "layers"]) await saveSkill(app, { name, description: `${name} 的做法`, body: "先查口径页。" }, "user");
    for (const [role, skill] of [["review-business", "refund-words"], ["review-arch", "layers"]]) updateRoleMeta(app, role, (m) => ({ ...m, skills: [...m.skills, skill] }), "user");
    const checks = ["reviewer", "review-business"], own = (names: string[]) => names.map((n) => learned[n]).sort();
    const told = async (input: { role: "reviewer" | "review-business"; checks?: string[] }) => (await lessonsOfTask(app, { ...input, spaceId: "personal", userId: "owner", task: "评审退款改动" })).ids.sort();
    expect(await told({ role: "reviewer", checks })).toEqual(own(checks));
    expect(await told({ role: "review-business" })).toEqual(own(["review-business"]));
    app.baseUrl = "http://127.0.0.1:1";
    app.config.agents.ownSandbox.mode = "off";
    const prep = async (checks?: string[]) => { const p = await prepareRun(app, { actor: { role: "reviewer" }, checks, spaceId: "personal", runId: null, userId: "owner" }); await revokeToolToken(p.token); return p; };
    const shared = await prep(checks), alone = await prep();
    expect(shared.recall!.own).toEqual(checks);
    // Listed to be read first, as in a session of its own; the rest of the library is only named.
    expect([shared, alone].map((p) => ["refund-words", "layers"].filter((n) => p.system.includes(`- ${n}：${n} 的做法`)))).toEqual([["refund-words"], []]);
    // Looking one up itself, it sees the same ones.
    const recall = async (checks?: string[]) => (await callTool({ userId: "owner", app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "reviewer", checks }, "recall", {})).text;
    const [both, one] = [await recall(checks), await recall()];
    expect(ALL.filter((n) => both.includes(learned[n]))).toEqual(checks);
    expect(ALL.filter((n) => one.includes(learned[n]))).toEqual(["reviewer"]);
  });

  it("keeps one session for the checks that share it, moves them on together, and starts afresh when they are divided", async () => {
    const app = await appFor();
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "退款", input: { taskMode: true } });
    const group = ["reviewer", "review-business"], ai = { profile: "p1", model: "m" };
    await keepSession(app, r.id, group, "s1", 100, ai);
    expect(await sessionFor(app, r.id, group)).toBe("s1");
    // Verifying a business finding goes on in the shared session, for both.
    await keepSession(app, r.id, "review-business", "s2", 200);
    expect([await sessionOf(app, r.id, "reviewer"), await sessionOf(app, r.id, "review-business")]).toEqual(["s2", "s2"]);
    expect((await workState(app, r.id)).sessions!["review-business"]).toEqual({ id: "s2", used: 200, group: "reviewer", ai });
    // A later stage puts business on its own: not two sessions going on in one.
    expect(await sessionFor(app, r.id, ["review-business"])).toBeUndefined();
    await keepSession(app, r.id, ["review-business"], "s3", 10, ai);
    expect(await sessionFor(app, r.id, ["reviewer"])).toBe("s2");
    expect((await workState(app, r.id)).sessions!["review-business"]).toEqual({ id: "s3", used: 10 });
  });
});

describe("a review whose checks share a session", () => {
  it("records each check's own conclusion, and asks again only for the one the session left out", async () => {
    setReviewRetryDelayForTests(10);
    const app = await appFor();
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "review", FAKE_PLAN: "reviewer,review-business,review-arch", FAKE_LEAVE_OUT: "review-arch" }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    const dir = mkdtempSync(join(tmpdir(), "omem-sessions-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    git("add", "-A"); git("commit", "-q", "-m", "init");
    git("checkout", "-q", "-b", "feature/refund");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 1;\n");
    git("commit", "-qam", "按行退款");
    git("checkout", "-q", "main");
    await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
    // What each check learned goes into the session they share.
    const learned = Object.fromEntries(await seqMap(ALL, async (agent) => [agent, (await remember(app, { spaceId: "shop-api", kind: "experience", subject: agent, content: `${agent} 看退款改动时先对照订单行的发货状态。`, agent, createdBy: "user" })).id]));
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/refund", task: "只退未发货的行", fetch: false, othersWork: true }, undefined, "owner");
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      await __testHandlers.get("code")!({ app, run: await getRun(app, r.id), signal: new AbortController().signal,
        event: (type, data) => dbLater(() => addRunEvent(app, r.id, type, data)), output: (data) => setRunOutput(app, r.id, data) });
      const reviews = await reviewsOf(app, [r.id]);
      expect(reviews.map((x) => [x.check_name, x.verdict]).sort()).toEqual([["review-arch", "approved"], ["review-business", "changes_requested"], ["reviewer", "approved"]]);
      expect(reviews.find((x) => x.check_name === "review-business")!.findings.map((f) => f.title)).toContain("已发货行不能退");
      const events = await runEvents(app, r.id);
      const started = events.filter((e) => e.type === "status" && String((e.data as { text?: string }).text).startsWith("开始评审：")).map((e) => (e.data as { check: string }).check);
      expect(started).toEqual(["reviewer+review-business+review-arch", "review-arch"]);
      // A hand-in that does not say which check it is for is refused.
      const said = events.filter((e) => (e.data as { check?: string }).check === "reviewer+review-business+review-arch" && e.type.startsWith("text")).map((e) => String((e.data as { text?: string }).text)).join("");
      expect(said).toContain('"refused":true');
      expect((await getRun(app, r.id)).output).toMatchObject({ verdict: "changes-requested", reviewStage: "done" });
      const told = (await all<{ memory_id: string }>(app.db, "select distinct memory_id from memory_recalls where run_id = ? and via = 'lesson'", r.id)).map((x) => x.memory_id);
      expect(ALL.filter((name) => told.includes(learned[name]))).toEqual(["reviewer", "review-business", "review-arch"]);
    } finally {
      await server.close();
    }
  }, 120_000);
});
