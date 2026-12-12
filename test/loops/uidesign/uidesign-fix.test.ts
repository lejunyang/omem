import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify from "fastify";
import "../../../src/kernel/agent/jobs.ts";
import { setSandboxSupportForTests } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { getRun, runUser, startWorker, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace, getSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { loadPlugins } from "../../../src/kernel/modules/plugins/registry.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { checkFindings, recordCheck } from "../../../src/loops/uidesign/checks.ts";
import { lintSources } from "../../../src/loops/uidesign/check/source-lint.ts";
import { registerUiDesignFixRoutes } from "../../../src/loops/uidesign/http/fix.ts";
import { settleFix, startFix } from "../../../src/loops/uidesign/fix.ts";
import { setLintSpecForTests } from "../../../src/loops/uidesign/lint.ts";
import type { Spec } from "../../../src/loops/uidesign/types.ts";
import { testApp } from "../../helpers.ts";

const lintSpec = JSON.parse(readFileSync(join(import.meta.dirname, "../../fixtures", "uidesign", "lint-spec.json"), "utf8")) as Spec;
const app = testApp();
let repoDir = "";
let server: Awaited<ReturnType<typeof startServer>>;
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const gitIn = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8", env }).trim();
/** The coder's turns: the first, then one per “这一轮作废了”. */
const fixScript = (...turns: unknown[][]) => `FIX_SCRIPT:${Buffer.from(JSON.stringify(turns)).toString("base64")}`;
const owner: ToolContext = { app, userId: "owner", actor: "user", runId: null, spaceId: "shop", spaces: null, tools: null };
const CSS = ".withdraw {\n  color: #333333;\n  padding-top: 12px;\n}\n";

beforeAll(async () => {
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "uidesign-fix", FAKE_FIX_TAG: `${process.pid}-${Date.now()}-` } })];
  app.config.notify.quietStart = 0;
  app.config.notify.quietEnd = 0;
  // The heavier tier would be chosen by the change; the delegation goes by the lightest, once.
  app.config.review = { ...app.config.review, tiers: [
    { id: "standard", name: "标准", guide: "", when: { any: [{ field: "change.files", op: "gte", value: 1 }] }, checks: ["reviewer"], maxRounds: 3, lead: false, confirmPlan: true },
    { id: "light", name: "轻", guide: "", when: null, checks: ["reviewer"], maxRounds: 3, lead: false, confirmPlan: false },
  ] } as never;
  repoDir = mkdtempSync(join(tmpdir(), "omem-fix-repo-"));
  writeFileSync(join(repoDir, "README.md"), "示例商城\n");
  gitIn("init", "-q", "-b", "main");
  gitIn("add", "-A");
  gitIn("commit", "-q", "-m", "init");
  // The development branch the walkthrough looked at.
  gitIn("checkout", "-q", "-b", "feature/refund");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src", "refund.css"), CSS);
  writeFileSync(join(repoDir, "src", "refund.ts"), "export const withdraw = () => fetch('/api/refund/withdraw');\n");
  gitIn("add", "-A");
  gitIn("commit", "-q", "-m", "退款撤回");
  gitIn("checkout", "-q", "main");
  createSpace(app, { id: "shop", name: "示例商城" });
  createSpace(app, { id: "shop-web", name: "示例商城前端", kind: "repo", rootPath: repoDir, parentId: "shop" });
  updateSpace(app, "shop-web", { settings: { setupCommand: "none" } });
  createSpace(app, { id: "shop-admin", name: "示例商城后台", kind: "repo", rootPath: repoDir, parentId: "shop" });
  setLintSpecForTests(() => lintSpec);
  createUser(app, { id: "lin", name: "小林" });
  addMember(app, "shop", "lin", "editor");
  addMember(app, "shop-web", "lin", "editor");
  addMember(app, "shop-admin", "lin", "editor");
  await loadPlugins(app, undefined, (m) => m.id === "uidesign");
  server = await startServer(app, { port: 0, quiet: true });
  startWorker(app);
}, 60_000);
afterAll(async () => {
  stopWorker();
  releaseAll();
  setLintSpecForTests(null);
  setSandboxSupportForTests(undefined);
  await server?.close();
});

const grant = (user: string, space: string) => {
  const at = new Date().toISOString();
  run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,?,?,?,?)", user, "uidesign.fix", "space", space, "allow", at, "owner", at);
};

