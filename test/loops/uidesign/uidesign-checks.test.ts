import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { codeChainFor, trySettleCodeChain } from "../../../src/loops/coding/tasks/code-chain.ts";
import { worktreesOf } from "../../../src/loops/coding/code.ts";
import { addTask, listTasks, updateTask } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { __testHandlers, addRunEvent, createRun, runUser, getRun, runEvents, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { matchesReview, reviewChecks, type ReviewMetrics } from "../../../src/loops/coding/review/review.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { all, run as sql, dbLater } from "../../../src/core/db.ts";
import { commitLibrary, git } from "../../../src/core/git.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, OWNER } from "../../../src/core/users.ts";
import { loadPlugins } from "../../../src/kernel/modules/plugins/registry.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { carryStatus, checkFindings, listChecks, recordCheck, updateFindings } from "../../../src/loops/uidesign/checks.ts";
import { registerUiDesignCheckRoutes } from "../../../src/loops/uidesign/http/checks.ts";
import { FINISH_LINT_HOLDS, finishTarget, UNPASSED_MARK } from "../../../src/loops/uidesign/finish-lint.ts";
import { saveProbe } from "../../../src/loops/uidesign/probe/store.ts";
import { listSpecProposals } from "../../../src/loops/uidesign/spec-proposals.ts";
import type { Finding, Probe } from "../../../src/loops/uidesign/types.ts";
import { testApp } from "../../helpers.ts";

const FIXTURE = join(import.meta.dirname, "../../fixtures", "uidesign", "example-spec");

/** A data directory with the example spec in its library, used by space `shop` (and its repositories). */
async function appWithSpec() {
  const app = await testApp();
  cpSync(FIXTURE, join(app.libraryDir, "_uidesign", "example-shop"), { recursive: true });
  // A spec whose tokens do not read: a check must say so, not pass everything as “no spec”.
  mkdirSync(join(app.libraryDir, "_uidesign", "broken"), { recursive: true });
  writeFileSync(join(app.libraryDir, "_uidesign", "broken", "tokens.json"), "{ not json");
  commitLibrary(app.libraryDir, "test: specs");
  await createSpace(app, { id: "shop", name: "示例商城" });
  await updateSpace(app, "shop", { settings: { uidesign: { spec: "example-shop" } } });
  return app;
}

describe("finish_task 时的界面规范检查", () => {
  let app: Awaited<ReturnType<typeof testApp>>, repo: string, root: Awaited<ReturnType<typeof createRun>>, base: string;
  const sh = (...args: string[]) => {
    const r = git(repo, ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
    if (!r.ok) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const commit = (file: string, text: string, seq: number) => {
    writeFileSync(join(repo, file), text);
    sh("add", "--", file);
    sh("commit", "-qm", `T${seq}\n\nOmem-Task: T${seq}`);
  };
  const ctx = (): ToolContext => ({ userId: "owner", app, runId: root.id, spaceId: "shop-web", spaces: ["shop", "shop-web"], tools: new Set(["finish_task"]), actor: "agent", role: "coder" });
  const task = async (title: string) => {
    const t = await addTask(app, root.id, { title, kind: "build" }, "coder");
    await updateTask(app, root.id, t.seq, { state: "coding", coderRun: root.id });
    return t.seq;
  };
  const finish = (seq: number) => callTool(ctx(), "finish_task", { task: `T${seq}`, summary: "做完了", validation: "相关测试通过" });
  const state = async (seq: number) => (await listTasks(app, root.id)).find((t) => t.seq === seq)!;

  async function setup(spec: string | null) {
    app = await appWithSpec();
    repo = join(app.home, "shop-web");
    mkdirSync(repo);
    sh("init", "-qb", "work");
    writeFileSync(join(repo, "README.md"), "x\n");
    sh("add", "-A");
    sh("commit", "-qm", "init");
    base = sh("rev-parse", "HEAD");
    await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: repo });
    if (spec) await updateSpace(app, "shop-web", { settings: { uidesign: { spec } } });
    root = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-web", title: "退款页", input: { taskMode: true, task: "退款页样式", repos: ["shop-web"] } });
    await sql(app.db, "update runs set status='running' where id=?", root.id);
    await setRunOutput(app, root.id, { worktrees: [{ path: repo, space: "shop-web", base, start: base, branch: "work", commits: true }] });
  }
  const teardown = () => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); };

  it("挡住带错误的项，改好后通过；只有提醒的照常完成并附上结果", async () => {
    await setup("example-shop");
    try {
      const t1 = await task("退款页间距");
      commit("refund.css", ".refund {\n  margin: 7px;\n}\n", t1);
      const held = await finish(t1);
      expect(held.isError).toBe(true);
      expect(held.text).toContain("界面规范检查没过（这一项第 1 次）");
      expect(held.text).toContain("spacing-scale refund.css:2 margin: 7px → 改成档位里的 8px");
      expect((await state(t1)).state).toBe("coding");

      commit("refund.css", ".refund {\n  margin: 8px;\n}\n", t1);
      const ok = await finish(t1);
      expect(ok.isError, ok.text).toBe(false);
      expect((await state(t1)).state).toBe("done");
      const checks = await listChecks(app, null, { work: root.id });
      expect(checks.map((c) => c.outcome)).toEqual(["clean", "blocked"]);
      expect(checks[0]).toMatchObject({ kind: "source", target: finishTarget(root.id, t1), taskSeq: t1, spec: "example-shop", spaceId: "shop-web" });

      // A plain button where the spec has a component: a warning, the task is done with the result on it.
      const t2 = await task("退款按钮");
      commit("Refund.vue", "<template>\n  <button>撤回</button>\n</template>\n", t2);
      const warned = await finish(t2);
      expect(warned.isError, warned.text).toBe(false);
      expect(warned.text).toContain("界面规范检查有 1 条提醒");
      expect((await state(t2)).state).toBe("done");
      expect((await state(t2)).notes.at(-1)!.text).toContain("raw-control");
    } finally { teardown(); }
  });

  it("没有规范、关了设置、规范读不了都不挡", async () => {
    // No spec on the repository's space (nor on a parent): nothing is checked, nothing is kept.
    await setup(null);
    try {
      const t = await task("无规范");
      commit("a.css", ".a { margin: 7px; }\n", t);
      expect((await finish(t)).isError).toBe(false);
      expect(await all(app.db, "select id from uidesign_checks")).toHaveLength(0);
    } finally { teardown(); }

    await setup("example-shop");
    try {
      // The module's settings are not part of the core Config type (src/loops/uidesign/module/data.ts).
      (app.config as Record<string, unknown>).uidesign = { lintOnFinish: false };
      const t = await task("关了");
      commit("a.css", ".a { margin: 7px; }\n", t);
      expect((await finish(t)).isError).toBe(false);
      expect(await all(app.db, "select id from uidesign_checks")).toHaveLength(0);
    } finally { teardown(); }

    await setup("broken");
    try {
      const t = await task("规范读不了");
      commit("a.css", ".a { margin: 7px; }\n", t);
      const r = await finish(t);
      expect(r.isError, r.text).toBe(false);
      expect(r.text).toContain("设计规范读不了");
      expect((await state(t)).state).toBe("done");
      expect((await listChecks(app, null, { work: root.id }))[0].outcome).toBe("unchecked");
    } finally { teardown(); }
  });

  it(`连续挡 ${FINISH_LINT_HOLDS} 次后放行，标给评审；忽略过的问题再查时仍是忽略`, async () => {
    await setup("example-shop");
    try {
      const t = await task("一直没改");
      commit("a.css", ".a {\n  margin: 7px;\n}\n", t);
      for (let i = 1; i <= FINISH_LINT_HOLDS; i++) {
        const r = await finish(t);
        expect(r.isError).toBe(true);
        expect(r.text).toContain(`第 ${i} 次`);
      }
      const released = await finish(t);
      expect(released.isError, released.text).toBe(false);
      expect(released.text).toContain(UNPASSED_MARK);
      expect((await state(t)).state).toBe("done");
      expect((await state(t)).notes.some((n) => n.kind === "host" && n.text.startsWith(UNPASSED_MARK))).toBe(true);

      // Someone ignores the error on the check: the next check of the same task carries it, and it no longer holds.
      const t2 = await task("忽略");
      commit("b.css", ".b {\n  margin: 7px;\n}\n", t2);
      expect((await finish(t2)).isError).toBe(true);
      const [held] = await listChecks(app, null, { target: finishTarget(root.id, t2) });
      const [f] = await checkFindings(app, held.id, "open");
      expect(await updateFindings(app, { userId: OWNER, runId: null, conversationId: null }, null, [{ id: f.id, status: "ignored", note: "退款页的特殊间距" }])).toEqual([{ id: f.id, status: "ignored" }]);
      // A line added above moves the finding; it is still the same one.
      commit("b.css", "/* 退款 */\n.b {\n  margin: 7px;\n}\n", t2);
      const again = await finish(t2);
      expect(again.isError, again.text).toBe(false);
      const last = (await listChecks(app, null, { target: finishTarget(root.id, t2) }))[0];
      expect(last).toMatchObject({ outcome: "clean", summary: { error: 0, ignored: 1 } });
      expect((await checkFindings(app, last.id, "ignored"))[0]).toMatchObject({ note: "退款页的特殊间距", line: 3 });
    } finally { teardown(); }
  });
});

