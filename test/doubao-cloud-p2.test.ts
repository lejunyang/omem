import { resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { testApp } from "./helpers.ts";
import { agentProfileSchema } from "../src/core/config.ts";
import { all, run } from "../src/core/db.ts";
import { createUser, updateUser } from "../src/core/users.ts";
import { loadPlugins, setPluginEnabled } from "../src/plugins/registry.ts";
import { clearBearerCache } from "../src/auth/authenticators.ts";
import { cloudWhoami } from "../src/auth/cloud-identity.ts";
import { cloudAccess, cloudFailure, cloudLevel, confirmProbe, lastProbe, probeCloud, probeReceipt, reprobeCloudDue } from "../src/agents/cloud-probe.ts";
import { saveDoubaoToken, setDoubaoFetchForTests } from "../src/agents/doubao.ts";
import { fakeCloudReceipt } from "./fake-cloud-probe.ts";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(async () => {
  setDoubaoFetchForTests(null); clearBearerCache();
  for (const app of apps.splice(0)) { await setPluginEnabled(app, "sandboxkit", false); app.db.close(); }
});
const profile = agentProfileSchema.parse({ id: "cloud-p2", transport: "doubao", command: "unused" });
export async function cloudP2App() {
  const app = testApp(); apps.push(app);
  updateUser(app, "owner", { email: "owner@example.com" });
  createUser(app, { id: "other", name: "其他用户", email: "other@example.com" });
  app.config.webUrl = "https://8.8.8.8";
  app.config.agents.profiles = [profile];
  Object.assign(app.config.agents.cloudTools, { enabled: true, backends: [profile.id], credentialIn: "message" });
  saveDoubaoToken(app.home, { appId: "demo", accessToken: "owner-token", expiresAt: new Date(Date.now() + 7200_000).toISOString(), savedAt: "" });
  await loadPlugins(app, [{ dir: resolve(import.meta.dirname, "fixtures/cloud-plugins"), source: "builtin" }]);
  await setPluginEnabled(app, "sandboxkit", true);
  setDoubaoFetchForTests(async () => new Response(JSON.stringify({ code: 0, data: { email: "owner@example.com" } })));
  return app;
}
const environment = { git: "git version 2.40.0", node: "v22.18.0", cli: "0.0.2", commands: { "sample-query": "/bin/sample-query" } };
export async function receiveP2(app: ReturnType<typeof testApp>, prompt: string, person = "owner", env = true) {
  const nonce = prompt.match(/challenge\/([\w-]+)/)![1];
  fakeCloudReceipt(app, nonce, "header");
  if (env) probeReceipt(app, nonce, "POST", undefined, environment);
  const id = prompt.match(/--probe ([\w-]+)/)![1];
  await cloudWhoami(app, `sample:${person}:${Date.now() + 3600_000}`, id);
  return { text: "模型自己的汇报不参与判定", agent: "test", stopReason: "end_turn" };
}

it("uses host receipts for all L2 checks and requires this person's confirmation", async () => {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt));
  expect(result).toMatchObject({ level: 2, identity: { userId: "owner", authenticator: "sandboxkit-login" }, environment });
  expect(result.confirmation).toContain("能以你的身份操作飞书（建文档、发消息）");
  expect(cloudLevel(app, profile)).toBe(0);
  expect(() => confirmProbe(app, profile.id, result.id, "owner", "other")).toThrow("自己的身份");
  confirmProbe(app, profile.id, result.id);
  expect(cloudAccess(app, profile)).toMatchObject({ level: 2, mode: "header" });
  expect(cloudLevel(app, profile, "other")).toBe(0);
  app.config.webUrl = "https://8.8.4.4";
  expect(cloudLevel(app, profile)).toBe(0);
});

it("runs a temporary Doubao session through the fake OpenAPI rather than the model-list probe", async () => {
  const app = await cloudP2App();
  app.config.agents.doubao.project = "";
  let created = false;
  setDoubaoFetchForTests(async (url, init) => {
    const path = String(url);
    const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, data }));
    if (path.endsWith("/user_info")) return ok({ email: "owner@example.com" });
    if (path.endsWith("/v1/sessions") && init?.method === "POST") {
      created = true;
      const body = JSON.parse(String(init.body));
      await receiveP2(app, body.initial_events[0].contents[0].text);
      return ok({ id: "S-probe", messages: [{ id: "Q-probe" }] });
    }
    if (path.includes("/events/Q-probe")) return new Response('event: message.completed\ndata: {}\n\n', { headers: { "content-type": "text/event-stream" } });
    if (init?.method === "DELETE") return ok({});
    throw new Error(`Unexpected fake request: ${path}`);
  });
  const result = await probeCloud(app, profile.id);
  expect(created).toBe(true);
  expect(result.level).toBe(2);
});

it.each(["other", "missing environment"])("does not promote an incomplete or wrong identity (%s)", async issue => {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt, issue === "other" ? "other" : "owner", issue !== "missing environment"));
  expect(result.level).toBe(1);
  expect(result.reason).toContain(issue === "other" ? "不一致" : "环境探测未完成");
});

it("counts failing turns once and downgrades after three, with one notification", async () => {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt));
  confirmProbe(app, profile.id, result.id);
  for (const id of ["turn-a", "turn-a", "turn-b", "turn-c", "turn-c"]) cloudFailure(app, profile, "owner", id, "身份绑定失败");
  expect(lastProbe(app, profile.id, "owner", true)).toMatchObject({ level: 1, failures: 0 });
  expect(all(app.db, "select id from notifications where title='豆包云端能力已降级'")).toHaveLength(1);
});

it("weekly reprobe keeps unchanged confirmation and only notifies when the result changes", async () => {
  const app = await cloudP2App();
  const result = await probeCloud(app, profile.id, async (_a, _p, req) => receiveP2(app, req.prompt));
  confirmProbe(app, profile.id, result.id);
  const age = new Date(Date.now() - 8 * 86400_000).toISOString();
  const old = { ...result, confirmed: true, at: age };
  run(app.db, "update kv set value=? where key=?", JSON.stringify(old), 'cloud-tools:active:["cloud-p2","owner"]');
  await reprobeCloudDue(app, Date.now(), async (_a, _p, req) => receiveP2(app, req.prompt));
  expect(cloudLevel(app, profile)).toBe(2);
  expect(all(app.db, "select id from notifications where title='豆包云端重探结果变化'")).toHaveLength(0);
  run(app.db, "update kv set value=? where key=?", JSON.stringify(old), 'cloud-tools:active:["cloud-p2","owner"]');
  await reprobeCloudDue(app, Date.now(), async (_a, _p, req) => receiveP2(app, req.prompt, "other"));
  expect(cloudLevel(app, profile)).toBe(1);
  expect(all(app.db, "select id from notifications where title='豆包云端重探结果变化'")).toHaveLength(1);
});
