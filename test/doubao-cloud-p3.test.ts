import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { cloudWhoami } from "../src/auth/cloud-identity.ts";
import { clearBearerCache } from "../src/auth/authenticators.ts";
import { closeVault } from "../src/auth/vault.ts";
import { agentProfileSchema } from "../src/core/config.ts";
import { createUser, updateUser } from "../src/core/users.ts";
import { loadPlugins, setPluginEnabled } from "../src/plugins/registry.ts";
import { confirmProbe, probeCloud, probeReceipt } from "../src/agents/cloud-probe.ts";
import { saveDoubaoToken, setDoubaoFetchForTests } from "../src/agents/doubao.ts";
import { runGitExchange, closeAllRunGit } from "../src/agents/run-git.ts";
import { startServer } from "../src/server/http.ts";
import { fakeCloudReceipt } from "./fake-cloud-probe.ts";
import { gitFixture, git, hasGit } from "./run-git-helpers.ts";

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
  const clone = join(f.app.home, "probe-clone");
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
