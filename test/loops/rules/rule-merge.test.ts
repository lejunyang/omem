import { seqEvery } from "../../../src/core/seq.ts";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { __testHandlers, addRunEvent, flushRunText, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { takeSteering, triggerNote } from "../../../src/loops/chat/steer.ts";
import { all, run, dbLater } from "../../../src/core/db.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { queueRuleSupplement } from "../../../src/loops/rules/actions.ts";
import { dispatchRuleEvent } from "../../../src/loops/rules/engine.ts";
import { listFirings, saveRule } from "../../../src/loops/rules/store.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { testApp } from "../../helpers.ts";
import { recoverSessionCleanup } from "../../../src/kernel/agent/session/session-cleanup.ts";
import { larkChannelInstance } from "../../../src/adapters/channels/lark/channel/instance.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { saveProbe } from "../../../src/loops/rules/probes/probes.ts";
import { hostAccount } from "../../../src/kernel/identity/space-jobs.ts";

const lark: (() => void)[] = [];
afterEach(() => { for (const stop of lark.splice(0)) stop(); });

const alert = (id: string, text: string, chat = "oc_alerts"): RuleEvent => ({
  key: `lark:${id}`,
  kind: "message",
  at: new Date().toISOString(),
  chat: { id: chat, name: "项目 A 报警群", kind: "group" },
  sender: { name: "监控机器人", email: "", kind: "bot" },
  message: { id, text, type: "interactive", mentionsOwner: false, mentionsBot: false, topicId: null, cardTitle: "P1 报警" },
  via: "test",
});

async function setup(merge?: boolean, mergeReply?: "combined" | "separate") {
  const app = await testApp();
  saveAgentSpec(app, { name: "alert-analyst", description: "分析报警", prompt: "分析报警。" }, "user");
  setLarkClient({ im: { message: { reply: async () => ({ code: 0, data: { message_id: "om_r" } }) } } });
  // The main bot's channel instance, as startLarkBot registers it: a rule's answer replies through it.
  lark.push(registerChannel(app, larkChannelInstance(app, "main")));
  const rule = await saveRule(app, {
    name: "报警分析",
    description: "报警卡片开话题分析，直接回复",
    enabled: true,
    conditions: { field: "message.type", op: "equals", value: "interactive" },
    judge: "code",
    actions: [{ type: "agent", spec: "alert-analyst", task: "核对本条来源的接手状态", ownTopic: true, reply: "auto", ...(merge === undefined ? {} : { merge }), ...(mergeReply ? { mergeReply } : {}) }],
  });
  const agentRuns = () => all<{ id: string; status: string; lane: string | null; input: string }>(app.db, "select id, status, lane, input from runs where kind = 'agent' order by created_at, rowid");
  return { app, rule, agentRuns };
}

it.each(["combined", "separate"] as const)("keeps each probe with its own queued message (%s)", async mode => {
  const { app, rule, agentRuns } = await setup(true, mode);
  try {
    const { userId } = await hostAccount(app);
    await saveProbe(app, { name: "检查编号", description: "按编号查状态", runtime: "node",
      match: "编号(?<id>[0-9]+)", code: 'console.log("核对结果-" + JSON.parse(process.env.OMEM_CAPTURES).id)' }, userId);
    await saveRule(app, { ...rule, temporary: undefined, actions: [{ type: "probe", name: "检查编号" }, ...rule.actions] });
    await dispatchRuleEvent(app, alert("om_busy", "先处理上一批"));
    const [first] = await agentRuns();
    await run(app.db, "update runs set status = 'running' where id = ?", first.id);
    for (const [id, text] of [["om_a", "编号11"], ["om_b", "编号22"], ["om_c", "普通消息"]])
      await dispatchRuleEvent(app, alert(id, text));
    const runs = await agentRuns();
    expect(runs).toHaveLength(2);
    const input = JSON.parse(runs[1].input);
    expect(input.task).toContain("核对结果-11");
    expect(input.task).not.toContain("核对结果-22");
    const note = mode === "combined" ? await takeSteering(app, first.id)
      : triggerNote(input.triggers.slice(1), 0, true, "排队期间", true);
    expect(note).toMatch(/om_b[\s\S]*核对结果-22[\s\S]*om_c/);
    expect(note?.split("核对结果-22")).toHaveLength(2);
    if (mode === "combined") expect(note).toMatch(/om_a[\s\S]*核对结果-11[\s\S]*om_b/);
    else expect(note).not.toContain("核对结果-11");
  } finally {
    setLarkClient(null);
    app.db.close();
  }
});

it.each([false, true])("keeps the summary of older queued triggers without material (separate=%s)", separate => {
  const note = triggerNote([{ messageId: "om_old", topicId: "omt_old", at: "2026-11-29T12:00:00Z", summary: "旧排队记录的材料" }], 0, true, "排队期间", separate);
  expect(note).toContain("旧排队记录的材料");
  expect(note).toContain("om_old");
  expect(note).toContain("omt_old");
});

it("joins triggers that come while the rule's run for that chat is in progress", async () => {
  const { app, rule, agentRuns } = await setup();
  try {
    await dispatchRuleEvent(app, alert("om_1", "CPU 使用率超过 90%"));
    const [first] = await agentRuns();
    expect(first.lane).toBe(`rule:${rule.id}:oc_alerts`);
    await run(app.db, "update runs set status = 'running' where id = ?", first.id);
    // A burst while it works: one waiting run collects them all.
    await dispatchRuleEvent(app, alert("om_2", "CPU 使用率超过 95%"));
    await dispatchRuleEvent(app, alert("om_3", "接口超时率 12%"));
    const runs = await agentRuns();
    expect(runs).toHaveLength(2);
    const waiting = await getRun(app, runs[1].id);
    expect(waiting.status).toBe("queued");
    expect(waiting.input.resumeFromRun).toBe(first.id);
    expect((waiting.input.triggers as { messageId: string }[]).map((t) => t.messageId)).toEqual(["om_2", "om_3"]);
    expect((await listFirings(app, rule.id)).map((f) => f.results[0].detail).find((d) => d.includes("并入"))).toBeTruthy();
    // Another chat is another investigation.
    await dispatchRuleEvent(app, alert("om_9", "磁盘满", "oc_other"));
    expect(await agentRuns()).toHaveLength(3);

    // The running one takes them at its next tool call; the waiting run is dropped.
    const note = (await takeSteering(app, first.id))!;
    expect(note).toContain("又触发了 2 次");
    expect(note).toContain("om_2");
    expect(note).toContain("om_3");
    expect(note).toContain("reply_to");
    expect((await getRun(app, waiting.id)).status).toBe("cancelled");
    expect((await getRun(app, first.id)).output.joinedTriggers).toBe(2);
    expect(await takeSteering(app, first.id)).toBeNull();
    // A trigger after that starts a new waiting run, since the first is still at work.
    await dispatchRuleEvent(app, alert("om_4", "CPU 恢复"));
    expect((await agentRuns()).filter((r) => r.status === "queued" && r.lane === first.lane)).toHaveLength(1);
  } finally {
    setLarkClient(null);
    app.db.close();
  }
});

it("runs what joined after the run ended in that run's agent session, with every trigger in its task", async () => {
  const { app, agentRuns } = await setup();
  const deleted = join(app.home, "deleted.txt");
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo", FAKE_DELETE_LOG: deleted } })];
  const server = await startServer(app, { port: 0, quiet: true });
  const exec = async (id: string) => {
    const out = (await __testHandlers.get("agent")!({ app, run: await getRun(app, id), signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)), output: (data) => setRunOutput(app, id, data) })) as Record<string, unknown>;
    await setRunOutput(app, id, out);
    await flushRunText(app, id);
    await run(app.db, "update runs set status = 'done' where id = ?", id);
    return JSON.parse(String(out.answer)) as { session: string; resumed: boolean; prompt: string };
  };
  try {
    await dispatchRuleEvent(app, alert("om_1", "CPU 使用率超过 90%"));
    const first = (await agentRuns())[0];
    await run(app.db, "update runs set status = 'running' where id = ?", first.id);
    await dispatchRuleEvent(app, alert("om_2", "CPU 使用率超过 95%"));
    await dispatchRuleEvent(app, alert("om_3", "接口超时率 12%"));
    // The first ends without another tool call, so nothing was handed to it: the waiting run goes next.
    const a = await exec(first.id);
    await recoverSessionCleanup(app, () => {});
    expect(existsSync(deleted)).toBe(false);
    const waiting = (await agentRuns()).find((r) => r.status === "queued")!;
    const b = await exec(waiting.id);
    expect(b.session).toBe(a.session);
    expect(b.resumed).toBe(true);
    expect(b.prompt).toContain("om_2");
    expect(b.prompt).toContain("上一轮处理期间同一条规则又触发了 1 次");
    expect(b.prompt).toContain("om_3");
    await recoverSessionCleanup(app, () => {});
    expect(readFileSync(deleted, "utf8").trim()).toBe(a.session);
    expect(await all(app.db, "select session_id from session_cleanup")).toEqual([]);
  } finally {
    await server.close();
    setLarkClient(null);
    app.db.close();
  }
}, 60000);