describe("问题清单：状态、权限、例外和接口", async () => {
  const app = await appWithSpec();
  const finding = (over: Partial<Finding> = {}): Finding => ({ id: "src:a.css:2:spacing-scale:0", rule: "spacing-scale", layer: "source", level: "error", file: "src/a.css", line: 2, actual: "margin: 7px", fix: "8px", status: "open", ...over });
  const owner = { userId: OWNER, runId: null, conversationId: null };

  beforeAll(async () => {
    await createUser(app, { id: "lin", name: "小林" });
    await createUser(app, { id: "wang", name: "小王" });
    await addMember(app, "shop", "lin", "editor");
  });
  afterAll(() => app.db.close());

  it("按空间限定：看不到空间的人改不了状态；记成例外生成一条规范提议", async () => {
    const c = await recordCheck(app, { spaceId: "shop", runId: null, kind: "source", target: "run:demo", outcome: "errors", findings: [finding(), finding({ id: "src:a.css:5:token-color:1", rule: "token-color", line: 5, actual: "#123456" })], by: OWNER });
    const [a, b] = await checkFindings(app, c.id);
    expect((await updateFindings(app, { ...owner, userId: "wang" }, [], [{ id: a.id, status: "fixed" }]))[0].error).toBe("没有这条问题");
    expect(await updateFindings(app, { ...owner, userId: "lin" }, ["shop"], [{ id: a.id, status: "fixed" }])).toEqual([{ id: a.id, status: "fixed" }]);
    // An exception needs a reason, and only with ignored.
    expect((await updateFindings(app, owner, null, [{ id: b.id, status: "ignored", exception: true }]))[0].error).toContain("note");
    expect((await updateFindings(app, owner, null, [{ id: b.id, status: "fixed", exception: true }]))[0].error).toContain("ignored");
    const [made] = await updateFindings(app, owner, null, [{ id: b.id, status: "ignored", note: "旧页面的品牌色块", exception: true }]);
    expect(made.proposal).toMatch(/^usp/);
    const [p] = await listSpecProposals(app, { spec: "example-shop", spaces: null });
    expect(p).toMatchObject({ id: made.proposal, kind: "exception", space: "shop", status: "pending", change: { value: { rule: "token-color", file: "src/a.css", reason: "旧页面的品牌色块", by: OWNER } } });
    expect((await listChecks(app, null, { target: "run:demo" }))[0].summary).toMatchObject({ error: 0, ignored: 1 });
  });

  it("页面问题记成例外带上元素的选择器，不放过整页", async () => {
    // A page finding names its node by the selector: the exception is for that element on that page.
    const page = await recordCheck(app, { spaceId: "shop", runId: null, kind: "page", target: "https://shop.example/orders/10086#scene=default", outcome: "errors", by: OWNER,
      findings: [
        finding({ id: "page:spacing-scale:n7:gap", layer: "rule", file: undefined, line: undefined, node: ".refund-dialog > .amount-bar", actual: "间距 7px" }),
        finding({ id: "page:token-color:root:bg", rule: "token-color", layer: "rule", file: undefined, line: undefined, node: undefined, actual: "背景色：#123456" }),
      ] });
    const [withNode, noNode] = await checkFindings(app, page.id);
    const [made] = await updateFindings(app, owner, null, [{ id: withNode.id, status: "ignored", note: "金额条的特殊间距", exception: true }]);
    const p = (await listSpecProposals(app, { spec: "example-shop", spaces: null })).find((x) => x.id === made.proposal)!;
    expect(p.change.value).toMatchObject({ rule: "spacing-scale", page: "/orders/10086", selector: ".refund-dialog > .amount-bar" });
    // Without an element the exception would cover the whole page: refused, the finding stays as it was.
    const [refused] = await updateFindings(app, owner, null, [{ id: noNode.id, status: "ignored", note: "整页的底色", exception: true }]);
    expect(refused.error).toContain("放过整页");
    expect((await checkFindings(app, page.id, "open")).map((f) => f.id)).toContain(noNode.id);
    // A prototype's target is not an address: the selector alone.
    const proto = await recordCheck(app, { spaceId: "shop", runId: null, kind: "page", target: "proto:udp_demo#scene=empty", outcome: "errors", by: OWNER,
      findings: [finding({ id: "page:spacing-scale:n2:gap", layer: "rule", file: undefined, line: undefined, node: ".empty-state", actual: "间距 5px" })] });
    const [made2] = await updateFindings(app, owner, null, [{ id: (await checkFindings(app, proto.id))[0].id, status: "ignored", note: "空态的留白", exception: true }]);
    const p2 = (await listSpecProposals(app, { spec: "example-shop", spaces: null })).find((x) => x.id === made2.proposal)!;
    expect(p2.change.value).toMatchObject({ selector: ".empty-state" });
    expect((p2.change.value as { page?: string }).page).toBeUndefined();
  });

  it("重新检查同一对象时只沿用忽略：改好过的再出现算没改好", async () => {
    const c = await recordCheck(app, { spaceId: "shop", runId: null, kind: "source", target: "run:carry", outcome: "errors", findings: [finding(), finding({ id: "x2", line: 9, actual: "margin: 9px" })], by: OWNER });
    const [a, b] = await checkFindings(app, c.id);
    await updateFindings(app, owner, null, [{ id: a.id, status: "ignored", note: "保留" }, { id: b.id, status: "fixed" }]);
    const next = await carryStatus(app, "shop", "run:carry", "source", [finding({ line: 4, id: "src:a.css:4:spacing-scale:0" }), finding({ id: "x2", line: 9, actual: "margin: 9px" })]);
    expect(next.map((f) => [f.status, f.note])).toEqual([["ignored", "保留"], ["open", undefined]]);
    // Another target does not inherit.
    expect((await carryStatus(app, "shop", "run:other", "source", [finding()]))[0].status).toBe("open");
  });

  it("先按空间、交办、运行和对象筛选，再限制条数", async () => {
    const base = { spaceId: "shop", runId: "run-a", workId: "work-a", kind: "source" as const, target: "run:a", outcome: "clean" as const, findings: [], by: OWNER };
    const match = await recordCheck(app, base);
    for (let i = 0; i < 5; i++) await recordCheck(app, { ...base, runId: "run-b" });
    const q = { space: "shop", work: base.workId, run: base.runId, target: base.target, limit: 1 };
    expect((await listChecks(app, ["shop"], q)).map((c) => c.id)).toEqual([match.id]);
    expect(await listChecks(app, ["shop"], { ...q, target: "run:b" })).toEqual([]);
    expect(await listChecks(app, [], { work: base.workId })).toEqual([]);
  });

  it("接口：列表、读一次检查、批量改状态，都只到能看的空间", async () => {
    const c = await recordCheck(app, { spaceId: "shop", runId: null, kind: "source", target: "run:web", outcome: "errors", findings: [finding()], by: OWNER });
    const web = Fastify();
    registerUiDesignCheckRoutes(web, app, (req) => String(req.headers["x-user"] ?? OWNER));
    const list = (await web.inject({ url: "/api/uidesign/checks?space=shop", headers: { "x-user": "lin" } })).json() as { checks: { id: string }[] };
    expect(list.checks.map((x) => x.id)).toContain(c.id);
    expect((await web.inject({ url: "/api/uidesign/checks?space=shop", headers: { "x-user": "wang" } })).statusCode).toBe(403);
    expect((await web.inject({ url: `/api/uidesign/checks/${c.id}`, headers: { "x-user": "wang" } })).statusCode).toBe(404);
    const one = (await web.inject({ url: `/api/uidesign/checks/${c.id}`, headers: { "x-user": "lin" } })).json() as { findings: { id: string }[] };
    const res = await web.inject({ method: "POST", url: "/api/uidesign/findings/status", headers: { "x-user": "lin" }, payload: { updates: [{ id: one.findings[0].id, status: "fixed", note: "已改" }] } });
    expect(res.json()).toEqual({ results: [{ id: one.findings[0].id, status: "fixed" }] });
    const fixed = (await web.inject({ url: "/api/uidesign/findings?space=shop&status=fixed", headers: { "x-user": "lin" } })).json() as { findings: { id: string; statusBy: string; note: string }[] };
    expect(fixed.findings.find((f) => f.id === one.findings[0].id)).toMatchObject({ statusBy: "lin", note: "已改" });
    await web.close();
  });

  it("uidesign_check 对页面快照跑页面检查并存下；uidesign_findings 读清单、评审里不能改", async () => {
    const probe: Probe = { source: "browser", url: "https://shop.example.test/refund/1", viewport: [1440, 900], dpr: 1, scene: "审核中", at: "2026-12-10T00:00:00Z", root: { id: "n0", sel: "body", tag: "body", box: [0, 0, 1440, 900], style: {}, children: [] } };
    const id = saveProbe(app, null, probe, "shop");
    const ctx: ToolContext = { app, userId: OWNER, runId: null, spaceId: "shop", spaces: null, actor: "agent", tools: null };
    const r = await callTool(ctx, "uidesign_check", { probe: id });
    expect(r.isError, r.text).toBe(false);
    const check = /检查 (uck\w+)/.exec(r.text)![1];
    expect((await listChecks(app, null, { target: "https://shop.example.test/refund/1#scene=审核中" }))[0]).toMatchObject({ id: check, kind: "page", probeId: id, scene: "审核中" });
    expect((await callTool(ctx, "uidesign_check", { target: "https://shop.example.test" })).text).toContain("给 probe");
    // Someone who cannot read the probe's space does not get it.
    const member: ToolContext = { ...ctx, userId: "wang", spaces: [] };
    expect((await callTool(member, "uidesign_check", { probe: id })).isError).toBe(true);

    const listed = await callTool(ctx, "uidesign_findings", { space: "shop" });
    expect(listed.text).toContain(check);
    const c = await recordCheck(app, { spaceId: "shop", runId: null, kind: "source", target: "run:review", outcome: "errors", findings: [finding()], by: OWNER });
    const [f] = await checkFindings(app, c.id);
    expect((await callTool(ctx, "uidesign_findings", { check: c.id })).text).toContain(`[${f.id}]`);
    const review: ToolContext = { ...ctx, tools: new Set(["uidesign_findings", "submit_review"]) };
    expect((await callTool(review, "uidesign_findings", { update: [{ id: f.id, status: "fixed" }] })).isError).toBe(true);
    expect((await callTool(ctx, "uidesign_findings", { update: [{ id: f.id, status: "fixed" }] })).text).toContain("fixed");
  });
});

