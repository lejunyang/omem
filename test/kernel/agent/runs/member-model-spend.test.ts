import { mkdirSync, rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { run } from "../../../../src/core/db.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { accountHome } from "../../../../src/kernel/agent/accounts/state.ts";
import { declarePluginBackends, registerPluginBackends } from "../../../../src/kernel/agent/backends/catalog.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { materializeModelLaunch } from "../../../../src/kernel/agent/credentials/member-model-launch.ts";
import { saveModelDefault, setSourceSwitch } from "../../../../src/kernel/agent/credentials/member-models.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import type { App } from "../../../../src/core/app.ts";
import type { AgentProfile } from "../../../../src/core/config.ts";
import * as acp from "../../../../src/kernel/agent/acp/acp.ts";
import { threadTurn, releaseAll } from "../../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread, threadMessages } from "../../../../src/kernel/agent/session/threads.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as dispatch from "../../../../src/kernel/agent/run/dispatch.ts";
import { resolveRunProfile, runRole } from "../../../../src/kernel/agent/run/runner.ts";
import { agentRunError, type AgentEvent } from "../../../../src/kernel/agent/types.ts";

const plugin = "spendfixture", source = plugin + ":models", credential = plugin + ":login";
const codex = plugin + ":codex", claude = plugin + ":claude";
const first = "plan:team-a:sample", alternative = "plan:team-b:sample";
const member = "testmember", legacy = "legacy-quota", spare = "owner-spare";
const enabled = { enabled: true, runtimes: { codex: true, claude: true } };
const quotaError = "Synthetic upstream 429: quota exhausted";
const request = { role: "assistant" as const, spaceId: personalSpaceId(member), userId: member,
  runId: null, task: "Synthetic unit of work", requiredTools: [] };
const pick = (profile = codex, model = first) => ({ profile, model, source: "user" as const, reason: "Selected for this run" });

let app: Awaited<ReturnType<typeof testApp>>, server: Awaited<ReturnType<typeof startServer>>;
let removeCredential: () => void, removeBackends: () => void;
let upstream: { member: string; model: string; runtime: string }[];

beforeEach(async () => {
  app = await testApp();
  setSandboxSupportForTests({ ok: true, bwrap: "test-only", version: "test-only" });
  await createUser(app, { id: member, name: "Test member" });
  for (const subject of [member, "owner"]) {
    if (subject !== "owner") mkdirSync(accountHome(app, subject), { recursive: true });
    await run(app.db, "insert into credential_holds(user_id,kind,state,sharing) values(?,?,'logged-in','{}')", subject, credential);
  }
  declarePluginBackends(plugin, "Fixture", ["codex", "claude"].map(id => ({
    id, name: id, command: process.execPath, memberModelSource: "models",
  })));
  removeBackends = registerPluginBackends(plugin);
  upstream = [];
  removeCredential = await registerCredential(plugin, { id: "login", name: "Fixture login", provides: {},
    async login(ctx) { return { user: ctx.userId }; },
    modelSource: { id: "models", name: "Fixture source", runtimes: { codex: "codex", claude: "claude" },
      async catalog() { return [first, alternative].map(id => ({ id, name: "Sample", group: id, runtimes: ["codex", "claude"], efforts: ["low","high"] })); },
      async forward(ctx, inference) {
        upstream.push({ member: ctx.userId, model: inference.model, runtime: inference.runtime });
        return Response.json({ error: { message: quotaError } }, { status: 429 });
      },
    },
  }, () => ({}), app);
  await setSourceSwitch(app, source, enabled);
  app.config.agents.profiles.push(...[legacy, spare].map(id => ({
    id, transport: "acp" as const, command: process.execPath, model: "ordinary-model", args: [], env: {}, idleTimeoutMs: 1000,
  })));
  app.config.agents.default = spare;
  app.config.agents.routing.pinnedFallback = "unavailable";
  app.config.agents.fallback = [{ profile: codex, model: alternative }, { profile: claude, model: first }, { profile: spare }];
  app.config.agents.members.order = [
    { profile: codex, model: alternative, use: "own" },
    { profile: claude, model: first, use: "own" },
    { profile: spare, use: "shared" },
  ];
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
});

afterEach(async () => {
  await releaseAll();
  vi.restoreAllMocks();
  await server?.close();
  removeCredential?.();
  removeBackends?.();
  declarePluginBackends(plugin, "Fixture", []);
  setSandboxSupportForTests(undefined);
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

async function rejectAtRelay(host: App, profile: AgentProfile): Promise<never> {
  const launch = await materializeModelLaunch(host, profile);
  try {
    const r = await server.inject({ method: "POST", url: "/api/ai/member-relay/v1/responses",
      headers: { authorization: "Bearer " + launch.env.OMEM_MEMBER_SESSION }, payload: { model: profile.model } });
    expect(r.statusCode).toBe(429);
    throw agentRunError(quotaError, "quota");
  } finally { launch.close(); }
}

it("applies the caller's exact saved model before spending is pinned, without overriding explicit choices", async () => {
  const defaults = { model: first, effort: "high" };
  await saveModelDefault(app, source, member, {runtime:"codex",defaults});
  const input = { actor: {role:"assistant" as const}, userId:member, profileId:codex };
  expect(await resolveRunProfile(app,input)).toMatchObject(defaults);
  expect((await resolveRunProfile(app,{...input,userId:"owner"})).model).toBeUndefined();
  expect((await resolveRunProfile(app,{...input,profileId:claude})).model).toBeUndefined();
  expect((await resolveRunProfile(app,{...input,effort:"low"})).effort).toBe("low");
  expect(await resolveRunProfile(app,{...input,model:alternative})).toMatchObject({model:alternative,effort:undefined});
  const execution = vi.spyOn(dispatch, "runBackend").mockImplementation(async (_host, profile) =>
    ({ agent: profile.id, text: "Done", stopReason: "end_turn" }));
  await runRole(app, { ...request, execution: { ...pick(), model:undefined } });
  expect(execution.mock.calls[0][1]).toMatchObject({id:codex,...defaults});
  await saveModelDefault(app, source, member, {runtime:"codex",defaults:null});
  await expect(runRole(app, { ...request, profileId:codex })).rejects.toThrow("明确选择");
  expect(execution).toHaveBeenCalledTimes(1);
});

it("a named member backend stops on an actual relay 429 without switching model, runtime or account", async () => {
  const events: AgentEvent[] = [];
  const execution = vi.spyOn(dispatch, "runBackend").mockImplementation(async (host, profile) => {
    // Alternatives would succeed if the runner handed them the work.
    if (profile.id !== codex || profile.model !== first)
      return { agent: profile.id, text: "Unexpected fallback", stopReason: "end_turn" };
    return rejectAtRelay(host, profile);
  });
  await expect(runRole(app, { ...request, execution: pick(), onEvent: event => events.push(event) })).rejects.toThrow(quotaError);
  expect(execution.mock.calls.map(([, p, req]) => ({ backend: p.id, model: p.model, member: req.userId })))
    .toEqual([{ backend: codex, model: first, member }]);
  expect(upstream).toEqual([{ member, model: first, runtime: "codex" }]);
  expect(events.some(e => e.type === "status" && e.failover)).toBe(false);
});

it("a named conversation model also stops on 429 without moving the turn to any alternate ACP process", async () => {
  const opens = vi.spyOn(acp, "openAcp").mockImplementation(async (profile, opts) => ({
    sessionId: "synthetic", agent: profile.id, resumed: false, system: true, alive: () => true, close() {},
    async discard() {}, async steer() { return "unsupported"; },
    async prompt() {
      if (profile.id !== codex || profile.model !== first)
        return { agent: profile.id, text: "Unexpected fallback", stopReason: "end_turn" };
      return rejectAtRelay(opts.app!, profile);
    },
  }));
  const thread = await createThread(app, { userId: member, channel: "web", spaceId: request.spaceId,
    settings: { memberAi: { [member]: { profile: codex, model: first } } } });
  await addMessage(app, thread.id, "user", "Synthetic turn");
  const turn = await createRun(app, { userId: member, kind: "ask", spaceId: request.spaceId,
    title: "Synthetic turn", input: { conversationId: thread.id } });
  await run(app.db, "update runs set status='running' where id=?", turn.id);
  const events: Array<[string, unknown]> = [];
  await expect(threadTurn({ app, run: turn, signal: new AbortController().signal, event: (kind, payload) => events.push([kind, payload]), output() {} },
    thread.id, await threadMessages(app, thread.id), member)).rejects.toThrow(quotaError);
  expect(opens.mock.calls.map(([p]) => [p.id, p.model])).toEqual([[codex, first]]);
  expect(upstream).toEqual([{ member, model: first, runtime: "codex" }]);
  expect(events.some(([, data]) => data && typeof data === "object" && "failover" in data)).toBe(false);
});

it("a named member backend that is disabled never enters dispatch or the fallback chain", async () => {
  await setSourceSwitch(app, source, { ...enabled, enabled: false });
  const execution = vi.spyOn(dispatch, "runBackend").mockResolvedValue({ agent: spare, text: "Unexpected fallback", stopReason: "end_turn" });
  await expect(runRole(app, { ...request, execution: pick() })).rejects.toThrow();
  expect(execution).not.toHaveBeenCalled();
  expect(upstream).toEqual([]);
});

it("ordinary quota failures still use their configured fallback", async () => {
  app.config.agents.fallback = [{ profile: spare }];
  const execution = vi.spyOn(dispatch, "runBackend").mockImplementation(async (_app, profile) => {
    if (profile.id === legacy) throw agentRunError(quotaError, "quota");
    return { agent: profile.id, text: "Fallback worked", stopReason: "end_turn" };
  });
  await expect(runRole(app, { ...request, userId: "owner", spaceId: "personal", execution: pick(legacy, "ordinary-model") }))
    .resolves.toMatchObject({ profileId: spare, text: "Fallback worked" });
  expect(execution.mock.calls.map(call => call[1].id)).toEqual([legacy, spare]);
  expect(upstream).toEqual([]);
});
