import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { cloudWhoami } from "../src/auth/cloud-identity.ts";
import { clearBearerCache } from "../src/auth/authenticators.ts";
import { App } from "../src/core/app.ts";
import { closeVault } from "../src/auth/vault.ts";
import { agentProfileSchema } from "../src/core/config.ts";
import { createUser, updateUser } from "../src/core/users.ts";
import { loadPlugins, setPluginEnabled } from "../src/plugins/registry.ts";
import { confirmProbe, probeCloud, probeReceipt, cloudFailure, cloudLevel, lastProbe, reprobeCloudDue } from "../src/agents/cloud-probe.ts";
import { saveDoubaoToken, setDoubaoFetchForTests } from "../src/agents/doubao.ts";
import { runGitExchange, closeAllRunGit, openRunGit, closeRunGit } from "../src/agents/run-git.ts";
import { all, run } from "../src/core/db.ts";
import { cloudTurn, cloudRequest, holdCloudGrants, authorizeCloudGit, issueCloudCredential } from "../src/agents/cloud-tools.ts";
import { getRun, setRunOutput, runEvents, stopRun } from "../src/agents/runs.ts";
import { runRole } from "../src/agents/runner.ts";
import { updateRoleMeta } from "../src/agents/builtin-roles.ts";
import { backendEligibilityReason, doubaoAllowedClasses } from "../src/agents/backend-eligibility.ts";
import { chooseAI } from "../src/agents/choose-ai.ts";
import { policyScope } from "../src/agents/ai-policy.ts";
import { crossFamilyExecution } from "../src/agents/review-chain.ts";
import { addTask, listTasks, updateTask } from "../src/agents/code-tasks.ts";
import { reviewFor } from "../src/agents/review.ts";
import { startServer } from "../src/server/http.ts";
import { fakeCloudReceipt } from "./fake-cloud-probe.ts";
import { gitFixture, git, commit, hasGit } from "./run-git-helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const stop of cleanup.splice(0)) await stop(); setDoubaoFetchForTests(null); clearBearerCache(); });
const profile = agentProfileSchema.parse({ id: "cloud-p3", transport: "doubao", command: "unused" });
const environment = { git: "git version 2.40", node: "v22.18.0", npx: "10.9.0", cli: "0.0.2", commands: {} };
async function fixture() {
  const f = gitFixture();
  const { app } = f;
  updateUser(app, "owner", { email: "owner@example.com" });
  createUser(app, { id: "other", name: "其他用户", email: "other@example.com" });
  app.config.agents.profiles = [profile];
  Object.assign(app.config.agents.cloudTools, { enabled: true, backends: [profile.id], credentialIn: "message", privateAddress: true });
  app.config.agents.doubao.project = "";
  saveDoubaoToken(app.home, { appId: "demo", accessToken: "owner-token", expiresAt: new Date(Date.now() + 7200000).toISOString(), savedAt: "" });
  await loadPlugins(app, [{ dir: resolve(import.meta.dirname, "fixtures/cloud-plugins"), source: "builtin" }]);
  await setPluginEnabled(app, "sandboxkit", true);
  setDoubaoFetchForTests(async () => new Response(JSON.stringify({ code: 0, data: { email: "owner@example.com" } })));
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true, secure: false });
  app.config.webUrl = app.baseUrl;
  cleanup.push(async () => { await closeAllRunGit(app); await server.close(); await setPluginEnabled(app, "sandboxkit", false); closeVault(app.home); app.db.close(); });
  return { ...f, server };
}
async function receipts(app: ReturnType<typeof gitFixture>["app"], prompt: string, env = environment, person = "owner") {
  const nonce = prompt.match(/challenge\/([\w-]+)/)![1];
  fakeCloudReceipt(app, nonce, "header");
  probeReceipt(app, nonce, "POST", undefined, env);
  await cloudWhoami(app, `sample:${person}:${Date.now() + 3600000}`, prompt.match(/--probe ([\w-]+)/)![1]);
}
async function pushProbe(f: Awaited<ReturnType<typeof fixture>>, prompt: string, issue = "") {
  const ticket = prompt.match(/OMEM_RUN_TICKET='([^']+)'/)![1];
  const url = prompt.match(/http[^'" ]+\/api\/runs\/[^/]+\/git/)![0];
  const id = url.match(/\/runs\/([^/]+)/)![1];
  const exchange = await runGitExchange(f.app, id);
  const clone = join(f.app.home, "probe-clone-" + id);
  const identity = `sample:owner:${Date.now() + 3600000}`;
  const command = (args: string[], cwd = f.app.home) => promisify(execFile)("git", ["-c", "credential.helper=", "-c", "http.extraHeader=Authorization: Bearer " + ticket,
    "-c", "http.extraHeader=X-Omem-Identity: " + identity, ...args], { cwd, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  if (issue === "no push") return { exchange, ticket, url };
  await command(["clone", "-q", url, clone]);
  const script = prompt.split("node --input-type=module -e '")[1].split("'\n")[0].replaceAll("'\"'\"'", "'");
  const content = script.match(/roundtrip.txt'\),"([\w-]+)"/)![1];
  writeFileSync(join(clone, "roundtrip.txt"), issue === "wrong file" ? "wrong" : content);
  git(clone, ["add", "roundtrip.txt"]);
  git(clone, ["-c", "core.hooksPath=", "-c", "user.name=" + (issue === "wrong author" ? "other" : "omem-probe"), "-c", "user.email=probe@example.com", "commit", "-qm", "Git 往返探测"]);
  await command(["push", "origin", "HEAD:probe/roundtrip"], clone);
  return { exchange, ticket, url };
}

it.skipIf(!hasGit).each(["", "missing npx", "missing git", "missing node", "missing cli", "wrong identity", "no push", "wrong file", "wrong author", "session error"])("verifies L3 against host Git receipts (%s)", async issue => {
  const f = await fixture();
  const before = git(f.workspace, ["rev-parse", "HEAD"]);
  let sent: Awaited<ReturnType<typeof pushProbe>> | undefined;
  const probe = await probeCloud(f.app, profile.id, async (_app, _p, req) => {
    if (req.prompt.includes("/challenge/")) await receipts(f.app, req.prompt, issue.startsWith("missing ") ? { ...environment, [issue.slice(8)]: "" } : environment, issue === "wrong identity" ? "other" : "owner");
    else {
      sent = await pushProbe(f, req.prompt, issue);
      if (issue === "session error") throw new Error("sandbox stopped");
    }
    return { text: "完成 L3（模型自报）", agent: "test", stopReason: "end_turn" };
  });
  expect(probe.level, probe.reason).toBe(["missing git", "missing node", "missing cli", "wrong identity"].includes(issue) ? 1 : issue ? 2 : 3);
  expect(probe.git?.ok ?? false).toBe(!issue);
  expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(before);
  if (!issue) { confirmProbe(f.app, profile.id, probe.id); expect(probe.confirmation).toContain("推到 origin 仍由本人确认"); }
  if (sent) {
    expect(existsSync(sent.exchange.path)).toBe(false);
    expect(existsSync(sent.exchange.workspace)).toBe(false);
    expect((await fetch(sent.url + "/info/refs?service=git-upload-pack", { headers: { authorization: "Bearer " + sent.ticket } })).status).toBe(401);
  }
}, 60000);

async function promote(f: Awaited<ReturnType<typeof fixture>>) {
  const result = await probeCloud(f.app, profile.id, async (_app, _p, req) => {
    if (req.prompt.includes("/challenge/")) await receipts(f.app, req.prompt);
    else await pushProbe(f, req.prompt);
    return { text: "", agent: "test", stopReason: "end_turn" };
  });
  expect(result.level, result.reason).toBe(3);
  confirmProbe(f.app, profile.id, result.id);
}
const context = (f: Awaited<ReturnType<typeof fixture>>, role = "coder") => ({ app: f.app, actor: "agent" as const, runId: f.id,
  userId: "owner", spaceId: "repo", spaces: ["repo"], writable: role === "coder" ? ["repo"] : [], role, tools: new Set(["read_source", "submit_review"]) });
async function cloudClone(f: Awaited<ReturnType<typeof fixture>>, prompt: string) {
  const ticket = prompt.match(/OMEM_RUN_TICKET='([^']+)'/)![1];
  const url = f.app.baseUrl + `/api/runs/${f.id}/git`;
  const clone = join(f.app.home, "cloud-clone");
  const identity = `sample:owner:${Date.now() + 3600000}`;
  const command = (args: string[], cwd = clone) => promisify(execFile)("git", ["-c", "credential.helper=", "-c", "http.extraHeader=Authorization: Bearer " + ticket,
    "-c", "http.extraHeader=X-Omem-Identity: " + identity, ...args], { cwd, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  await command(["clone", "-q", url, clone], f.app.home);
  return { ticket, url, clone, identity, command };
}
function fakeApi(onPrompt: (prompt: string) => Promise<void>) {
  let created = 0;
  setDoubaoFetchForTests(async (url, init) => {
    const path = String(url);
    const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, data }));
    if (path.endsWith("/user_info")) return ok({ email: "owner@example.com" });
    if (path.endsWith("/v1/models")) return ok({ models: [{ id: "gpt-6.1-sol", name: "GPT", reasoning_efforts: [] }] });
    if (path.endsWith("/v1/sessions") && init?.method === "POST") {
      created++;
      await onPrompt(JSON.parse(String(init.body)).initial_events[0].contents[0].text);
      return ok({ id: `S-${created}`, messages: [{ id: `Q-${created}` }] });
    }
    if (path.includes("/events/")) return new Response('event: text\ndata: {"id":"t1","text":"云端已完成"}\n\nevent: message.completed\ndata: {}\n\n');
    if (init?.method === "DELETE") return ok({});
    throw new Error("Unexpected fake request: " + path);
  });
  return () => created;
}

it.skipIf(!hasGit)("runs the coder through role selection and fake OpenAPI, then imports before returning", async () => {
  const f = await fixture(); await promote(f);
  f.app.config.agents.default = profile.id;
  f.app.config.agents.fallback = [];
  let accepted = "";
  let sent: Awaited<ReturnType<typeof cloudClone>> | undefined;
  fakeApi(async prompt => {
    expect(prompt).toContain("只推交办分支");
    expect(prompt).toContain("credential.helper='!npx -y --registry=https://registry.npmjs.org @omem-ai/cli@");
    sent = await cloudClone(f, prompt);
    accepted = commit(sent.clone, "云端实现");
    await sent.command(["push", "origin", "HEAD:feat/task"]);
    expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(f.base);
  });
  const result = await runRole(f.app, { role: "coder", profileId: profile.id, fixedAI: true, spaceId: "repo", spaces: ["repo"], runId: f.id,
    cwd: f.workspace, worktrees: getRun(f.app, f.id).output.worktrees as never, worktreeAccess: "commit", task: "修改功能并推回", signal: new AbortController().signal });
  expect(result.profileId).toBe(profile.id);
  expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(accepted);
  expect(getRun(f.app, f.id).output.gitExchange).toMatchObject({ status: "closed", import: { status: "imported", commits: 1 } });
  expect((await fetch(sent!.url + "/info/refs?service=git-upload-pack", { headers: { authorization: "Bearer " + sent!.ticket } })).status).toBe(401);
  expect(JSON.stringify(runEvents(f.app, f.id))).not.toContain(sent!.ticket);
}, 60000);

it.skipIf(!hasGit).each(["designer", "business-analyst"] as const)("gives the read-only coding role %s a read-only workspace ticket", async role => {
  const f = await fixture(); await promote(f);
  f.app.config.agents.fallback = [];
  fakeApi(async prompt => {
    expect(prompt).toContain("只读票允许 clone/fetch，禁止 push");
    expect(prompt).not.toContain("调用 finish_task 或结束前先把提交推回");
    expect(prompt).not.toContain("提交评审结论");
    const sent = await cloudClone(f, prompt);
    commit(sent.clone, "云端只读阶段的改动");
    await expect(sent.command(["push", "origin", "HEAD:feat/task"])).rejects.toThrow();
  });
  const result = await runRole(f.app, { role, profileId: profile.id, fixedAI: true, spaceId: "repo", runId: f.id,
    cwd: f.workspace, worktrees: getRun(f.app, f.id).output.worktrees as never, worktreeAccess: "read",
    preCheck: role === "business-analyst", task: "只读调查并交结果", signal: new AbortController().signal });
  expect(result.profileId).toBe(profile.id);
  expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(f.base);
  expect(getRun(f.app, f.id).output.gitExchange).toMatchObject({ status: "closed", deferred: false });
}, 60000);

it.skipIf(!hasGit).each(["req-splitter", "designer"] as const)("runs %s without a workspace or Git ticket", async role => {
  const f = await fixture(); await promote(f);
  f.app.config.agents.fallback = [];
  run(f.app.db, "update runs set kind=?,output='{}' where id=?", role === "req-splitter" ? "req-split" : "design", f.id);
  fakeApi(async prompt => {
    expect(prompt).toContain("OMEM_RUN_TICKET=");
    expect(prompt).not.toContain("git-credential");
    expect(prompt).not.toContain("调用 finish_task 或结束前先把提交推回");
    const ticket = prompt.match(/OMEM_RUN_TICKET='([^']+)'/)![1];
    expect(() => authorizeCloudGit(f.app, ticket, f.id, false, "repo",
      { provider: "sandboxkit-login", userId: "owner", expiresAt: Date.now() + 3600000 })).toThrow("本轮凭据不允许 clone / fetch");
  });
  const result = await runRole(f.app, { role, profileId: profile.id, fixedAI: true, spaceId: "repo", runId: f.id,
    task: "调查材料并交结果", signal: new AbortController().signal });
  expect(result.profileId).toBe(profile.id);
  expect(getRun(f.app, f.id).output.gitExchange).toBeUndefined();
  expect(existsSync(join(f.app.home, "git-exchange", `${f.id}.git`))).toBe(false);
}, 60000);

it.skipIf(!hasGit)("does not select the cloud workspace backend for an unbound local directory", async () => {
  const f = await fixture(); await promote(f);
  f.app.config.agents.fallback = [];
  run(f.app.db, "update runs set kind='design',output='{}' where id=?", f.id);
  const created = fakeApi(async () => { throw new Error("不应启动云端轮次"); });
  await expect(runRole(f.app, { role: "designer", profileId: profile.id, fixedAI: true, spaceId: "repo", runId: f.id,
    cwd: f.workspace, task: "只读调查", signal: new AbortController().signal })).rejects.toThrow("没有可交付这次任务的后端");
  expect(created()).toBe(0);
  expect(getRun(f.app, f.id).output.gitExchange).toBeUndefined();
}, 60000);

it.skipIf(!hasGit)("gives an explicitly writable coding role a write ticket", async () => {
  const f = await fixture(); await promote(f);
  f.app.config.agents.fallback = [];
  updateRoleMeta(f.app, "designer", meta => ({ ...meta, writes: true }), "user");
  let accepted = "";
  fakeApi(async prompt => {
    expect(prompt).toContain("只推交办分支");
    const sent = await cloudClone(f, prompt);
    accepted = commit(sent.clone, "允许写入的角色改动");
    await sent.command(["push", "origin", "HEAD:feat/task"]);
  });
  await runRole(f.app, { role: "designer", profileId: profile.id, fixedAI: true, spaceId: "repo", runId: f.id,
    cwd: f.workspace, task: "实现功能", signal: new AbortController().signal });
  expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(accepted);
}, 60000);

it.skipIf(!hasGit).each(["clean", "dirty", "fork", "switched", "cancelled", "failed"])("imports or retains received commits when the coding turn ends (%s)", async state => {
  const f = await fixture(); await promote(f);
  const controller = new AbortController();
  let sent: Awaited<ReturnType<typeof cloudClone>>;
  let accepted = "";
  const turn = cloudTurn(f.app, profile, context(f), { cwd: f.workspace, runId: f.id, hostSlot: "coder", cloudGit: "write", prompt: "实现功能", signal: controller.signal }, () => {}, async req => {
    sent = await cloudClone(f, req.prompt);
    accepted = commit(sent.clone, "云端实现");
    await sent.command(["push", "origin", "HEAD:feat/task"]);
    if (state === "dirty") writeFileSync(join(f.workspace, "local.txt"), "本机草稿");
    if (state === "fork") commit(f.workspace, "本机分叉", "local.txt");
    if (state === "switched") git(f.workspace, ["checkout", "main"]);
    if (state === "cancelled") { controller.abort(); throw new Error("CANCELLED"); }
    if (state === "failed") throw new Error("sandbox failed");
    return { text: "完成", agent: "test", stopReason: "end_turn" };
  });
  if (["cancelled", "failed", "dirty", "fork", "switched"].includes(state)) await expect(turn).rejects.toThrow(); else await turn;
  const retained = ["dirty", "fork", "switched"].includes(state);
  if (retained) {
    expect(git(f.workspace, ["rev-parse", `refs/heads/omem-cloud/${f.id}`])).toBe(accepted);
    expect(git(f.workspace, ["rev-parse", "HEAD"])).not.toBe(accepted);
    expect(getRun(f.app, f.id).output.gitExchange).toMatchObject({ status: "closed", import: { status: "retained", ref: `refs/heads/omem-cloud/${f.id}` } });
  } else expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(accepted);
  expect(existsSync(join(f.app.home, "git-exchange", `${f.id}.git`))).toBe(false);
  expect((await fetch(sent!.url + "/info/refs?service=git-upload-pack", { headers: { authorization: "Bearer " + sent!.ticket } })).status).toBe(401);
  expect(all(f.app.db, "select key from kv where key>=? and key<?", "cloud-tools:grant:", "cloud-tools:grant;")).toHaveLength(0);
}, 60000);

it.skipIf(!hasGit)("rejects other branches, trailers and temporary files with an L3 ticket", async () => {
  const f = await fixture(); await promote(f);
  await cloudTurn(f.app, profile, context(f), { cwd: f.workspace, runId: f.id, cloudGit: "write", prompt: "实现功能" }, () => {}, async req => {
    const sent = await cloudClone(f, req.prompt);
    const push = () => sent.command(["push", "origin", "HEAD:feat/task"]);
    commit(sent.clone);
    await expect(sent.command(["push", "origin", "HEAD:other"])).rejects.toThrow();
    git(sent.clone, ["reset", "--hard", f.base]);
    commit(sent.clone, "改动\n\nCo-authored-by: Example <example@example.com>");
    await expect(push()).rejects.toThrow(/Co-authored-by/);
    git(sent.clone, ["reset", "--hard", f.base]);
    mkdirSync(join(sent.clone, ".review-tmp"));
    commit(sent.clone, "临时产物", ".review-tmp/result.txt");
    await expect(push()).rejects.toThrow(/\.review-tmp/);
    return { text: "", agent: "test", stopReason: "end_turn" };
  });
  expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(f.base);
}, 60000);

it.skipIf(!hasGit)("gives reviewers a read-only Git ticket and accepts their result through the existing tool", async () => {
  const f = await fixture(); await promote(f);
  setRunOutput(f.app, f.id, { reviewPlan: { tier: "light", tierName: "轻量", checks: ["reviewer"], maxRounds: 3, reasons: [], metrics: {} } });
  await cloudTurn(f.app, profile, context(f, "reviewer"), { cwd: f.workspace, runId: f.id, hostSlot: "reviewer", cloudGit: "read", prompt: "评审功能" }, () => {}, async req => {
    expect(req.prompt).toContain("只读票");
    const sent = await cloudClone(f, req.prompt);
    commit(sent.clone);
    await expect(sent.command(["push", "origin", "HEAD:feat/task"])).rejects.toThrow();
    const res = await cloudRequest(f.app, sent.ticket, "header", "submit_review", { verdict: "approved", summary: "核对功能与边界，通过", findings: [] },
      { provider: "sandboxkit-login", userId: "owner", expiresAt: Date.now() + 3600000 });
    expect((res as { isError?: boolean }).isError).not.toBe(true);
    return { text: "评审通过", agent: "test", stopReason: "end_turn" };
  });
  expect(reviewFor(f.app, f.id, 1, "reviewer")?.verdict).toBe("approved");
  expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(f.base);
}, 60000);

it.skipIf(!hasGit)("restores the original grant and exchange, reads the saved reply and keeps its deadline", async () => {
  const f = await fixture(); await promote(f);
  const exchange = await openRunGit(f.app, f.id, { deferred: true });
  const issued = issueCloudCredential(f.app, profile, context(f), { git: "write", session: "S-held" });
  issued.grant.slot = "coder";
  const sent = await cloudClone(f, `OMEM_RUN_TICKET='${issued.secret}'`);
  const accepted = commit(sent.clone, "重启前的云端提交");
  await sent.command(["push", "origin", "HEAD:feat/task"]);
  const deadline = Date.now() + 60000;
  setRunOutput(f.app, f.id, { doubaoTurns: { coder: { profileId: profile.id, sessionId: "S-held", queryId: "Q-held", replyId: "A-held", deadline, done: false } } });
  holdCloudGrants(f.app);
  expect(JSON.stringify(all(f.app.db, "select key,value from kv where key>=? and key<?", "cloud-tools:grant:", "cloud-tools:grant;"))).not.toContain(issued.secret);
  await closeRunGit(f.app, f.id, true);
  expect(existsSync(exchange.path)).toBe(true);
  expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(f.base);
  run(f.app.db, "update runs set status='queued' where id=?", f.id);
  expect(() => authorizeCloudGit(f.app, issued.secret, f.id, false)).toThrow("接回");
  run(f.app.db, "update runs set status='running' where id=?", f.id);
  let posts = 0;
  setDoubaoFetchForTests(async (url, init) => {
    const path = String(url);
    if (init?.method === "POST") { posts++; throw new Error("must read the original reply"); }
    if (init?.method === "DELETE") return new Response(JSON.stringify({ code: 0, data: {} }));
    if (path.includes("/messages/A-held")) {
      await sent.command(["fetch", "origin"]);
      const result = await cloudRequest(f.app, issued.secret, "header", "read_source", { source: "absent" }, { provider: "sandboxkit-login", userId: "owner", expiresAt: Date.now() + 3600000 });
      expect(result).toHaveProperty("isError", true);
      return new Response(JSON.stringify({ code: 0, data: { id: "A-held", status: "completed", items: [{ id: "t-held", type: "text", text: "接续完成" }] } }));
    }
    throw new Error("Unexpected fake request: " + path);
  });
  const result = await runRole(f.app, { role: "coder", runId: f.id, spaceId: "repo", spaces: ["repo"], cwd: f.workspace, task: "接回原轮次", signal: new AbortController().signal });
  expect(result.profileId).toBe(profile.id);
  expect(posts).toBe(0);
  expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(accepted);
  expect(getRun(f.app, f.id).output.doubaoTurns).toMatchObject({ coder: { deadline, done: true } });
  expect(existsSync(exchange.path)).toBe(false);
  expect(() => authorizeCloudGit(f.app, issued.secret, f.id, false)).toThrow();
}, 60000);

it.skipIf(!hasGit)("keeps one exchange until parallel read-only review turns have both ended", async () => {
  const f = await fixture(); await promote(f);
  let releaseFirst!: () => void;
  let releaseSecond!: () => void;
  let readyFirst!: () => void;
  let readySecond!: () => void;
  const firstReady = new Promise<void>(resolve => { readyFirst = resolve; });
  const secondReady = new Promise<void>(resolve => { readySecond = resolve; });
  const firstDone = new Promise<void>(resolve => { releaseFirst = resolve; });
  const secondDone = new Promise<void>(resolve => { releaseSecond = resolve; });
  const turn = (slot: string, ready: () => void, wait: Promise<void>) => cloudTurn(f.app, profile, context(f, "reviewer"),
    { cwd: f.workspace, runId: f.id, hostSlot: slot, cloudGit: "read", prompt: "评审" }, () => {}, async req => {
      const ticket = req.prompt.match(/OMEM_RUN_TICKET='([^']+)'/)![1];
      const info = f.app.baseUrl + `/api/runs/${f.id}/git/info/refs?service=git-upload-pack`;
      ready(); await wait;
      expect((await fetch(info, { headers: { authorization: "Bearer " + ticket, "x-omem-identity": `sample:owner:${Date.now() + 3600000}` } })).status).toBe(200);
      return { text: "完成", agent: "test", stopReason: "end_turn" };
    });
  const first = turn("review-a", readyFirst, firstDone);
  const second = turn("review-b", readySecond, secondDone);
  await Promise.all([firstReady, secondReady]);
  releaseFirst(); await first;
  expect(existsSync(join(f.app.home, "git-exchange", `${f.id}.git`))).toBe(true);
  releaseSecond(); await second;
  expect(existsSync(join(f.app.home, "git-exchange", `${f.id}.git`))).toBe(false);
}, 60000);