describe("评审项“界面规范”", () => {
  it("装了插件就是评审项：改了界面文件、仓库有规范时提醒评审负责人考虑它", async () => {
    const app = await testApp();
    try {
      await loadPlugins(app, undefined, (m) => m.id === "uidesign");
      const checker = reviewChecks(app).find((c) => c.name === "uidesign-checker");
      expect(checker).toMatchObject({ label: "界面规范", blocks: "major", builtin: false, missing: false });
      const metrics = (m: Partial<ReviewMetrics>): ReviewMetrics => ({ "change.lines": 10, "change.codeLines": 10, "change.files": 1, "change.repos": 1, "change.paths": ["src/Refund.vue"], "change.checksPassed": true, "change.uiSpec": true, "task.text": "退款页", ...m });
      expect(matchesReview(checker!.when, metrics({}))).toBe(true);
      expect(matchesReview(checker!.when, metrics({ "change.uiSpec": false }))).toBe(false);
      expect(matchesReview(checker!.when, metrics({ "change.paths": ["src/refund.ts"] }))).toBe(false);
      // The owner's own entry wins over what the profile offers.
      app.config.review.checks = { "uidesign-checker": { label: "界面", blocks: "minor", when: null, guide: "" } } as never;
      expect(reviewChecks(app).filter((c) => c.name === "uidesign-checker")).toEqual([expect.objectContaining({ label: "界面", blocks: "minor" })]);
    } finally { app.db.close(); }
  });
});