it("starts every trigger on its own when the rule does not merge", async () => {
  const { app, agentRuns } = await setup(false);
  try {
    await dispatchRuleEvent(app, alert("om_1", "CPU 使用率超过 90%"));
    await run(app.db, "update runs set status = 'running' where id = ?", (await agentRuns())[0].id);
    await dispatchRuleEvent(app, alert("om_2", "CPU 使用率超过 95%"));
    const runs = await agentRuns();
    expect(runs).toHaveLength(2);
    // No lane: they also run side by side, as before.
    expect(runs.map((r) => r.lane)).toEqual([null, null]);
    expect(await takeSteering(app, runs[0].id)).toBeNull();
  } finally {
    setLarkClient(null);
    app.db.close();
  }
});

it("queues separate replies in one agent session; a wave waits together in the next run, each trigger still answered on its own", async () => {
  const { app, rule, agentRuns } = await setup(true, "separate");
  const deleted = join(app.home, "deleted.txt");
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo", FAKE_DELETE_LOG: deleted } })];
  const replies: { messageId: string; inThread: boolean }[] = [];
  setLarkClient({ im: { message: { reply: async (p: { path: { message_id: string }; data: { reply_in_thread?: boolean } }) => {
    replies.push({ messageId: p.path.message_id, inThread: !!p.data.reply_in_thread });
    return { code: 0, data: { message_id: `om_reply_${replies.length}` } };
  } } } });
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    await dispatchRuleEvent(app, alert("om_1", "CPU 使用率超过 90%"));
    const first = (await agentRuns())[0];
    await run(app.db, "update runs set status = 'running' where id = ?", first.id);
    // Include a source longer than combined-mode summaries and a trigger in an existing topic.
    const second = alert("om_2", `${"详细材料".repeat(200)}独立核对标记`);
    second.message!.topicId = "omt_second";
    await dispatchRuleEvent(app, second);
    await saveRule(app, { ...rule, temporary: rule.temporary ?? undefined, actions: rule.actions.map((a) => a.type === "agent" ? { ...a, ownTopic: false } : a) });
    await dispatchRuleEvent(app, alert("om_3", "接口超时率 12%"));
    const runs = await agentRuns();
    // The third came while the second was still waiting: it joins it instead of queuing one more.
    expect(runs).toHaveLength(2);
    expect(new Set(runs.map((r) => r.lane)).size).toBe(1);
    expect((await getRun(app, runs[1].id)).input.resumeFromRun).toBe(first.id);
    expect(((await getRun(app, runs[1].id)).input.triggers as { messageId: string }[]).map((t) => t.messageId)).toEqual(["om_2", "om_3"]);
    expect(await takeSteering(app, first.id)).toBeNull();
    expect(await seqEvery(runs.slice(1), async (r) => (await getRun(app, r.id)).status === "queued")).toBe(true);
    let session: string | undefined;
    for (const [i, r] of runs.entries()) {
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      expect(await takeSteering(app, r.id)).toBeNull();
      const out = await __testHandlers.get("agent")!({ app, run: await getRun(app, r.id), signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, r.id, type, data)), output: (data) => setRunOutput(app, r.id, data) }) as Record<string, unknown>;
      await setRunOutput(app, r.id, out);
      await flushRunText(app, r.id);
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      const result = JSON.parse(String(out.answer)) as { session: string; resumed: boolean; prompt: string };
      if (session) expect(result.session).toBe(session);
      session = result.session;
      expect(result.resumed).toBe(i > 0);
      expect(result.prompt).toContain("核对本条来源的接手状态");
      expect(result.prompt).toContain("每次触发分别处理");
      expect(result.prompt).not.toContain("上一轮处理期间同一条规则又触发");
      if (i === 1) {
        expect(result.prompt).toContain("独立核对标记");
        expect(result.prompt).toContain("排队期间同一条规则又触发了 1 次，这一轮一起处理");
        expect(result.prompt).toContain("om_3");
      }
      await recoverSessionCleanup(app, () => {});
      if (i < runs.length - 1) expect(existsSync(deleted)).toBe(false);
    }
    expect(readFileSync(deleted, "utf8").trim()).toBe(session);
    expect(await all(app.db, "select session_id from session_cleanup")).toEqual([]);
    // The run's own answer goes under its first trigger; the others it answers with lark_send.
    expect(replies).toEqual([{ messageId: "om_1", inThread: true }, { messageId: "om_2", inThread: true }]);
  } finally {
    await server.close();
    setLarkClient(null);
    app.db.close();
  }
}, 60000);

