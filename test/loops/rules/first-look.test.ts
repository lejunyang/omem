import { seqMap } from "../../../src/core/seq.ts";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { cancelRun, createRun, getRun, listRuns, setRunOutput, startWorker, updateQueuedRun, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { release } from "../../../src/loops/intake/listen-first-look.ts";
import { threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { setOwnerInChatForTests } from "../../../src/adapters/channels/lark/bot/lark-guest.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { routeWatchedMessages } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { getContext, saveContext } from "../../../src/loops/intake/listen.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { agentProfileSchema, configSchema } from "../../../src/core/config.ts";
import { all, one, run, dbTurn } from "../../../src/core/db.ts";
import { setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { handlingOf } from "../../../src/kernel/runs/handling.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { OWNER, createUser } from "../../../src/core/users.ts";
import { runActions } from "../../../src/loops/rules/actions.ts";
import { registerCredential } from "../../../src/kernel/agent/credentials/credentials.ts";
import { egressSupport, sandboxSupport } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { deliverFirst, resolveDest, RULE_FIRST_LOOKS_PER_DAY, setFirstLookBudgetForTests, type Delivered, type FirstLookInput } from "../../../src/kernel/agent/first-look/first-look.ts";
import { getProbe, listProbes, matchProbe, runProbes, saveProbe, tryProbe, tryProbeOnce } from "../../../src/loops/rules/probes/probes.ts";
import { saveRule } from "../../../src/loops/rules/store.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

/**
 * 快速通道 (docs/v2/loops/first-look.md) through the real ACP + MCP path: the first look is the fake agent in
 * FAKE_MODE=first-look (test/fake-acp-agent.ts), handing in with first_look_outcome over the bridge.
 */
const app = await testApp();
const defaultLadder = app.config.firstLook.ladder;
const ladders = [["旧做法", "legacy"], ["共用阶梯", "shared"]] as const;
testLarkConfig(app).ownerOpenId = "ou_owner";
app.config.agents.routing.choose.rules = "off";
const fake = (id: string) => agentProfileSchema.parse({ id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "first-look" }, idleTimeoutMs: 60000 });
app.config.agents.default = "fake";
app.config.agents.profiles = [fake("fake")];
const server = await startServer(app, { port: 0, quiet: true });
await startWorker(app);
afterAll(() => server.close());

/** Records what the bot would post; ephemeral cards go through `request` (failing when told to). */
function fakeClient(opts: { ephemeralFails?: boolean } = {}) {
  const calls: { op: string; args: any }[] = [];
  let n = 0;
  const ok = (data: any) => ({ code: 0, data });
  return {
    calls,
    opts,
    sent: () => calls.map((c) => JSON.stringify(c.args)).join("\n"),
    request: async (args: any) => {
      calls.push({ op: "ephemeral", args });
      return opts.ephemeralFails ? { code: 230002, msg: "bot or user not in chat" } : ok({ message_id: `om_e${++n}` });
    },
    im: {
      message: {
        create: async (args: any) => (calls.push({ op: "create", args }), ok({ message_id: `om_b${++n}` })),
        reply: async (args: any) => (calls.push({ op: "reply", args }), ok({ message_id: `om_b${++n}` })),
        patch: async (args: any) => (calls.push({ op: "patch", args }), ok({})),
        get: async () => ok({ items: [] }),
      },
    },
  };
}
let client = fakeClient();
const useClient = (opts: { ephemeralFails?: boolean } = {}) => {
  client = fakeClient(opts);
  setLarkClient(client as never);
  return client;
};
afterEach(() => {
  app.config.firstLook.ladder = defaultLadder;
  setDecisionFetchForTests(null);
  setFirstLookBudgetForTests(null);
});

const click = (messageId: string, action: string, who = "ou_owner") =>
  handleCardAction(app, { operator: { open_id: who }, context: { open_message_id: messageId }, action: { value: { action } } } as never);
const cardOf = async (purpose: string) => (await one<{ message_id: string }>(app.db, "select message_id from card_interactions where purpose = ? order by rowid desc limit 1", purpose))!.message_id;

/** A probe that prints what the regex took, as the first look and the deep run read it. */
const UID_PROBE = { name: "uid", description: "查 UID 的账号状态", match: "UID\\s*(?<uid>\\d+)", runtime: "node" as const, code: "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const e=JSON.parse(s);console.log('PROBE-OUT:'+e.captures.uid+' env:'+JSON.parse(process.env.OMEM_CAPTURES).uid+' chat:'+e.chat.id)})", timeoutSec: 20 };
await saveProbe(app, UID_PROBE, OWNER);

const event = (id: string, text: string, chat: RuleEvent["chat"] = { id: "oc_oncall", name: "值班群", kind: "group" }): RuleEvent => ({
  key: `lark:${id}`, kind: "message", at: new Date().toISOString(), chat, sender: { name: "小王", kind: "user" },
  message: { id, text, type: "text", mentionsOwner: false, mentionsBot: false }, via: "bot",
});

async function rule(name: string, actions: unknown[]) {
  return saveRule(app, { name, description: `${name}：值班群里有人报 UID 的问题就先查`, enabled: true, trigger: { event: "message" }, conditions: { field: "message.text", op: "contains", value: "UID" }, judge: "code", actions } as never, "user", OWNER);
}

describe("预查库", () => {
  it.skipIf(!egressSupport().ok)("临时观测强制隔离，脚本可调已确认只读的命令，不能写或直接出网", async () => {
    const home = mkdtempSync("/var/tmp/omem-watch-");
    const old = app.config.agents.ownSandbox;
    const unregister = await registerCredential("fixture", { id: "watch", name: "示例", login: async () => ({ user: "example" }),
      provides: { commands: [{ name: "sample-observe", state: [".watch"], readOnly: [{ subcommand: ["show"] }] }] } }, undefined, app);
    try {
      vi.stubEnv("HOME", home);
      vi.stubEnv("PATH", join(home, "bin") + ":" + process.env.PATH);
      mkdirSync(join(home, "bin"));
      mkdirSync(join(home, ".watch"));
      writeFileSync(join(home, ".watch", "input"), "ready");
      writeFileSync(join(home, "bin", "sample-observe"), '#!/bin/sh\ncat "$HOME/.watch/input"\n', { mode: 0o755 });
      app.config.agents.ownSandbox = { mode: "off", writable: [], hidden: [] };
      const code = [
        "set -e", 'test ! -f "$HOME/.watch/input"', `test "$OMEM_ARGS" = '{"count":1}'`,
        'if sample-observe change; then exit 11; fi',
        `node -e 'if (Object.values(require("node:os").networkInterfaces()).flat().some(x => !x.internal)) process.exit(12)'`,
        "sample-observe show",
      ].join("\n");
      const trial = await tryProbeOnce(app, "临时:观察", { count: 1 }, { spaceId: "personal", userId: OWNER, parentId: null, title: "临时观测" },
        { name: "观察", runtime: "bash", code, timeout_sec: 15 });
      expect(trial, trial.error).toMatchObject({ ok: true, output: "ready" });
      expect(await getProbe(app, "观察")).toBeNull();
    } finally {
      unregister();
      vi.unstubAllEnvs();
      app.config.agents.ownSandbox = old;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(!sandboxSupport().ok)("本人沙箱里的预查仍经过命令规则，仅执行器可用命令声明的登录", async () => {
    const home = mkdtempSync("/var/tmp/omem-probe-");
    const { security, agents } = app.config;
    const old = { rules: security.operationRules, sandbox: agents.ownSandbox, commands: security.protectedCommands };
    try {
      vi.stubEnv("HOME", home);
      vi.stubEnv("PATH", join(home, "bin") + ":" + process.env.PATH);
      vi.stubEnv("SAMPLE_PROBE_TOKEN", "fake");
      for (const dir of ["bin", ".sample", ".other"]) mkdirSync(join(home, dir));
      for (const dir of [".sample", ".other"]) writeFileSync(join(home, dir, "login"), "sample");
      writeFileSync(join(home, "bin", "sample-reader"), '#!/bin/sh\ntest "$SAMPLE_PROBE_TOKEN" = fake && test -f "$HOME/.sample/login" && test ! -f "$HOME/.other/login" && echo ready\n', { mode: 0o755 });
      agents.ownSandbox = { mode: "require", includeKinds: ["probe"], writable: [], hidden: [] };
      security.protectedCommands = [{ name: "sample-reader", state: [".sample"], loginEnv: ["SAMPLE_PROBE_TOKEN"] },
        { name: "other-reader", state: [".other"], loginEnv: [] }];
      security.operationRules = [{ id: "probe-deny", enabled: true, revision: 1, action: "deny", title: "示例禁止", match: { kind: "command", executable: "sample-probe-cli" } }];
      const code = 'set -e\ntest -z "$SAMPLE_PROBE_TOKEN"\ntest ! -f "$HOME/.sample/login"\ntest ! -f "$HOME/.other/login"\nsample-reader status\nsample-probe-cli status';
      const tried = await tryProbe(app, { name: "example", description: "检查", runtime: "bash", code }, {}, []);
      expect(tried, tried.stderr).toMatchObject({ ok: false, output: "ready\n", exitCode: 126, stderr: expect.stringContaining("示例禁止") });
    } finally {
      security.operationRules = old.rules;
      security.protectedCommands = old.commands;
      agents.ownSandbox = old.sandbox;
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("only the owner saves or deletes a probe, over HTTP too; the list leaves the code out", async () => {
    await expect(() => saveProbe(app, { ...UID_PROBE, name: "x" }, "u_member")).rejects.toThrow(/只能由本人/);
    const base = `http://127.0.0.1:${(server.server.address() as { port: number }).port}`;
    const put = await fetch(`${base}/api/probes/order`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ description: "查订单", runtime: "bash", code: "echo ok" }) });
    expect(put.status).toBe(200);
    expect(await getProbe(app, "order")).toMatchObject({ description: "查订单", timeoutSec: 20, direct: false, createdBy: OWNER });
    const list = (await (await fetch(`${base}/api/probes`)).json()) as Record<string, unknown>[];
    expect(list.find((p) => p.name === "order")).toMatchObject({ lines: 1 });
    expect(list.find((p) => p.name === "order")).not.toHaveProperty("code");
    const tried = (await (await fetch(`${base}/api/probes/uid/try`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "UID 9 打不开", event: { chat: { id: "oc_try" } } }) })).json()) as { ok: boolean; output: string; ms: number; matched: boolean };
    expect(tried).toMatchObject({ ok: true, matched: true });
    expect(tried.output).toContain("PROBE-OUT:9 env:9");
    expect((await fetch(`${base}/api/probes/order`, { method: "DELETE" })).status).toBe(200);
    expect(await getProbe(app, "order")).toBeNull();
    // A rule may only name a probe that exists.
    await expect(() => rule("没有的预查", [{ type: "probe", name: "nope" }, { type: "notify" }])).rejects.toThrow(/没有「nope」/);
  });

  it("skips a probe whose regex does not match, hands the captures to the script, and never blocks on a failure or a timeout", async () => {
    expect(matchProbe(UID_PROBE, ["没有编号"])).toMatchObject({ matched: false });
    await saveProbe(app, { name: "boom", description: "会失败", runtime: "node", code: "console.error('坏了');process.exit(3)" }, OWNER);
    await saveProbe(app, { name: "hang", description: "不结束", runtime: "node", code: "setTimeout(()=>{}, 60000)", timeoutSec: 1 }, OWNER);
    const before = (await listRuns(app, { kind: "probe" })).length;
    const out = await runProbes(app, { names: ["uid", "boom", "hang", "gone"], event: { chat: { id: "oc_x" } }, texts: ["UID 42 打不开"], spaceId: "personal" });
    const by = Object.fromEntries(out.map((r) => [r.name, r]));
    expect(by.uid).toMatchObject({ ok: true });
    expect(by.uid.output).toBe("PROBE-OUT:42 env:42 chat:oc_x");
    expect(by.boom).toMatchObject({ ok: false, exitCode: 3 });
    expect(by.hang).toMatchObject({ ok: false, timedOut: true });
    expect(by.gone.skipped).toMatch(/没有这个名字/);
    // Three ran, each a run of its own.
    expect((await listRuns(app, { kind: "probe" })).length - before).toBe(3);
    expect((await getRun(app, by.hang.runId!)).status).toBe("failed");
    const skipped = await runProbes(app, { names: ["uid"], event: {}, texts: ["没有编号"], spaceId: "personal" });
    expect(skipped[0].skipped).toMatch(/不匹配/);
    expect((await listRuns(app, { kind: "probe" })).length - before).toBe(3);
  });

  it("成员按权限交预查草稿，不能替换共享脚本或自行保存，持有人审批前重新核权", async () => {
    useClient();
    const userId = "author", spaceId = "personal-author";
    await createUser(app, { id: userId, name: "小王" });
    const hold = await createRun(app, { userId, spaceId, kind: "ask", title: "预查", notBefore: "2999-01-01T00:00:00Z" });
    const ctx = { app, userId, runId: hold.id, spaceId, spaces: [spaceId], tools: null, actor: "agent" as const };
    const draft = { name: "uid", description: "查编号", runtime: "node", code: "console.log(1)", why: "反复查询" };
    const send = () => callTool(ctx, "propose_probe", draft);
    expect((await send()).isError).toBe(true);
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?, 'rules.probes.suggest', 'global','','allow',?, 'owner')", userId, new Date().toISOString());
    expect((await callTool(ctx, "propose_probe", { ...draft, replace: true })).isError).toBe(true);
    const sent = await send();
    expect(sent.isError, sent.text).toBe(false);
    expect(client.sent()).toContain("小王");
    const card = await cardOf("probe-proposal");
    expect((await click(card, "save", "ou_other")).toast.type).toBe("error");
    expect((await listProbes(app)).some(p => p.proposedBy === userId)).toBe(false);
    await run(app.db, "update member_capability_overrides set effect='deny' where user_id=?", userId);
    expect((await click(card, "save")).toast.type).toBe("error");
    await run(app.db, "update member_capability_overrides set effect='allow' where user_id=?", userId);
    expect((await click(card, "save")).toast.type).toBe("success");
    const saved = (await listProbes(app)).find(p => p.proposedBy === userId)!;
    expect(saved.createdBy).toBe("owner");
    expect(saved.name).not.toBe(draft.name);
    expect((await getProbe(app, "uid"))?.code).toBe(UID_PROBE.code);
  });

  it("proposes a probe on a card with its code; 保存 keeps it in the owner's name, 不要 is not proposed again", async () => {
    useClient();
    const hold = await createRun(app, { userId: "owner", kind: "ask", title: "x", input: { conversationId: "c_none", messageIds: [] }, lane: "test-hold", notBefore: "2999-01-01T00:00:00Z" });
    const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: hold.id, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
    const proposal = { name: "接口报错数", description: "查接口最近一小时的报错数", match: "接口\\s*(\\S+)", runtime: "bash", code: "echo \"$OMEM_CAPTURES\"", why: "这个群每次报接口问题都先查报错数" };
    const r = await callTool(ctx, "propose_probe", proposal);
    expect(r.isError, r.text).toBe(false);
    expect(client.sent()).toContain("echo");
    expect(await getProbe(app, "接口报错数")).toBeNull();
    // Only the owner may answer it.
    expect((await click(await cardOf("probe-proposal"), "save", "ou_other")).toast.type).toBe("error");
    await click(await cardOf("probe-proposal"), "save");
    expect(await getProbe(app, "接口报错数")).toMatchObject({ createdBy: OWNER, via: "proposal", match: "接口\\s*(\\S+)" });
    await callTool(ctx, "propose_probe", { ...proposal, name: "慢查询" });
    const dropped = await click(await cardOf("probe-proposal"), "drop");
    expect(JSON.stringify(dropped.card)).toContain("不再提");
    expect(await getProbe(app, "慢查询")).toBeNull();
    const again = await callTool(ctx, "propose_probe", { ...proposal, name: "慢查询" });
    expect(again.isError).toBe(true);
    expect(again.text).toMatch(/不再提/);
    expect((await listProbes(app)).some((p) => p.name === "慢查询")).toBe(false);
  });
});

describe("规则：帮你回复", () => {
  it("每条规则默认每天帮你回复 30 次，设置拒绝负数和小数", async () => {
    expect(app.config.firstLook.rulePerDay).toBe(30);
    expect((await server.inject({ url: "/api/first-look/options" })).json().rulePerDay).toBe(30);
    for (const rulePerDay of [-1, 0.5]) expect(configSchema.safeParse({ firstLook: { rulePerDay } }).success).toBe(false);
  });

  it("旧做法下每日上限改成一次后，接着查和后续消息都按新上限处理", async () => {
    app.config.firstLook.ladder = "legacy";
    useClient();
    const previous = app.config.firstLook.rulePerDay;
    app.config.firstLook.rulePerDay = 1;
    try {
      expect((await server.inject({ url: "/api/first-look/options" })).json().rulePerDay).toBe(1);
      const r = await rule("每日一次", [{ type: "agent", spec: "assistant", reply: "none", firstLook: true, firstTo: "dm" }]);
      const [first] = await runActions(app, r, event("om_limit1", "UID 1 [answered]"), "");
      const look = await waitForRun(app, first.runId!);
      const delivery = look.output.delivered as Delivered;
      expect((await click(delivery.messageId!, "continue")).toast.content).toContain("今天帮你回复的上限（1 次）");
      const [next] = await runActions(app, r, event("om_limit2", "UID 2"), "");
      expect((await waitForRun(app, next.runId!)).kind).toBe("agent");
    } finally {
      app.config.firstLook.rulePerDay = previous;
    }
  }, 120_000);

  it.each(ladders)("%s下快模型拿到预查结果，答完直接发到群里，不起深查", async (_, ladder) => {
    app.config.firstLook.ladder = ladder;
    useClient();
    const r = await rule("报 UID 直接回", [{ type: "agent", spec: "assistant", reply: "auto", firstLook: true, probes: ["uid"], firstTo: "chat" }]);
    const messageId = `om_a1_${ladder}`;
    const [res] = await runActions(app, r, event(messageId, "UID 42 打不开 [answered]"), "报了 UID");
    expect(res.detail).toMatch(/帮你回复/);
    const look = await waitForRun(app, res.runId!);
    expect(look.status, look.error ?? "").toBe("done");
    expect(look.output).toMatchObject({ outcome: "answered", delivered: { to: "chat" } });
    const stages = look.output.stages as Record<string, any>;
    expect(stages.probes.results[0]).toMatchObject({ name: "uid", ok: true });
    expect(stages.look).toMatchObject({ outcome: "answered", by: "model" });
    if (ladder === "legacy") expect(stages.decision).toMatchObject({ skipped: expect.stringContaining("没有决策模型") });
    else expect(stages.decision).toBeUndefined();
    expect(typeof stages.look.ms).toBe("number");
    const reply = client.calls.find((c) => c.op === "reply")!;
    expect(reply.args.path.message_id).toBe(messageId);
    expect(JSON.stringify(reply.args)).toContain("快速结论 answered 看到 42");
    expect(client.sent()).not.toContain("接着查");
    expect(await listRuns(app, { parentId: look.id, kind: "agent" })).toHaveLength(0);
    expect(await listRuns(app, { parentId: look.id, kind: "probe" })).toHaveLength(1);
  }, 120_000);

  it.each(ladders)("%s下快看达到上限后，answered 的私聊卡片只让本人交给规则指定的 AI 一次", async (_, ladder) => {
    app.config.firstLook.ladder = ladder;
    useClient();
    app.config.agents.profiles.push(fake("fake-deep"));
    try {
      const r = await rule("核对导出", [{ type: "agent", spec: "assistant", ai: { profile: "fake-deep" }, reply: "draft", firstLook: true, probes: ["uid"], firstTo: "dm" }]);
      const messageId = `om_rule_continue_${ladder}`;
      const [res] = await runActions(app, r, event(messageId, "UID 18 导出失败 [answered]"), "");
      const look = await waitForRun(app, res.runId!);
      const delivery = look.output.delivered as Delivered;
      expect(look.output.firstLookResult).toMatchObject({ outcome: "answered", text: "快速结论 answered 看到 18", evidence: "预查输出第一行" });
      expect(client.sent()).toContain("接着查");
      expect((await click(delivery.messageId!, "continue", "ou_other")).toast.type).toBe("error");
      const capped = await seqMap(Array.from({ length: RULE_FIRST_LOOKS_PER_DAY - 1 }), () => createRun(app, { userId: "owner", kind: "first-look", title: "配额用例", input: { rule: { id: r.id } }, notBefore: "2999-01-01T00:00:00Z" }));
      if (ladder === "legacy") {
        expect((await click(delivery.messageId!, "continue")).toast.content).toContain("今天帮你回复的上限");
        expect(await listRuns(app, { parentId: look.id, kind: "agent" })).toHaveLength(0);
        for (const cap of capped) await run(app.db, "delete from runs where id = ?", cap.id);
      }
      const attempts = await Promise.all([click(delivery.messageId!, "continue"), click(delivery.messageId!, "continue")]);
      if (ladder === "shared") for (const cap of capped) await run(app.db, "delete from runs where id = ?", cap.id);
      const clicked = attempts.filter((attempt) => attempt.toast.content === "已交给深查");
      expect(clicked).toHaveLength(1);
      expect(JSON.stringify(clicked[0].card)).toContain("让接着查");
      expect(JSON.stringify(clicked[0].card)).toContain("不用查了");
      expect(JSON.stringify(clicked[0].card)).not.toContain('"action":"continue"');
      const children = await listRuns(app, { parentId: look.id, kind: "agent" });
      expect(children).toHaveLength(1);
      const [deep] = children;
      for (const text of ["本人要求接着查", "快速结论 answered 看到 18", "预查输出第一行", "PROBE-OUT:18"]) expect(deep.input.task).toContain(text);
      expect(deep.input.execution).toMatchObject({ profile: "fake-deep" });
      expect((await getRun(app, look.id)).output.stages).toMatchObject({ deep: { runId: deep.id, detail: expect.stringContaining("本人要求接着查") } });
      expect(await handlingOf(app, messageId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ decision: "drafted", runId: look.id }),
        expect.objectContaining({ decision: "handed", runId: deep.id }),
      ]));
      const finished = await waitForRun(app, deep.id);
      expect(finished.status, finished.error ?? "").toBe("done");
      expect(finished.profileId).toBe("fake-deep");
      expect((await getRun(app, look.id)).output.deepDelivered).toMatchObject({ to: "dm" });
      expect((await click(delivery.messageId!, "continue")).toast.content).not.toBe("已交给深查");
      expect(await listRuns(app, { parentId: look.id, kind: "agent" })).toHaveLength(1);
    } finally {
      app.config.agents.profiles = app.config.agents.profiles.filter((profile) => profile.id !== "fake-deep");
    }
  }, 120_000);

  it("escalate: the deep run gets the probe output and the first look's words, and answers where the first message went; 不用查了 is put away", async () => {
    useClient();
    setOwnerInChatForTests("oc_oncall", true);
    const r = await rule("报 UID 先看再查", [{ type: "agent", spec: "assistant", reply: "draft", firstLook: true, probes: ["uid"], firstTo: "chat" }]);
    const [res] = await runActions(app, r, event("om_e1", "UID 7 报错 [escalate]"), "报了 UID");
    const look = await waitForRun(app, res.runId!);
    expect(look.status, look.error ?? "").toBe("done");
    // The rule's agent only drafts: the first message is a card only the owner sees, not a post in the group.
    expect(look.output).toMatchObject({ outcome: "escalate", delivered: { to: "ephemeral" } });
    expect((look.output.delivered as { why: string[] }).why.join()).toMatch(/没有允许直接/);
    expect(client.calls.filter((c) => c.op === "reply")).toHaveLength(0);
    expect(client.calls.find((c) => c.op === "ephemeral")!.args.data.chat_id).toBe("oc_oncall");
    const deep = (await listRuns(app, { parentId: look.id, kind: "agent" }))[0];
    expect(deep.input.firstLook).toEqual({ runId: look.id });
    expect(String(deep.input.task)).toContain("PROBE-OUT:7");
    expect(String(deep.input.task)).toContain("快速结论 escalate");
    const done = await waitForRun(app, deep.id);
    expect(done.status, done.error ?? "").toBe("done");
    expect(String(done.output.answer)).toContain('"probe":true,"look":true,"material":true');
    // The conclusion went to the same place: a second card only the owner sees, with 发给大家.
    const cards = client.calls.filter((c) => c.op === "ephemeral");
    expect(cards).toHaveLength(2);
    expect(JSON.stringify(cards[1].args)).toContain("深查结论");
    expect((await getRun(app, look.id)).output.deepDelivered).toMatchObject({ runId: deep.id, to: "ephemeral" });
    // 发给大家 on the conclusion posts it under the message, as the bot.
    const shared = await click(await cardOf("first-look"), "share");
    expect(shared.toast.content).toBe("已发到群里");
    const posted = client.calls.find((c) => c.op === "reply")!;
    expect(posted.args.path.message_id).toBe("om_e1");
    expect(JSON.stringify(posted.args)).toContain("深查结论");
  }, 180_000);

  it("快看超时或失败时交给深查", async () => {
    useClient();
    setOwnerInChatForTests("oc_oncall", true);
    setFirstLookBudgetForTests(4000);
    const r = await rule("报 UID 快查", [{ type: "agent", spec: "assistant", reply: "auto", firstLook: true, firstTo: "chat" }]);
    const [slow] = await runActions(app, r, event("om_s1", "UID 1 [slow]"), "");
    const [fail] = await runActions(app, r, event("om_f1", "UID 2 [fail]"), "");
    for (const id of [slow.runId!, fail.runId!]) {
      const look = await waitForRun(app, id);
      expect(look.status, look.error ?? "").toBe("done");
      expect(look.output).toMatchObject({ outcome: "escalate", stages: { look: { by: "host" } } });
      // Nothing to say from the fast model: no first message at all; a stronger model takes over with how far it got.
      expect(look.output.delivered).toMatchObject({ to: "none", withheld: true });
      const [deep] = await listRuns(app, { parentId: id, kind: "agent" });
      expect(deep.input.task).toContain("帮你回复（快模型）没有结论");
      expect(deep.input.task).toContain("本人还没看到任何东西");
      if (id === slow.runId) expect(deep.input.task).toContain("它最后的想法：先查名单库里有没有这个 UID");
      await waitForRun(app, deep.id);
    }
    expect(String(((await getRun(app, slow.runId!)).output.stages as any).look.reason)).toMatch(/秒内没看完/);
    expect(String(((await getRun(app, fail.runId!)).output.stages as any).look.reason)).toMatch(/快模型出错/);
  }, 180_000);

  it("旧做法下决策模型复核没过门槛，将 answered 改成深查", async () => {
    app.config.firstLook.ladder = "legacy";
    useClient();
    setOwnerInChatForTests("oc_oncall", true);
    const r = await rule("报 UID 复核", [{ type: "agent", spec: "assistant", reply: "auto", firstLook: true, firstTo: "chat" }]);
    app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
    app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
    setKey(app.home, "d", "key-1");
    setDecisionFetchForTests((async () => new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability: 0.5 }] }))) as unknown as typeof fetch);
    try {
      const [res] = await runActions(app, r, event("om_d1", "UID 3 [answered]"), "");
      const look = await waitForRun(app, res.runId!);
      expect(look.status, look.error ?? "").toBe("done");
      expect(look.output.outcome).toBe("escalate");
      expect((look.output.stages as any).decision).toMatchObject({ taken: "no", threshold: 0.7 });
      const children = await listRuns(app, { parentId: look.id, kind: "agent" });
      expect(children).toHaveLength(1);
      await waitForRun(app, children[0].id);
    } finally {
      app.config.ai.decision = { provider: "", model: "", fallback: "general", gatekeeper: true };
    }
  }, 180_000);

  it("owner: the question goes to the owner only, no deep run", async () => {
    useClient();
    setOwnerInChatForTests("oc_oncall", true);
    const r = await rule("报 UID 要我定", [{ type: "agent", spec: "assistant", reply: "auto", firstLook: true, firstTo: "chat" }]);
    const [res] = await runActions(app, r, event("om_o1", "UID 5 要不要提级 [owner]"), "");
    const look = await waitForRun(app, res.runId!);
    expect(look.output).toMatchObject({ outcome: "owner", delivered: { to: "ephemeral" } });
    expect(client.calls.filter((c) => c.op === "reply")).toHaveLength(0);
    expect(client.calls.map((c) => c.op)).toEqual(["ephemeral"]);
    expect(JSON.stringify(client.calls[0].args)).toContain("要你定");
    expect(client.sent()).toContain("接着查");
    expect(await listRuns(app, { parentId: look.id, kind: "agent" })).toHaveLength(0);
  }, 120_000);

  it("quiet: nothing to answer — no card, no deep run, the handling ledger says it was let go", async () => {
    useClient();
    setOwnerInChatForTests("oc_oncall", true);
    const r = await rule("报 UID 没事别吵", [{ type: "agent", spec: "assistant", reply: "auto", firstLook: true, firstTo: "ephemeral" }]);
    const [res] = await runActions(app, r, event("om_q1", "UID 6 已经好了，谢谢 [quiet]"), "");
    const look = await waitForRun(app, res.runId!);
    expect(look.status, look.error ?? "").toBe("done");
    expect(look.output).toMatchObject({ outcome: "quiet", delivered: { to: "none" }, stages: { look: { outcome: "quiet", by: "model" }, first: { to: "none" } } });
    expect(client.calls).toHaveLength(0);
    expect(await listRuns(app, { parentId: look.id, kind: "agent" })).toHaveLength(0);
    expect(await handlingOf(app, "om_q1")).toEqual([expect.objectContaining({ decision: "ignored", runId: look.id })]);
  }, 120_000);

  it("probe and script steps hand their output to the actions after them", async () => {
    useClient();
    const r = await rule("报 UID 通知我", [{ type: "probe", name: "uid" }, { type: "notify" }]);
    const res = await runActions(app, r, event("om_n1", "UID 11 打不开"), "");
    expect(res[0]).toMatchObject({ action: "probe", ok: true });
    const n = (await listNotifications(app, "owner")).find((x) => x.title === "规则「报 UID 通知我」")!;
    expect(n.body).toContain("PROBE-OUT:11");
    expect(n.body).toContain("```text");
    // A script needing no approval runs at once when an agent after it reads its output.
    const s = await saveRule(app, { name: "脚本再交给助手", description: "先跑脚本再交给助手", enabled: true, trigger: { event: "message" }, conditions: { field: "message.text", op: "contains", value: "UID" }, judge: "code", actions: [{ type: "script", runtime: "node", code: "console.log('SCRIPT-OUT:<b>ok</b>')", approval: { by: "none" } }, { type: "agent", spec: "assistant", reply: "none", merge: false }] } as never, "user", OWNER);
    const out = await runActions(app, s, event("om_n2", "UID 12"), "");
    expect(out[0]).toMatchObject({ action: "script", ok: true });
    const agent = await getRun(app, out[1].runId!);
    expect(String(agent.input.task)).toContain("前面的步骤拿到的");
    expect(String(agent.input.task)).toContain("```text\nSCRIPT-OUT:<b>ok</b>");
    await waitForRun(app, agent.id);
  }, 120_000);
});