/** Run a queued run's handler the way the worker does, and mark it finished. */
async function work(app: Awaited<ReturnType<typeof testApp>>, id: string) {
  await sql(app.db, "update runs set status = 'running' where id = ?", id);
  const r = await getRun(app, id);
  const out = await __testHandlers.get(r.kind)!({
    app, run: r, signal: new AbortController().signal,
    event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)),
    output: (data) => setRunOutput(app, id, data),
  }) as Record<string, unknown>;
  await setRunOutput(app, id, out ?? {});
  await sql(app.db, "update runs set status = 'done' where id = ?", id);
  await trySettleCodeChain(app, id);
  return out;
}

describe("假 Agent 走通", () => {
  it("编码 Agent 改了样式、交付被挡、照建议改好后再交", async () => {
    const app = await appWithSpec();
    app.config.agents.profiles.push(agentProfileSchema.parse({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "tasks", FAKE_UI_LINT: "1" }, idleTimeoutMs: 60000 }));
    app.config.agents.default = "fake";
    const dir = mkdtempSync(join(tmpdir(), "omem-uicheck-"));
    const g = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    g("init", "-q", "-b", "main");
    writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
    g("add", "-A");
    g("commit", "-q", "-m", "init");
    await createSpace(app, { id: "shop-web", name: "商城前端", kind: "repo", rootPath: dir });
    await updateSpace(app, "shop-web", { settings: { uidesign: { spec: "example-shop" } } });
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const t = await createThread(app, { channel: "web", spaceId: "shop-web", userId: OWNER });
      const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "shop-web", title: "交办", input: { conversationId: t.id } });
      const r1 = await createRun(app, { userId: await runUser(app, ask.id), kind: "code", spaceId: "shop-web", title: "退款页", input: { task: "退款只按未发货的行计算，退款页加样式", repos: ["shop-web"], taskMode: true }, parentId: ask.id });
      await codeChainFor(app, r1);
      await work(app, r1.id);
      const said = (await runEvents(app, r1.id)).map((e) => JSON.stringify(e.data)).join("\n");
      expect(said).toContain("界面检查：被挡");
      const t1 = (await listTasks(app, r1.id))[0];
      expect(t1.state).toBe("done");
      const checks = await listChecks(app, null, { target: finishTarget(r1.id, t1.seq) });
      expect(checks.map((c) => c.outcome)).toEqual(["clean", "blocked"]);
      const wt = (await worktreesOf(app, r1.id))[0].path;
      expect(git(wt, ["show", "HEAD:refund.css"]).stdout).toContain("margin: 8px;");
    } finally {
      await server.close();
      app.db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
