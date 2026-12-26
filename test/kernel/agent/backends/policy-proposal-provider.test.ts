import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import "../../../../src/kernel/agent/jobs.ts";
import { agentProfileSchema, configPath, loadConfig, saveConfig } from "../../../../src/core/config.ts";
import { run } from "../../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { answerAsk, getAsk, markAskSent } from "../../../../src/kernel/asks/asks.ts";
import { startWorker, stopWorker, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { startPolicyDraft } from "../../../../src/kernel/agent/prompt/ai-policy-proposal.ts";
import { policyProposalKind as provider } from "../../../../src/kernel/agent/prompt/policy-proposal-provider.ts";
import { runModuleSync } from "../../../../src/kernel/modules/sync.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
let server: Awaited<ReturnType<typeof startServer>>;
const caller = (userId: string) => ({ userId, runId: null });
const draft = { changes: [{ class: "routine", addUse: ["cheap"], strict: true }], unmatched: [], prefer: [] };
const text = "整理只用省组\n@call propose_ai_policy " + JSON.stringify({ draft });
beforeAll(async () => {
  app = await testApp();
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "writer", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "aware" } })];
  for (const id of ["strong", "cheap"]) app.config.agents.groups.find(group => group.id === id)!.items = [{ profile: "writer" }];
  for (const id of ["editor-a", "editor-b"]) {
    await createUser(app, { id, name: id === "editor-a" ? "小王" : "小林" });
    for (const cap of ["settings.ai.view", "settings.ai.edit"])
      await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'global','','allow','0','owner')", id, cap);
  }
  await saveConfig(app.config, app.home);
  server = await startServer(app, { port: 0, quiet: true });
});
beforeEach(async () => {
  await run(app.db, "delete from asks where run_id in (select id from runs where kind='ai-policy-draft' and status in ('done','failed','cancelled'))");
  await run(app.db, "delete from runs where kind='ai-policy-draft' and status in ('done','failed','cancelled')");
  app.config.agents.policy.classes = {};
  await saveConfig(app.config, app.home);
});
afterAll(async () => { await server.close(); stopWorker(); syncModules(app.config); app.db.close(); rmSync(app.home, { recursive: true, force: true }); });
async function pending(userId = "editor-a") {
  const job = await startPolicyDraft(app, text, userId);
  await startWorker(app);
  const done = await waitForRun(app, job.id);
  expect(done.status, done.error ?? "").toBe("done");
  return provider.read(app, job.id, caller(userId));
}

it("两个人起草和决定自己的记录，各自列表和详情隔离", async () => {
  const a = await pending(), b = await pending("editor-b");
  for (const [userId, own, other] of [["editor-a", a, b], ["editor-b", b, a]] as const) {
    const page = await provider.list(app, { limit: 20 }, caller(userId));
    expect(page.entries.map(entry => entry.ref)).toEqual([own.proposal.ref]);
    expect(own.proposal.from).toEqual({ level: "personal", userId, spaceId: personalSpaceId(userId) });
    await expect(provider.read(app, other.proposal.ref.id, caller(userId))).rejects.toMatchObject({ status: 404 });
    await expect(provider.adopt!(app, other.proposal, caller(userId))).rejects.toMatchObject({ status: 404 });
    await provider.reject!(app, own.proposal, caller(userId), "保留原规则");
  }
}, 60000);

it("运行和同一提问只出一条，原入口回答后状态跟着变", async () => {
  const job = await startPolicyDraft(app, text, "editor-a");
  const processing = await provider.list(app, { limit: 20, state: "processing" }, caller("editor-a"));
  expect(processing.entries).toMatchObject([{ ref: { id: job.id }, state: "processing" }]);
  await startWorker(app);
  const done = await waitForRun(app, job.id);
  expect(done.status).toBe("done");
  const page = await provider.list(app, { limit: 20, state: "pending" }, caller("editor-a"));
  expect(page.entries).toHaveLength(1);
  expect(page.entries[0].ref).toEqual(processing.entries[0].ref);
  await markAskSent(app, String(done.output.askId));
  expect((await provider.read(app, job.id, caller("editor-a"))).proposal.version).toBe(page.entries[0].version);
  await answerAsk(app, String(done.output.askId), { by: "editor-a", choice: 0 });
  const applied = await provider.list(app, { limit: 20, state: "applied" }, caller("editor-a"));
  expect(applied.entries).toMatchObject([{ state: "applied", decided: { by: "editor-a" } }]);
  expect(await provider.list(app, { limit: 20, state: "pending" }, caller("editor-a"))).toEqual({ entries: [], next: null });
}, 60000);

it("采纳复用原确认并写原话，拒绝复用不改选项", async () => {
  const first = await pending();
  expect(first.actions).toEqual(["adopt", "reject"]);
  const applied = await provider.adopt!(app, first.proposal, caller("editor-a"));
  expect(applied.state).toBe("applied");
  expect(loadConfig(app.home).agents.policy.classes.routine).toMatchObject({ use: ["cheap"], said: [{ text }] });
  const second = await pending("editor-b");
  expect(second.actions).toEqual(["reject"]);
  const before = readFileSync(configPath(app.home), "utf8");
  expect((await provider.reject!(app, second.proposal, caller("editor-b"), "保留原规则")).state).toBe("rejected");
  expect(readFileSync(configPath(app.home), "utf8")).toBe(before);
}, 60000);

it("磁盘规则 revision 变了，采纳返回 409 且规则内容不变", async () => {
  const detail = await pending();
  const path = configPath(app.home), disk = JSON.parse(readFileSync(path, "utf8"));
  disk.agents.policy.deny = ["backend:claude"];
  writeFileSync(path, JSON.stringify(disk));
  const before = readFileSync(path, "utf8");
  await expect(provider.adopt!(app, detail.proposal, caller("editor-a"))).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(path, "utf8")).toBe(before);
  expect((await getAsk(app, String((detail.originView as { askId: string }).askId))).status).toBe("pending");
  expect((await provider.reject!(app, detail.proposal, caller("editor-a"), "不改")).state).toBe("rejected");
}, 60000);

it("答过的版本拒绝重复决定，撤权后不给动作也不能决定", async () => {
  const detail = await pending();
  await run(app.db, "update member_capability_overrides set revoked=1 where user_id=? and capability='settings.ai.edit'", "editor-a");
  expect((await provider.read(app, detail.proposal.ref.id, caller("editor-a"))).actions).toEqual([]);
  await expect(provider.adopt!(app, detail.proposal, caller("editor-a"))).rejects.toMatchObject({ status: 403 });
  await run(app.db, "update member_capability_overrides set revoked=0 where user_id=?", "editor-a");
  await provider.reject!(app, detail.proposal, caller("editor-a"), "不改");
  await expect(provider.adopt!(app, detail.proposal, caller("editor-a"))).rejects.toMatchObject({ statusCode: 409 });
}, 60000);

it("提问所属模块关闭时不出记录也不能处理，重新打开能回来", async () => {
  const detail = await pending();
  runModuleSync([{ id: "policy-test", label: "测试", askHandlers: ["ai-policy-proposal"] }], []);
  expect(await provider.list(app, { limit: 20 }, caller("editor-a"))).toEqual({ entries: [], next: null });
  await expect(provider.read(app, detail.proposal.ref.id, caller("editor-a"))).rejects.toMatchObject({ status: 404 });
  await expect(provider.adopt!(app, detail.proposal, caller("editor-a"))).rejects.toMatchObject({ status: 404 });
  syncModules(app.config);
  expect((await provider.read(app, detail.proposal.ref.id, caller("editor-a"))).proposal.state).toBe("pending");
}, 60000);