describe("第一条发到哪", () => {
  const input = (over: Partial<FirstLookInput> = {}): FirstLookInput => ({
    source: "rule", userId: OWNER, chat: { id: "oc_dest", name: "测试群", kind: "group" },
    messages: [{ id: "om_dest", text: "UID 1 怎么了", sender: "小王", at: new Date().toISOString() }],
    brief: "", probes: [], to: "chat", direct: true, ...over,
  });
  const look = () => createRun(app, { userId: "owner", kind: "first-look", title: "测试", input: {}, lane: "test-hold-look", notBefore: "2999-01-01T00:00:00Z" });
  const answered = { outcome: "answered" as const, text: "是缓存没刷新", evidence: "预查第一行", by: "model" as const };

  it("规则和关注的快看按四种结论记账，私聊卡片和没有首条的深查也按结论记", async () => {
    useClient();
    for (const source of ["rule", "listen"] as const) {
      const actor = source === "rule" ? "rule" : "watch";
      for (const outcome of ["quiet", "answered", "owner", "escalate"] as const) {
        const id = `om_${source}_${outcome}`;
        const x = input({ source, to: "dm", messages: [{ ...input().messages[0], id }] });
        await deliverFirst(app, await look(), x, x.messages, { ...answered, outcome, text: outcome === "escalate" ? "" : answered.text });
        expect(await all(app.db, "select actor,verdict from handled_messages where message_id=?", id)).toEqual([{ actor, verdict: outcome }]);
      }
    }
  });

  it("downgrades: no direct replies → ephemeral; private chat → dm; owner → only the owner", () => {
    expect(resolveDest(input(), "answered").to).toBe("chat");
    expect(resolveDest(input({ direct: false }), "answered").to).toBe("ephemeral");
    expect(resolveDest(input({ chat: { id: "oc_p", name: "私聊", kind: "p2p" } }), "answered").to).toBe("dm");
    expect(resolveDest(input(), "owner").to).toBe("ephemeral");
    expect(resolveDest(input({ to: "dm" }), "owner").to).toBe("dm");
  });

  it("sends to the chat, the owner's private chat, or a card only they see — falling back to the private chat", async () => {
    useClient();
    setOwnerInChatForTests("oc_dest", true);
    expect((await deliverFirst(app, await look(), input(), input().messages, answered)).to).toBe("chat");
    expect(client.calls.at(-1)!.op).toBe("reply");
    expect((await deliverFirst(app, await look(), input({ to: "dm" }), input().messages, answered)).to).toBe("dm");
    expect(client.calls.at(-1)!.args.data.receive_id).toBe("ou_owner");
    expect((await deliverFirst(app, await look(), input({ to: "ephemeral" }), input().messages, answered)).to).toBe("ephemeral");
    expect(client.calls.at(-1)!.op).toBe("ephemeral");
    useClient({ ephemeralFails: true });
    const d = await deliverFirst(app, await look(), input({ to: "ephemeral" }), input().messages, answered);
    expect(d.to).toBe("dm");
    expect(d.why.join()).toMatch(/发不出/);
    expect(client.calls.map((c) => c.op)).toEqual(["ephemeral", "create"]);
    // Not in the group: straight to the private chat.
    useClient();
    setOwnerInChatForTests("oc_dest", false);
    expect((await deliverFirst(app, await look(), input({ to: "ephemeral" }), input().messages, answered)).to).toBe("dm");
    expect(client.calls.map((c) => c.op)).toEqual(["create"]);
  });

  it("the buttons: 发给大家 posts it, 不用查了 stops the deep run, 不用了 puts it away — only for the user it belongs to", async () => {
    useClient();
    setOwnerInChatForTests("oc_dest", true);
    const l = await look();
    await deliverFirst(app, l, input({ to: "ephemeral" }), input().messages, answered);
    const card = await cardOf("first-look");
    expect(JSON.stringify(client.calls.find((c) => c.op === "ephemeral")!.args.data.card)).toContain("<at id=ou_owner></at>");
    expect((await click(card, "share", "ou_someone")).toast.type).toBe("error");
    const shared = await click(card, "share");
    expect(shared.toast.content).toBe("已发到群里");
    // The card that replaces it, only the owner sees as well: it still @s them.
    expect(JSON.stringify(shared.card)).toContain("<at id=ou_owner></at>");
    expect(client.calls.at(-1)).toMatchObject({ op: "reply", args: { path: { message_id: "om_dest" } } });
    expect(JSON.stringify(client.calls.at(-1)!.args)).toContain("是缓存没刷新");
    expect((await click(card, "share")).toast.content).toBe("已经处理过了");
    // escalate: 不用查了 cancels the deep run; the card stays for 发给大家 / 不用了.
    const l2 = await look();
    const deep = await createRun(app, { userId: "owner", kind: "agent", title: "深查", input: {}, lane: "test-hold-deep", notBefore: "2999-01-01T00:00:00Z" });
    await deliverFirst(app, l2, input({ to: "ephemeral" }), input().messages, { outcome: "escalate", text: "像是缓存问题", next: "查发布记录", by: "model" });
    await setRunOutput(app, l2.id, { deep: { runId: deep.id } });
    const card2 = await cardOf("first-look");
    expect((await click(card2, "stop")).toast.content).toBe("已停下深查");
    expect((await getRun(app, deep.id)).status).toBe("cancelled");
    expect((await click(card2, "dismiss")).toast.content).toBe("好的");
    expect((await click(card2, "share")).toast.content).toBe("已经处理过了");
  });

});