it.skipIf(!hasGit)("routes only confirmed L3 single-repository coding and review, respecting explicit classes and Git", async () => {
  const f = await fixture(); await promote(f);
  expect(doubaoAllowedClasses(profile, 3)).toEqual(expect.arrayContaining(["coding", "review"]));
  expect(doubaoAllowedClasses({ allowClasses: ["chat"] }, 3)).toEqual(["chat"]);
  expect(backendEligibilityReason(f.app, profile, { classId: "coding", repositoryCount: 1 })).toBeUndefined();
  expect(backendEligibilityReason(f.app, { ...profile, allowClasses: ["chat"] }, { classId: "coding" })).toContain("允许类别");
  expect(backendEligibilityReason(f.app, profile, { classId: "review", repositoryCount: 2 })).toContain("多仓库");
  const scope = policyScope(f.app, "code", "coder");
  const choose = () => chooseAI(f.app, { scope, runId: f.id, scene: "tasks", task: "实现功能", who: "coder", current: profile });
  f.app.config.agents.routing.automatic = false;
  f.app.config.agents.default = profile.id;
  expect((await choose())?.order[0]?.id).toBe(profile.id);
  f.app.config.agents.cloudTools.git = false;
  expect(backendEligibilityReason(f.app, profile, { classId: "review" })).toContain("cloudTools.git");
  expect((await choose())?.order[0]?.id).not.toBe(profile.id);
  f.app.config.agents.cloudTools.git = true;
  const wt = (getRun(f.app, f.id).output.worktrees as { space: string }[])[0];
  setRunOutput(f.app, f.id, { worktrees: [wt, { ...wt, space: "repo-b" }] });
  expect((await choose())?.order[0]?.id).not.toBe(profile.id);
  setRunOutput(f.app, f.id, { worktrees: [wt] });
  for (const id of ["a", "b", "c"]) cloudFailure(f.app, profile, "owner", id, "Git 往返失败");
  expect(cloudLevel(f.app, profile)).toBe(2);
  expect(backendEligibilityReason(f.app, profile, { classId: "coding" })).toContain("L3");
  expect((await choose())?.order[0]?.id).not.toBe(profile.id);
}, 60000);

