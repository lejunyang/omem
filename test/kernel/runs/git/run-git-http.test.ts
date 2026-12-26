import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { authorizeCloudGit, issueCloudCredential } from "../../../../src/kernel/agent/backends/cloud-tools.ts";
import { confirmProbe, probeCloud } from "../../../../src/kernel/agent/backends/cloud-probe.ts";
import { openRunGit, closeRunGit } from "../../../../src/kernel/agent/git/run-git.ts";
import { createRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { run } from "../../../../src/core/db.ts";
import { createUser, createApiToken } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { fakeCloudReceipt } from "../../../fake-cloud-probe.ts";
import { commit, git, gitFixture, hasGit } from "./run-git-helpers.ts";

async function httpFixture() {
  const f = await gitFixture();
  const { app, id } = f;
  const profile = agentProfileSchema.parse({ id: "cloud", command: "unused", transport: "doubao" });
  app.config.agents.profiles = [profile];
  app.config.webUrl = "https://8.8.8.8";
  Object.assign(app.config.agents.cloudTools, { enabled: true, credentialIn: "message", backends: [profile.id] });
  const probe = await probeCloud(app, profile.id, async (_app, _profile, req) => {
    const nonce = req.prompt.match(/challenge\/([\w-]+)/)![1];
    return { text: fakeCloudReceipt(app, nonce, "header"), agent: "test", stopReason: "end_turn" };
  }, "owner");
  await confirmProbe(app, profile.id, probe.id, "owner");
  const ctx = { app, actor: "agent" as const, runId: id, userId: "owner", spaceId: "repo", spaces: ["repo"], tools: new Set(["read_source"]) };
  const read = await issueCloudCredential(app, profile, ctx, { git: "read" });
  const write = await issueCloudCredential(app, profile, ctx, { git: "write" });
  const none = await issueCloudCredential(app, profile, ctx);
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true, secure: false });
  const exchange = await openRunGit(app, id);
  const url = app.baseUrl + `/api/runs/${id}/git`;
  const clone = join(app.home, "clone");
  // Same executable used for CGI hooks; shell quoting is handled by Git's helper shell on Windows too.
  const identityToken = await createApiToken(app, "owner", "git-test");
  const helper = resolve("packages/cli/src/main.ts");
  const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
  const helperCmd = "!" + quote(process.execPath.replace(/\\/g, "/")) + " " + quote(helper.replace(/\\/g, "/")) + " git-credential";
  const command = async (ticket: string, cwd: string, args: string[]) => promisify(execFile)("git", ["-c", "http.extraHeader=x-omem-identity: " + identityToken, "-c", "credential.helper=", "-c", "credential.helper=" + helperCmd, ...args],
    { cwd, windowsHide: true, env: { ...process.env, OMEM_RUN_TICKET: ticket, GIT_TERMINAL_PROMPT: "0" } });
  const stop = async () => { await read.release(); await write.release(); await none.release(); await closeRunGit(app, id); await server.close(); app.db.close(); };
  return { ...f, profile, ctx, read, write, none, server, exchange, url, clone, command, identityToken, stop };
}