describe("只改样式的交办", () => {
  it("设置 fixPaths 时校验；没配的仓库、没有能力的成员、不能进沙箱都被拒", async () => {
    expect(() => updateSpace(app, "shop-web", { settings: { ...getSpace(app, "shop-web").settings, uidesign: { fixPaths: ["../x"] } } })).toThrow(/相对路径/);
    // Not set yet: no style-only delegation in this repository.
    await expect(startFix(app, { userId: "owner", repoSpace: "shop-web", branch: "feature/refund", request: "撤回按钮间距改小" })).rejects.toThrow(/uidesign\.fixPaths/);
    updateSpace(app, "shop-web", { settings: { ...getSpace(app, "shop-web").settings, uidesign: { fixPaths: "src/**/*.css" } } });
    expect((getSpace(app, "shop-web").settings.uidesign as { fixPaths: string[] }).fixPaths).toEqual(["src/**/*.css"]);
    await expect(startFix(app, { userId: "owner", repoSpace: "shop-web", branch: "nope", request: "x" })).rejects.toThrow(/没有分支 nope/);
    await expect(startFix(app, { userId: "owner", repoSpace: "shop-web", branch: "feature/refund" })).rejects.toThrow(/request|findings/);

    // A member without uidesign.fix: the tool is not theirs, the host refuses too.
    const lin: ToolContext = { ...owner, userId: "lin" };
    const refused = await callTool(lin, "uidesign_fix", { repo_space: "shop-web", branch: "feature/refund", request: "撤回按钮间距改小" });
    expect(refused.isError).toBe(true);
    await expect(startFix(app, { userId: "lin", repoSpace: "shop-web", branch: "feature/refund", request: "x" })).rejects.toThrow(/uidesign\.fix/);
    // Given on another repository only: still not here.
    grant("lin", "shop-admin");
    await expect(startFix(app, { userId: "lin", repoSpace: "shop-web", branch: "feature/refund", request: "x" })).rejects.toThrow(/uidesign\.fix/);
    grant("lin", "shop-web");
    setSandboxSupportForTests({ ok: false, reason: "测试机没有沙箱" });
    await expect(startFix(app, { userId: "lin", repoSpace: "shop-web", branch: "feature/refund", request: "x" })).rejects.toThrow(/沙箱/);
    // The machine could, but the coding run is not in one: it stops before the coder writes anything.
    setSandboxSupportForTests({ ok: true });
    const r = await callTool(lin, "uidesign_fix", { repo_space: "shop-web", branch: "feature/refund", request: `撤回按钮颜色换成 token ${fixScript([{ write: "src/refund.css", text: "a{}" }])}` });
    expect(r.isError, r.text).toBe(false);
    const runId = /运行 (\S+?)。/.exec(r.text)![1];
    const failed = await waitForRun(app, runId);
    expect(failed.status).toBe("failed");
    expect(String(failed.error)).toContain("没进沙箱");
    expect(runUser(app, runId)).toBe("lin");
    setSandboxSupportForTests(undefined);
  }, 180_000);

  it("越界的一轮回退后重做；结果在新的 fix/ 分支上；评审一档一次；做完重查问题标“已改”", async () => {
    // A finding from an earlier check of the branch: the color is not a token.
    const found = lintSources([{ path: "src/refund.css", text: CSS }], lintSpec).findings.filter((f) => f.rule === "token-color");
    expect(found.length).toBeGreaterThan(0);
    const check = recordCheck(app, { spaceId: "shop-web", runId: null, kind: "source", target: "work:walkthrough", outcome: "errors", findings: found, by: "owner" });
    const findingIds = checkFindings(app, check.id).filter((f) => f.rule === "token-color").map((f) => f.id);
    const before = gitIn("rev-parse", "feature/refund");

    const fixed = CSS.replace("#333333", "var(--text)");
    const res = await callTool(owner, "uidesign_fix", {
      repo_space: "shop-web", branch: "feature/refund", findings: findingIds,
      request: `撤回按钮的颜色用规范的 token。${fixScript(
        // First turn: also touches the logic file (outside src/**/*.css) and adds a file there.
        [{ write: "src/refund.css", text: fixed }, { write: "src/refund.ts", text: "export const withdraw = () => null;\n" }, { write: "src/extra.ts", text: "export {};\n" }],
        // Done again: only the style file.
        [{ write: "src/refund.css", text: fixed }],
      )}`,
    });
    expect(res.isError, res.text).toBe(false);
    const runId = /运行 (\S+?)。/.exec(res.text)![1];
    const branch = /工作分支 (fix\/\S+?)（/.exec(res.text)![1];
    expect(branch).toMatch(/^fix\/refund-/);
    const root = getRun(app, runId);
    expect(root.input).toMatchObject({ taskMode: false, preCheck: false, design: "never", reviewTier: "light", fromBranches: { "shop-web": branch }, uidesignFix: { repo: "shop-web", from: "feature/refund", branch, paths: ["src/**/*.css"], findings: findingIds, by: "owner" } });
    const task = String(root.input.task);
    for (const part of ["# 只改样式", "只改样式：样式文件", "src/**/*.css", "这一轮的改动整轮作废", `工作分支是 ${branch}`, "token-color src/refund.css:2", "color: #333333"]) expect(task, part).toContain(part);

    const done = await waitForRun(app, runId);
    expect(done.status, String(done.error ?? "")).toBe("done");
    expect(done.output.verdict).toBe("approved");
    // The review: the lightest tier, once for the batch.
    expect(done.output.reviewPlan).toMatchObject({ tier: "light", maxRounds: 1, confirmPlan: false });
    expect(String(done.output.coderSummary)).toContain("回退后重做");
    // The first turn's logic change and new file were undone; the work is on the fix branch only.
    const files = gitIn("diff", "--name-only", `feature/refund..${branch}`).split("\n").filter(Boolean);
    expect(files).toEqual(["src/refund.css"]);
    expect(gitIn("show", `${branch}:src/refund.css`)).toContain("var(--text)");
    expect(gitIn("rev-parse", "feature/refund")).toBe(before);
    expect(gitIn("rev-parse", "main")).not.toBe(gitIn("rev-parse", branch));
    expect(getRun(app, runId).output.fixStrikes).toBe(0);

    // Done: the findings checked again in its workspace, the ones gone marked fixed (once).
    await settleFix(app, runId);
    expect(checkFindings(app, check.id).filter((f) => findingIds.includes(f.id)).map((f) => f.status)).toEqual(findingIds.map(() => "fixed"));
    expect(getRun(app, runId).output.fixRecheck).toMatchObject({ fixed: findingIds, still: [] });
    expect(await settleFix(app, runId)).toBe(false);
  }, 240_000);

  it("连续两轮越界：改动回退、交办停下；HTTP 接口同工具", async () => {
    const out = [{ write: "src/refund.ts", text: "export const withdraw = () => 1;\n" }];
    const web = Fastify();
    registerUiDesignFixRoutes(web, app, (req) => String(req.headers["x-user"]));
    const res = await web.inject({ method: "POST", url: "/api/uidesign/fix", headers: { "x-user": "owner" }, payload: { repo_space: "shop-web", branch: "feature/refund", request: `改一下撤回按钮 ${fixScript(out, out)}` } });
    expect(res.statusCode, res.body).toBe(200);
    const { runId, branch } = res.json() as { runId: string; branch: string };
    expect((await web.inject({ method: "POST", url: "/api/uidesign/fix", headers: { "x-user": "owner" }, payload: { repo_space: "shop-web", branch: "feature/refund" } })).statusCode).toBe(400);
    await web.close();
    const r = await waitForRun(app, runId);
    expect(r.status).toBe("failed");
    expect(String(r.error)).toContain("连续 2 次改了允许范围以外的文件");
    expect(String(r.error)).toContain("src/refund.ts");
    expect(getRun(app, runId).output).toMatchObject({ fixStrikes: 2, fixStopped: { files: [{ space: "shop-web", files: ["src/refund.ts"] }] } });
    // Nothing of it stayed: the branch is where it was cut, the workspace clean.
    expect(gitIn("rev-parse", branch)).toBe(gitIn("rev-parse", "feature/refund"));
    const [wt] = r.output.worktrees as { path: string }[];
    expect(readFileSync(join(wt.path, "src", "refund.ts"), "utf8")).toContain("fetch('/api/refund/withdraw')");
    expect(existsSync(join(wt.path, "src", "extra.ts"))).toBe(false);
  }, 180_000);
});