it.skipIf(!hasGit)("uses different model families when coder and reviewer share the cloud backend", async () => {
  const f = await fixture(); await promote(f);
  f.app.config.agents.profiles = [{ ...profile, model: "gpt-6.1-sol" }];
  f.app.config.agents.default = profile.id;
  f.app.config.agents.roles.reviewer = profile.id;
  f.app.config.review.rotation = [{ profile: profile.id, model: "claude-test" }];
  run(f.app.db, "update runs set ai=? where id=?", JSON.stringify({ profile: profile.id, model: "gpt-6.1-sol" }), f.id);
  expect(crossFamilyExecution(f.app, f.id, { role: "reviewer" })).toMatchObject({ profile: profile.id, model: "claude-test", reason: "和编码不是同一家模型" });
}, 60000);

it.skipIf(!hasGit)("imports pushed task commits before hand-in and labels cloud test reports as reference", async () => {
  const f = await fixture(); await promote(f);
  run(f.app.db, "update runs set input=? where id=?", JSON.stringify({ ...getRun(f.app, f.id).input, taskMode: true }), f.id);
  addTask(f.app, f.id, { title: "修改功能", kind: "build", origin: {} }, "coder");
  const task = listTasks(f.app, f.id)[0];
  updateTask(f.app, f.id, task.seq, { state: "coding", coderRun: f.id });
  await cloudTurn(f.app, profile, { ...context(f), tools: new Set(["finish_task", "report_tests"]) },
    { cwd: f.workspace, runId: f.id, hostSlot: "coder", cloudGit: "write", prompt: "实现功能" }, () => {}, async req => {
      const sent = await cloudClone(f, req.prompt);
      const accepted = commit(sent.clone, `实现功能\n\nOmem-Task: T${task.seq}`);
      await sent.command(["push", "origin", "HEAD:feat/task"]);
      const identity = { provider: "sandboxkit-login", userId: "owner", expiresAt: Date.now() + 3600000 };
      const result = await cloudRequest(f.app, sent.ticket, "header", "omem_call", { tool: "finish_task", args: { task: task.seq, summary: "已实现" } }, identity);
      expect(result, JSON.stringify(result)).not.toHaveProperty("isError", true);
      expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(accepted);
      expect(listTasks(f.app, f.id)[0].commits.repo).toHaveLength(1);
      await cloudRequest(f.app, sent.ticket, "header", "report_tests", { tests: [{ name: "沙箱检查", status: "passed" }] }, identity);
      expect(all<{ note: string; created_by: string }>(f.app.db, "select note,created_by from req_tests where run_id=?", f.id)[0]).toMatchObject({ note: expect.stringContaining("云端自报，仅供参考"), created_by: "cloud:coder" });
      return { text: "完成", agent: "test", stopReason: "end_turn" };
    });
  expect(getRun(f.app, f.id).output.gitExchange).toMatchObject({ import: { status: "imported", commits: 1 } });
}, 60000);