it("separate replies: what someone adds in the running trigger's topic joins that run, apart from the wave waiting behind it", async () => {
  const { app, agentRuns } = await setup(true, "separate");
  try {
    await dispatchRuleEvent(app, alert("om_1", "CPU 使用率超过 90%"));
    const first = await getRun(app, (await agentRuns())[0].id);
    await run(app.db, "update runs set status = 'running' where id = ?", first.id);
    await dispatchRuleEvent(app, alert("om_2", "接口超时率 12%"));
    const wave = (await agentRuns())[1].id;
    const front = (n: number) => [{ messageId: `om_add_${n}`, topicId: "omt_1", at: new Date().toISOString(), summary: `补充 ${n}`,
      front: { messageId: `msg:add-${n}`, targetRunId: first.id, sender: "owner", instruction: "照做" } }];
    const added = (await queueRuleSupplement(app, first, front(1)))!;
    expect(await queueRuleSupplement(app, first, front(2))).toBe(added);
    expect(added).not.toBe(wave);
    // A new trigger still waits with the wave, never with the additions.
    await dispatchRuleEvent(app, alert("om_3", "磁盘满"));
    const triggers = async (id: string) => ((await getRun(app, id)).input.triggers as { messageId: string }[]).map(t => t.messageId);
    expect([await triggers(wave), await triggers(added)]).toEqual([["om_2", "om_3"], ["om_add_1", "om_add_2"]]);
    const note = (await takeSteering(app, first.id))!;
    expect(note).toContain("补充了 2 条");
    expect(note).toContain("不是新的触发");
    expect(note).not.toContain("接口超时率");
    expect(await getRun(app, added)).toMatchObject({ status: "cancelled", output: { steeredInto: first.id } });
    expect((await getRun(app, wave)).status).toBe("queued");
    expect(await takeSteering(app, first.id)).toBeNull();
  } finally {
    setLarkClient(null);
    app.db.close();
  }
});