describe("关注：帮你回复", () => {
  const BRIEF = { handle: ["用户报的页面问题，带 UID 的"], skip: ["闲聊"], valid: "说得出原因" };
  const route = (id: string, text: string, chat = "oc_listen") => routeWatchedMessages(app, chat, "值班群", [{ id, time: String(Date.now()), sender: "小王", text }]);
  const looksIn = async (contextId: string) => (await listRuns(app, { kind: "first-look" })).filter((r) => (r.input.listen as { contextId?: string } | undefined)?.contextId === contextId);
  const batchOf = async (conv: string) => (await listRuns(app, { kind: "ask" })).filter((r) => r.input.conversationId === conv);
  const now = () => new Date().toISOString();

  it("looks at once without waiting for the batch, merges a burst, and takes answered messages out of the batch", async () => {
    useClient();
    setOwnerInChatForTests("oc_listen", true);
    const c = await saveContext(app, { userId: "owner", kind: "place", name: "值班群", chats: ["oc_listen"], brief: { ...BRIEF, at: now(), confirmedAt: now() }, knobs: { reply: "draft", listen: "all", batchMinutes: 10, firstLook: true, probes: ["uid"], firstTo: "chat" } });
    await route("om_l1", "UID 21 打不开");
    await route("om_l2", "还是不行 [answered]");
    const [look] = await looksIn(c.id);
    expect((look.input.messages as unknown[]).length).toBe(2);
    const [batch] = await batchOf(c.conversationId!);
    expect(batch.status).toBe("queued");
    await updateQueuedRun(app, look.id, { notBefore: now() });
    const done = await waitForRun(app, look.id);
    expect(done.status, done.error ?? "").toBe("done");
    expect(done.output).toMatchObject({ outcome: "answered", delivered: { to: "ephemeral" } });
    expect(String((done.output.stages as any).probes.results[0].name)).toBe("uid");
    // Answered: the batch it would have waited ten minutes for is gone, and the conversation says why.
    expect((await getRun(app, batch.id)).status).toBe("cancelled");
    expect((await threadMessages(app, c.conversationId!)).some((m) => m.text.includes("帮你回复已经答了这几条"))).toBe(true);
    expect(await one(app.db, "select decision from handled_messages where channel = 'handled:watch' and message_id = 'om_l2'")).toMatchObject({ decision: "drafted" });
    expect(client.calls.filter((x) => x.op === "reply")).toHaveLength(0);
  }, 120_000);

  it("quiet takes the messages out of the batch without a card, and the conversation says so", async () => {
    useClient();
    setOwnerInChatForTests("oc_listen_q", true);
    const c = await saveContext(app, { userId: "owner", kind: "place", name: "值班群静", chats: ["oc_listen_q"], brief: { ...BRIEF, at: now(), confirmedAt: now() }, knobs: { reply: "draft", listen: "all", batchMinutes: 10, firstLook: true, firstTo: "ephemeral" } });
    await route("om_lq1", "小李 joined the group [quiet]", "oc_listen_q");
    const [look] = await looksIn(c.id);
    const [batch] = await batchOf(c.conversationId!);
    await updateQueuedRun(app, look.id, { notBefore: now() });
    const done = await waitForRun(app, look.id);
    expect(done.status, done.error ?? "").toBe("done");
    expect(done.output).toMatchObject({ outcome: "quiet", delivered: { to: "none" } });
    expect(client.calls).toHaveLength(0);
    expect((await getRun(app, batch.id)).status).toBe("cancelled");
    expect((await threadMessages(app, c.conversationId!)).some((m) => m.text.includes("帮你回复看过这几条，不用处理"))).toBe(true);
    expect(await one(app.db, "select decision from handled_messages where channel = 'handled:watch' and message_id = 'om_lq1'")).toMatchObject({ decision: "ignored" });
  }, 120_000);

  it("旧做法下关注答完后接着查另起一批，配额拦住时不消耗卡片", async () => {
    app.config.firstLook.ladder = "legacy";
    useClient();
    const chat = "oc_watch_continue";
    setOwnerInChatForTests(chat, true);
    const context = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A 值班", chats: [chat], brief: { ...BRIEF, at: now(), confirmedAt: now() }, knobs: { reply: "none", listen: "all", batchMinutes: 10, firstLook: true, probes: ["uid"], firstTo: "ephemeral", perDay: 1 } });
    await route("om_watch_continue", "UID 28 导出失败 [answered]", chat);
    const [look] = await looksIn(context.id);
    const [old] = await batchOf(context.conversationId!);
    await updateQueuedRun(app, look.id, { notBefore: now() });
    const done = await waitForRun(app, look.id);
    const delivery = done.output.delivered as Delivered;
    expect((await getRun(app, old.id)).status).toBe("cancelled");
    expect(client.sent()).toContain("接着查");
    const cap = await dbTurn(async () => {
      const cap = await createRun(app, { userId: "owner", kind: "ask", title: "配额用例", input: { conversationId: context.conversationId }, lane: context.conversationId, notBefore: "2999-01-01T00:00:00Z" });
      await run(app.db, "update runs set status = 'done' where id = ?", cap.id);
      return cap;
    });
    expect((await click(delivery.messageId!, "continue")).toast.content).toContain("这个关注每天的上限");
    await run(app.db, "delete from runs where id = ?", cap.id);
    const clicked = await click(delivery.messageId!, "continue");
    expect(clicked.toast.content).toBe("已交给深查");
    expect(JSON.stringify(clicked.card)).toContain("不用查了");
    expect(JSON.stringify(clicked.card)).toContain("让接着查");
    const deepId = ((await getRun(app, look.id)).output.deep as { runId: string }).runId;
    expect(deepId).not.toBe(old.id);
    expect((await click(delivery.messageId!, "continue")).toast.content).not.toBe("已交给深查");
    expect(await batchOf(context.conversationId!)).toHaveLength(2);
    const deepMessages = (await getRun(app, deepId)).input.messageIds as string[];
    const material = (await threadMessages(app, context.conversationId!)).find((message) => deepMessages.includes(message.id) && message.meta.firstLookRequested === look.id)!.text;
    for (const text of ["本人要求接着查", "快速结论 answered 看到 28", "预查输出第一行", "om_watch_continue"]) expect(material).toContain(text);
    expect(await handlingOf(app, "om_watch_continue")).toContainEqual(expect.objectContaining({ actor: "watch", decision: "handed", runId: deepId }));
    const deep = await waitForRun(app, deepId);
    expect(deep.status, deep.error ?? "").toBe("done");
    expect((await getRun(app, look.id)).output.deepDelivered).toMatchObject({ to: "ephemeral" });
    expect(client.calls.filter((entry) => entry.op === "reply")).toHaveLength(0);
    expect(JSON.stringify(client.calls.at(-1)!.args)).not.toContain("发给大家");
  }, 120_000);

  it("escalate runs the batch now with both results; a batch already on the messages answers alone", async () => {
    useClient();
    setOwnerInChatForTests("oc_listen2", true);
    const c = await saveContext(app, { userId: "owner", kind: "place", name: "值班群二", chats: ["oc_listen2"], brief: { ...BRIEF, at: now(), confirmedAt: now() }, knobs: { reply: "draft", listen: "all", batchMinutes: 10, firstLook: true, probes: ["uid"], firstTo: "dm" } });
    await route("om_m1", "UID 31 报错 [escalate]", "oc_listen2");
    const [look] = await looksIn(c.id);
    await updateQueuedRun(app, look.id, { notBefore: now() });
    const done = await waitForRun(app, look.id);
    expect(done.output).toMatchObject({ outcome: "escalate", delivered: { to: "dm" } });
    const batch = await getRun(app, (done.output.deep as { runId: string }).runId);
    expect(batch.kind).toBe("ask");
    const answered = await waitForRun(app, batch.id);
    expect(answered.status, answered.error ?? "").toBe("done");
    expect(String(answered.output.answer)).toContain('"probe":true,"look":true,"material":true');
    // A batch that started on the messages first: the first look steps aside, nothing is sent.
    useClient();
    await route("om_m2", "UID 32 [answered]", "oc_listen2");
    const next = (await looksIn(c.id)).find((r) => r.id !== look.id)!;
    const b2 = (await batchOf(c.conversationId!)).find((r) => r.status === "queued")!;
    await run(app.db, "update runs set status = 'done' where id = ?", b2.id);
    await updateQueuedRun(app, next.id, { notBefore: now() });
    const stepped = await waitForRun(app, next.id);
    expect(stepped.output.skipped).toMatch(/这一批在处理/);
    expect(await all(app.db, "select 1 from handled_messages where channel = 'yield:watch' and message_id = 'om_m2'")).toHaveLength(1);
    expect(client.calls).toHaveLength(0);
  }, 180_000);

  it("steps aside when the chat was answered since the message came, or a draft of the 关注's still waits there", async () => {
    useClient();
    setOwnerInChatForTests("oc_listen3", true);
    const c = await saveContext(app, { userId: "owner", kind: "place", name: "值班群三", chats: ["oc_listen3"], brief: { ...BRIEF, at: now(), confirmedAt: now() }, knobs: { reply: "draft", listen: "all", batchMinutes: 10, firstLook: true, firstTo: "ephemeral" } });
    const looks = () => looksIn(c.id);
    // A reply went into the group after the message came in (the owner sent a waiting draft): no first look on top of it.
    await route("om_n1", "UID 51 怎么处理 [answered]", "oc_listen3");
    const [first] = await looks();
    await run(app.db, "insert into lark_sent(message_id, chat_id, run_id, conversation_id, purpose, bot, at) values('om_sent_n1', 'oc_listen3', null, ?, 'answer', 'main', ?)", c.conversationId, now());
    await updateQueuedRun(app, first.id, { notBefore: now() });
    const stepped = await waitForRun(app, first.id);
    expect(stepped.output.skipped).toBe("这几条之后已经有回复发进了这个群：交回这一批");
    expect(await one(app.db, "select reason from handled_messages where channel = 'yield:watch' and message_id = 'om_n1'")).toMatchObject({ reason: expect.stringContaining("帮你回复让开") });
    // The batch still has the message and decides with what was said.
    expect((await batchOf(c.conversationId!)).some((r) => r.status === "queued")).toBe(true);
    expect(client.calls).toHaveLength(0);
    // A draft of this 关注's for the group still waits for the owner: the same.
    await run(app.db, "delete from lark_sent where message_id = 'om_sent_n1'");
    await run(app.db, "insert into card_interactions(id, channel, message_id, chat_id, conversation_id, run_id, purpose, allowed, payload, status, created_at) values('ci_n_draft', 'lark', 'om_card_n', null, ?, null, 'watch-draft', '[]', ?, 'open', ?)",
      c.conversationId, JSON.stringify({ contextId: c.id, chatId: "oc_listen3" }), now());
    await route("om_n2", "有人看下吗 [answered]", "oc_listen3");
    const second = (await looks()).find((r) => r.id !== first.id)!;
    await updateQueuedRun(app, second.id, { notBefore: now() });
    expect((await waitForRun(app, second.id)).output.skipped).toBe("这个群还有一条等本人确认的草稿：交回这一批");
    // Answered or dropped, the next message gets its first look again.
    await run(app.db, "update card_interactions set status = 'done' where id = 'ci_n_draft'");
    await route("om_n3", "UID 52 打不开 [answered]", "oc_listen3");
    const third = (await looks()).find((r) => r.id !== first.id && r.id !== second.id)!;
    await updateQueuedRun(app, third.id, { notBefore: now() });
    expect((await waitForRun(app, third.id)).output).toMatchObject({ outcome: "answered", delivered: { to: "ephemeral" } });
  }, 180_000);

  it("only looks that looked count against perDay; one that @s the owner looks past it", async () => {
    useClient();
    const chat = "oc_listen_cap";
    setOwnerInChatForTests(chat, true);
    const c = await saveContext(app, { userId: "owner", kind: "place", name: "值班群上限", chats: [chat], brief: { ...BRIEF, at: now(), confirmedAt: now() }, knobs: { reply: "draft", listen: "all", batchMinutes: 10, firstLook: true, firstTo: "ephemeral", perDay: 1 } });
    await route("om_cap1", "UID 61 打不开 [answered]", chat);
    const [first] = await looksIn(c.id);
    // The chat was answered meanwhile: the look steps aside, without a model, and that costs nothing of the day's.
    await run(app.db, "insert into lark_sent(message_id, chat_id, run_id, conversation_id, purpose, bot, at) values('om_sent_cap1', ?, null, ?, 'answer', 'main', ?)", chat, c.conversationId, now());
    await updateQueuedRun(app, first.id, { notBefore: now() });
    expect((await waitForRun(app, first.id)).output.skipped).toMatch(/已经有回复/);
    await run(app.db, "delete from lark_sent where message_id = 'om_sent_cap1'");
    await route("om_cap2", "UID 62 打不开 [answered]", chat);
    const second = (await looksIn(c.id)).find((r) => r.id !== first.id)!;
    await updateQueuedRun(app, second.id, { notBefore: now() });
    expect((await waitForRun(app, second.id)).output).toMatchObject({ outcome: "answered" });
    // That one looked: the day's one is used. A plain message gets none; one that @s the owner still does.
    await route("om_cap3", "UID 63 打不开", chat);
    expect(await looksIn(c.id)).toHaveLength(2);
    await routeWatchedMessages(app, chat, "值班群", [{ id: "om_cap4", time: String(Date.now()), sender: "小王", text: "@本人 UID 64 打不开", mentions: ["ou_owner"] }]);
    const third = (await looksIn(c.id)).find((r) => r.id !== first.id && r.id !== second.id)!;
    expect(third.input.messages).toMatchObject([{ id: "om_cap4" }]);
    await cancelRun(app, third.id);
  }, 120_000);

  it("a batch let go after a look waits for the next look queued on its later messages", async () => {
    useClient();
    const chat = "oc_listen_burst";
    setOwnerInChatForTests(chat, true);
    const c = await saveContext(app, { userId: "owner", kind: "place", name: "值班群连发", chats: [chat], brief: { ...BRIEF, at: now(), confirmedAt: now() }, knobs: { reply: "draft", listen: "all", batchMinutes: 10, firstLook: true, firstTo: "ephemeral" } });
    await route("om_burst1", "UID 71 打不开", chat);
    const [first] = await looksIn(c.id);
    // It is looking (not queued any more): what comes now waits for a look of its own.
    await run(app.db, "update runs set status = 'running' where id = ?", first.id);
    await route("om_burst2", "还有 UID 72 也不行", chat);
    const second = (await looksIn(c.id)).find((r) => r.id !== first.id)!;
    const batch = (await batchOf(c.conversationId!)).find((r) => r.status === "queued")!;
    await release(app, [{ id: batch.id, notBefore: now() }], first.input as unknown as FirstLookInput);
    const notBefore = async (id: string) => Date.parse((await one<{ not_before: string }>(app.db, "select not_before from runs where id = ?", id))!.not_before);
    expect(await notBefore(batch.id)).toBeGreaterThanOrEqual(await notBefore(second.id) + 10_000);
    // With no look waiting on its messages, it goes back to when it was due.
    await cancelRun(app, second.id);
    const was = new Date(Date.now() + 60_000).toISOString();
    await release(app, [{ id: batch.id, notBefore: was }], first.input as unknown as FirstLookInput);
    expect(await one(app.db, "select not_before from runs where id = ?", batch.id)).toMatchObject({ not_before: was });
    await run(app.db, "update runs set status = 'cancelled' where id in (?, ?)", first.id, batch.id);
  });

  it("a 关注 without it batches as before", async () => {
    const c = await saveContext(app, { userId: "owner", kind: "place", name: "普通群", chats: ["oc_plain"], brief: { ...BRIEF, at: now(), confirmedAt: now() }, knobs: { reply: "draft", listen: "all", batchMinutes: 10 } });
    await route("om_p1", "UID 41 打不开", "oc_plain");
    expect(await looksIn(c.id)).toHaveLength(0);
    expect(await batchOf((await getContext(app, c.id))!.conversationId!)).toHaveLength(1);
  });
});