it.skipIf(!hasGit)("exports the reviewed tip from a staged branch-review workspace", async () => {
  const f = await fixture(); await promote(f);
  const tip = commit(f.workspace, "要评审的改动");
  git(f.workspace, ["checkout", "--detach", tip]);
  git(f.workspace, ["reset", "--soft", f.base]);
  setRunOutput(f.app, f.id, { worktrees: [{ space: "repo", path: f.workspace, branch: "", ref: "feat/review", tip, base: f.base }] });
  await cloudTurn(f.app, profile, context(f, "reviewer"), { cwd: f.workspace, runId: f.id, cloudGit: "read", prompt: "评审分支" }, () => {}, async req => {
    const sent = await cloudClone(f, req.prompt);
    expect(git(sent.clone, ["rev-parse", "HEAD"])).toBe(tip);
    expect(git(sent.clone, ["branch", "--show-current"])).toBe("feat/review");
    return { text: "完成", agent: "test", stopReason: "end_turn" };
  });
  expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(f.base);
  expect(git(f.workspace, ["diff", "--cached", "--name-only"])).toContain("feature.txt");
}, 60000);

it.skipIf(!hasGit)("keeps confirmed L3 on an incomplete weekly Git probe and retains the id on success", async () => {
  const f = await fixture(); await promote(f);
  const active = lastProbe(f.app, profile.id, "owner", true)!;
  const aged = { ...active, at: new Date(Date.now() - 8 * 86400000).toISOString() };
  const key = 'cloud-tools:active:["cloud-p3","owner"]';
  run(f.app.db, "update kv set value=? where key=?", JSON.stringify(aged), key);
  await reprobeCloudDue(f.app, Date.now(), async (_app, _p, req) => {
    if (req.prompt.includes("/challenge/")) await receipts(f.app, req.prompt);
    else throw new Error("temporary sandbox error");
    return { text: "", agent: "test", stopReason: "end_turn" };
  });
  expect(lastProbe(f.app, profile.id, "owner", true)).toMatchObject({ id: active.id, level: 3 });
  expect(all(f.app.db, "select id from notifications where title='豆包云端重探未完成'")).toHaveLength(1);
  await reprobeCloudDue(f.app, Date.now(), async (_app, _p, req) => {
    if (req.prompt.includes("/challenge/")) await receipts(f.app, req.prompt);
    else await pushProbe(f, req.prompt);
    return { text: "", agent: "test", stopReason: "end_turn" };
  });
  expect(lastProbe(f.app, profile.id, "owner", true)).toMatchObject({ id: active.id, level: 3 });
}, 60000);