it.skipIf(!hasGit)("clones and pushes over smart HTTP with per-run read/write tickets", async () => {
  const f = await httpFixture();
  const { app, id, read, write, none, server, workspace, clone, url, command, base } = f;
  const info = url + "/info/refs?service=git-upload-pack";
  const bearer = (secret: string) => ({ authorization: "Bearer " + secret, "x-omem-identity": f.identityToken });
  try {
    const missing = await fetch(info);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe('Basic realm="omem"');
    expect((await fetch(info, { headers: bearer("invalid") })).status).toBe(401);
    expect((await fetch(info, { headers: bearer(none.secret) })).status).toBe(403);
    expect((await fetch(info, { headers: bearer(await createApiToken(app, "owner", "test")) })).status).toBe(401);
    app.config.agents.cloudTools.git = false;
    expect((await fetch(info)).status).toBe(404);
    expect((await fetch(info, { headers: bearer(write.secret) })).status).toBe(404);
    app.config.agents.cloudTools.git = true;
    expect((await fetch(info, { headers: bearer(read.secret) })).status).toBe(200);
    await command(read.secret, app.home, ["clone", "-q", url, clone]);
    expect(git(clone, ["branch", "--show-current"])).toBe("feat/task");
    const accepted = commit(clone);
    await expect(command(read.secret, clone, ["push", "origin", "HEAD:feat/task"])).rejects.toThrow();
    await command(write.secret, clone, ["push", "origin", "HEAD:feat/task"]);
    expect(git(workspace, ["rev-parse", "HEAD"])).toBe(accepted);
    const push = (args: string[]) => command(write.secret, clone, ["push", "origin", ...args]);
    await expect(push(["HEAD:other"])).rejects.toThrow();
    await expect(push(["HEAD:omem-exchange-base"])).rejects.toThrow();
    await expect(push([":feat/task"])).rejects.toThrow();
    git(clone, ["reset", "--hard", base]);
    await expect(push(["--force", "HEAD:feat/task"])).rejects.toThrow();
    git(clone, ["reset", "--hard", accepted]);
    commit(clone, "改动\n\nCo-authored-by: Example <example@example.com>");
    await expect(push(["HEAD:feat/task"])).rejects.toThrow(/Co-authored-by/);
    git(clone, ["reset", "--hard", accepted]);
    mkdirSync(join(clone, ".review-tmp"));
    commit(clone, "临时文件", ".review-tmp/result.txt");
    await expect(push(["HEAD:feat/task"])).rejects.toThrow(/\.review-tmp/);
    git(clone, ["reset", "--hard", accepted]);
    commit(clone, "后续改动");
    writeFileSync(join(workspace, "local.txt"), "未提交内容");
    await push(["HEAD:feat/task"]);
    expect(git(workspace, ["rev-parse", "HEAD"])).toBe(accepted);
    expect(readFileSync(join(workspace, "local.txt"), "utf8")).toBe("未提交内容");
    const other = await createRun(app, { userId: "owner", kind: "code", title: "另一运行" });
    await run(app.db, "update runs set status='running' where id=?", other.id);
    const mismatch = await server.inject({ url: `/api/runs/${other.id}/git/info/refs?service=git-upload-pack`, headers: bearer(write.secret) });
    expect(mismatch.statusCode).toBe(403);
    expect(mismatch.json().error).toContain("不匹配");
    const events = JSON.stringify(await runEvents(app, id));
    expect(events).toContain('"via":"git-http"');
    expect(events).toContain("云端推回 1 个提交");
    expect(events).toContain("未提交的改动");
    expect(events).not.toContain(write.secret);
    await write.release();
    const retired = await fetch(info, { headers: bearer(write.secret) });
    expect(retired.status).toBe(401);
    expect(await retired.text()).toContain("之前一次运行");
  } finally { await f.stop(); }
}, 120_000);

it.skipIf(!hasGit).each(["done", "failed", "cancelled"])("cleans %s runs and rejects old tickets after cleanup", async status => {
  const f = await httpFixture();
  try {
    await run(f.app.db, "update runs set status=? where id=?", status, f.id);
    await f.app.emit({ type: "run", runId: f.id, status });
    await closeRunGit(f.app, f.id);
    expect(existsSync(f.exchange.path)).toBe(false);
    const response = await fetch(f.url + "/info/refs?service=git-upload-pack", { headers: { authorization: "Bearer " + f.write.secret } });
    expect(response.status).toBe(401);
    expect(await response.text()).toContain("之前一次运行");
  } finally { await f.stop(); }
}, 60_000);

it.skipIf(!hasGit)("passes gzip requests through to Git and checks current identity and scope", async () => {
  const f = await httpFixture();
  try {
    // Git protocol v0 upload-pack request, compressed exactly as a Git HTTP client sends it.
    const want = `want ${f.base}\n`;
    const packet = (Buffer.byteLength(want) + 4).toString(16).padStart(4, "0") + want + "00000009done\n";
    const res = await fetch(f.url + "/git-upload-pack", { method: "POST", headers: { authorization: "Bearer " + f.read.secret, "x-omem-identity": f.identityToken,
      "content-type": "application/x-git-upload-pack-request", "content-encoding": "gzip" }, body: gzipSync(packet) });
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).includes(Buffer.from("PACK"))).toBe(true);
    const scoped = await issueCloudCredential(f.app, f.profile, { ...f.ctx, spaces: ["personal"] }, { git: "read" });
    await expect(() => authorizeCloudGit(f.app, scoped.secret, f.id, false, "repo", { userId: "owner", provider: "token", expiresAt: null })).rejects.toThrow(/空间/);
    await scoped.release();
    await createUser(f.app, { id: "member", name: "成员" });
    await expect(() => issueCloudCredential(f.app, f.profile, { ...f.ctx, userId: "member" }, { git: "write" })).rejects.toThrow(/身份/);
    await run(f.app.db, "update runs set user_id='member' where id=?", f.id);
    const denied = await fetch(f.url + "/info/refs?service=git-upload-pack", { headers: { authorization: "Bearer " + f.read.secret } });
    expect(denied.status).toBe(403);
  } finally { await f.stop(); }
}, 60_000);