it("retires a restarted rule run's replaced session and cleans the last one when the batch ends", async () => {
  const { app, agentRuns } = await setup(true, "separate");
  const deleted = join(app.home, "deleted.txt");
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo", FAKE_DELETE_LOG: deleted } })];
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    await dispatchRuleEvent(app, alert("om_1", "检查任务状态"));
    const [r] = await agentRuns();
    const exec = async () => {
      await run(app.db, "update runs set status='running' where id=?", r.id);
      const out = await __testHandlers.get("agent")!({ app, run: await getRun(app, r.id), signal: new AbortController().signal, event: (type, data) => dbLater(() => addRunEvent(app, r.id, type, data)), output: data => setRunOutput(app, r.id, data) }) as Record<string, unknown>;
      await setRunOutput(app, r.id, out);
      return String(out.sessionId);
    };
    const old = await exec();
    // The restart cut the first turn off before its stage was saved (stage-results.ts): the run starts that turn again.
    await setRunOutput(app, r.id, { stageResults: {} });
    const next = await exec();
    expect(next).not.toBe(old);
    expect(readFileSync(deleted, "utf8").trim().split("\n")).toEqual([old]);
    await run(app.db, "update runs set status='done' where id=?", r.id);
    await recoverSessionCleanup(app, () => {});
    expect(readFileSync(deleted, "utf8").trim().split("\n")).toEqual([old, next]);
    expect(await all(app.db, "select session_id from session_cleanup")).toEqual([]);
  } finally {
    await server.close();
    setLarkClient(null);
    app.db.close();
  }
}, 60000);

it("does not take a separately queued trigger into an older combined turn", async () => {
  const { app, rule, agentRuns } = await setup();
  try {
    await dispatchRuleEvent(app, alert("om_1", "CPU 使用率超过 90%"));
    const first = (await agentRuns())[0];
    await run(app.db, "update runs set status = 'running' where id = ?", first.id);
    await saveRule(app, { ...rule, temporary: rule.temporary ?? undefined, actions: rule.actions.map((a) => a.type === "agent" ? { ...a, mergeReply: "separate" } : a) });
    await dispatchRuleEvent(app, alert("om_2", "接口超时率 12%"));
    expect(await takeSteering(app, first.id)).toBeNull();
    expect((await getRun(app, (await agentRuns())[1].id)).status).toBe("queued");
  } finally {
    setLarkClient(null);
    app.db.close();
  }
});