it.skipIf(!hasGit).each(["cancelled", "failed"])("revokes held grants and imports then deletes the exchange before resuming a %s run", async status => {
  const f = await fixture(); await promote(f);
  const exchange = await openRunGit(f.app, f.id, { deferred: true });
  const issued = issueCloudCredential(f.app, profile, context(f), { git: "write" });
  issued.grant.slot = "coder";
  const sent = await cloudClone(f, `OMEM_RUN_TICKET='${issued.secret}'`);
  const accepted = commit(sent.clone, "云端已推回的提交");
  await sent.command(["push", "origin", "HEAD:feat/task"]);
  holdCloudGrants(f.app);
  await f.server.close();
  run(f.app.db, "update runs set status='queued' where id=?", f.id);
  const reopened = App.open(f.app.home);
  Object.assign(reopened.config, f.app.config);
  const server = await startServer(reopened, { host: "127.0.0.1", port: Number(new URL(f.app.baseUrl).port), quiet: true, secure: false });
  cleanup.push(async () => { await closeAllRunGit(reopened); await server.close(); reopened.db.close(); });
  stopRun(reopened, f.id, status === "failed" ? "指定失败" : undefined);
  await closeRunGit(reopened, f.id);
  expect(getRun(reopened, f.id).status).toBe(status);
  expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(accepted);
  expect(existsSync(exchange.path)).toBe(false);
  expect(all(reopened.db, "select key from kv where key>=? and key<?", "cloud-tools:grant:", "cloud-tools:grant;")).toHaveLength(0);
  const res = await fetch(sent.url + "/info/refs?service=git-upload-pack", { headers: { authorization: "Bearer " + issued.secret } });
  expect(res.status).toBe(401);
}, 60000);

it.skipIf(!hasGit)("probes L3 through two fake OpenAPI sessions and host Git callbacks", async () => {
  const f = await fixture();
  const created = fakeApi(async prompt => {
    if (prompt.includes("/challenge/")) await receipts(f.app, prompt);
    else await pushProbe(f, prompt);
  });
  const result = await probeCloud(f.app, profile.id);
  expect(created()).toBe(2);
  expect(result, result.reason).toMatchObject({ level: 3, git: { ok: true, author: "omem-probe <probe@example.com>" } });
  expect(git(f.workspace, ["rev-parse", "HEAD"])).toBe(f.base);
}, 60000);

it.skipIf(!hasGit)("reads an older reply without issuing tools after L3 was enabled", async () => {
  const f = await fixture(); await promote(f);
  setRunOutput(f.app, f.id, { doubaoTurns: { assistant: {
    profileId: profile.id, sessionId: "S-old", queryId: "Q-old", replyId: "A-old", done: false,
  } } });
  f.app.baseUrl = "";
  const reads: string[] = [];
  setDoubaoFetchForTests(async (url, init) => {
    expect(init?.method).toBe("GET");
    reads.push(String(url));
    expect(String(url)).toContain("/sessions/S-old/messages/A-old");
    return new Response(JSON.stringify({ code: 0, data: { id: "A-old", status: "completed", items: [{ id: "t-old", type: "text", text: "原回复完成" }] } }));
  });
  const result = await runRole(f.app, { role: "assistant", runId: f.id, spaceId: "repo", task: "", persistSession: true });
  expect(result.text).toBe("原回复完成");
  expect(reads).toHaveLength(1);
  expect(getRun(f.app, f.id).output.cloudGrants).toBeUndefined();
  expect(existsSync(join(f.app.home, "git-exchange", `${f.id}.git`))).toBe(false);
}, 60000);
