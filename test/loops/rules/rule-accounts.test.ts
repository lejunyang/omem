import { seqMap } from "../../../src/core/seq.ts";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import * as tools from "../../../src/agents/tools.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import * as gate from "../../../src/kernel/agent/commands/command-gate.ts";
import { ownSandboxEnv } from "../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { sandboxSupport, setSandboxSupportForTests } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { addGrant } from "../../../src/kernel/agent/sandbox/sandbox-grants.ts";
import { __testHandlers, createRun, getRun, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { setChatSettings } from "../../../src/kernel/agent/session/threads.ts";
import { runSubjects } from "../../../src/kernel/identity/run-subjects.ts";
import { queueRuleSupplement, runActions } from "../../../src/loops/rules/actions.ts";
import { dispatchRuleEvent } from "../../../src/loops/rules/engine.ts";
import { pollFastRules } from "../../../src/loops/rules/fast.ts";
import { checkProbe, runProbes, saveProbe, tryProbe } from "../../../src/loops/rules/probes/probes.ts";
import { decideScript, execScript, runScript } from "../../../src/loops/rules/script.ts";
import { saveRule } from "../../../src/loops/rules/store.ts";
import type { RuleEvent, RuleInput } from "../../../src/loops/rules/types.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const member = "writer";
const personal = personalSpaceId(member);
const shop = "shop";
const next = { type: "agent", spec: "assistant", task: "查退款说明", reply: "none" } as const;
const event = (id: string): RuleEvent => ({
  key: `lark:${id}`, kind: "message", at: new Date().toISOString(), via: "test",
  chat: { id: "oc_shop", name: "项目 A", kind: "group" }, sender: { name: "小林", id: "ou_writer", kind: "user" },
  message: { id, text: "退款什么时候到账", type: "text", mentionsOwner: true, mentionsBot: false },
});

afterEach(async () => {
  setLarkCliForTests(null);
  vi.unstubAllEnvs();
  setSandboxSupportForTests(undefined);
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  await createUser(app, { id: member, name: "小林" });
  await createSpace(app, { id: shop, name: "示例商城" });
  await setChatSettings(app, "lark", "oc_shop", { spaceId: shop });
  const save = (actions: RuleInput["actions"], waitMinutes = 0) => saveRule(app, {
    name: "查退款", description: "有人问退款时先核对说明", spaceId: shop, enabled: true,
    trigger: { event: "message", once: "event", waitMinutes, unless: [] },
    conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions,
  }, "user", "owner");
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  const jobs = async (kind: string) => seqMap(await all<{ id: string }>(app.db, "select id from runs where kind=?", kind), r => getRun(app, r.id));
  const stored = (job: Run) => one(app.db, "select user_id, space_id from runs where id=?", job.id);
  return { app, save, handle, jobs, stored };
}

it("等群里回应、延时接着做和等指定消息，都记规则的账号和空间", async () => {
  const { app, save, jobs, stored } = await setup();
  await save([next], 2);
  await save([{ type: "delay", minutes: 5 }, next]);
  await save([{ type: "wait-message", chatId: "oc_reply", minutes: 1, contains: "已退款" }, next]);
  await dispatchRuleEvent(app, event("om_shop"));
  const waiting = await jobs("rule-fire");
  expect(waiting).toHaveLength(3);
  expect(waiting.filter(r => r.input.wait)).toHaveLength(1);
  expect(waiting.filter(r => !r.input.actions)).toHaveLength(1);
  for (const job of waiting) {
    expect(await stored(job)).toEqual({ user_id: "owner", space_id: shop });
    expect(await runSubjects(app, job.id)).toMatchObject({ beneficiaryId: "owner", identityId: "owner" });
  }
});

it("延时恢复时先核对运行和空间，旧记录没有用户时还可以接着做", async () => {
  const { app, save, handle, jobs, stored } = await setup();
  await save([{ type: "delay", minutes: 1 }, next]);
  await dispatchRuleEvent(app, event("om_delay"));
  const [job] = await jobs("rule-fire");
  await run(app.db, "update runs set user_id=? where id=?", member, job.id);
  await expect(handle(job)).rejects.toThrow("主人");
  await run(app.db, "update runs set user_id=null, scope='[]' where id=?", job.id);
  await expect(handle(job)).rejects.toThrow("空间");
  expect(await jobs("agent")).toEqual([]);
  await run(app.db, "update runs set scope=null where id=?", job.id);
  await handle(job);
  const [action] = await jobs("agent");
  expect(await stored(action)).toEqual({ user_id: "owner", space_id: shop });
  expect(action.input.assistantScope).toMatchObject({ userId: "owner", spaces: [shop] });
});

it("等待期间规则换了空间，不把原来的消息带进新空间", async () => {
  const { app, save, jobs, handle } = await setup();
  const rule = await save([{ type: "delay", minutes: 1 }, next]);
  await dispatchRuleEvent(app, event("om_move"));
  const [job] = await jobs("rule-fire");
  await run(app.db, "update rules set space_id='personal' where id=?", rule.id);
  await expect(handle(job)).rejects.toThrow("规则的空间已变化");
  expect(await jobs("agent")).toHaveLength(0);
});

it("无权借用收件箱的临时规则不能等消息，旧等待也不能再读渠道", async () => {
  const { app, save, handle, jobs } = await setup();
  const rule = await save([{ type: "wait-message", chatId: "oc_reply", minutes: 1, contains: "已退款" }, next]);
  const e = event("om_wait");
  const temporary = { setBy: { userId: member, runId: null, agent: "助手" }, expiresAt: e.at, setAt: e.at, once: true, watch: "退款" };
  await expect(runActions(app, { ...rule, temporary }, e, "查退款")).rejects.toThrow("主人");
  expect(await jobs("rule-fire")).toHaveLength(0);
  await runActions(app, rule, e, "查退款");
  const [job] = await jobs("rule-fire");
  await run(app.db, "update runs set user_id=? where id=?", member, job.id);
  await expect(handle(job)).rejects.toThrow("主人");
});

it("旧唤醒不能借用本人账号搜索消息，同批其他规则仍然可以查", async () => {
  const { app } = await setup();
  const queries: string[] = [];
  setLarkCliForTests(async args => {
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_owner" } } } };
    if (args.includes("+messages-search")) queries.push(args[args.indexOf("--query") + 1]);
    return { data: { has_more: false, messages: [] } };
  });
  const fast = (word: string) => saveRule(app, {
    name: word, description: "查退款进度", enabled: true, trigger: { event: "message", fast: true },
    conditions: { field: "message.text", op: "contains", value: word }, judge: "code", actions: [next],
  }, "user", "owner");
  const old = await fast("到账");
  const temporary = { setBy: { userId: member, runId: null, agent: "助手" }, once: true, watch: "到账" };
  await run(app.db, "update rules set temporary=? where id=?", JSON.stringify(temporary), old.id);
  await fast("退款");
  await pollFastRules(app);
  expect(queries).toEqual(["退款", "退款"]);
});

it("同一规则排着其他账号或其他空间的任务时，既不合并消息，也不恢复旧会话", async () => {
  const { app, save, jobs, stored } = await setup();
  const rule = await save([next]);
  const fire = async (id: string) => getRun(app, (await runActions(app, rule, event(id), "查退款"))[0].runId!);
  const other = await fire("om_old");
  await run(app.db, "update runs set user_id=? where id=?", member, other.id);
  const wrongSpace = await fire("om_changed");
  await run(app.db, "update runs set space_id='personal' where id=?", wrongSpace.id);
  const current = await fire("om_new");
  expect(await jobs("agent")).toHaveLength(3);
  expect(await stored(current)).toEqual({ user_id: "owner", space_id: shop });
  expect(current.input.resumeFromRun).toBeUndefined();
  expect(current.input.triggers).toMatchObject([{ messageId: "om_new" }]);
  expect((await fire("om_new2")).id).toBe(current.id);
  expect((await getRun(app, current.id)).input.triggers).toHaveLength(2);
  await expect(() => queueRuleSupplement(app, other, [{ messageId: "om_more", topicId: null, at: event("om_more").at, summary: "补充" }])).rejects.toThrow("主人");
  expect((await getRun(app, other.id)).input.triggers).toHaveLength(1);
});

it("预查继承父运行的成员，命令检查也按该成员执行，不能借它进别人的空间", async () => {
  const { app, stored } = await setup();
  app.config.agents.ownSandbox.mode = "require";
  setSandboxSupportForTests({ ok: false, reason: "仅本人的脚本必须隔离" });
  const issue = vi.spyOn(tools, "issueToolToken");
  vi.spyOn(gate, "commandGateDir").mockReturnValue(app.home);
  await saveProbe(app, { name: "refund", description: "检查退款说明", runtime: "node", code: "console.log('ok')" }, "owner");
  const parent = await createRun(app, { kind: "first-look", userId: member, spaceId: personal, title: "关注" });
  const probe = (spaceId: string) => runProbes(app, { names: ["refund"], spaceId, parentId: parent.id, event: {}, texts: ["退款"] });
  const [result] = await probe(personal);
  expect(result).toMatchObject({ ok: true, output: "ok" });
  expect(await stored(await getRun(app, result.runId!))).toEqual({ user_id: member, space_id: personal });
  expect(issue).toHaveBeenCalledWith(expect.objectContaining({ runId: result.runId, userId: member, spaceId: personal }));
  issue.mockClear();
  const [blocked] = await probe("personal");
  expect(blocked.ok).toBe(false);
  expect(issue).not.toHaveBeenCalled();
});

it("脚本的事件只来自本轮显式输入，普通后端和代跑都不会接收", () => {
  const old = { OMEM_EVENT: "old", OMEM_WORKDIR: "old", OMEM_RULE: "old", OMEM_PROBE: "old", OMEM_ARGS: "old", OMEM_CAPTURES: "old" };
  expect(ownSandboxEnv(old, old, [])).toEqual({ TMPDIR: "/tmp" });
  expect(ownSandboxEnv(old, old, ["OMEM_RULE"], { OMEM_EVENT: "new", OMEM_RULE: "secret", OMEM_TOKEN: "extra", OMEM_OTHER: "extra" }))
    .toEqual({ TMPDIR: "/tmp", OMEM_EVENT: "new" });
});

it("只在本人强制隔离且选中实际运行种类时拦住无法隔离的脚本", async () => {
  const { app, save } = await setup();
  const wake = await createRun(app, { userId: "owner", kind: "wake", spaceId: "personal", title: "检查" });
  const sample = { name: "sample", description: "检查", runtime: "node" as const, code: "console.log('done')" };
  await saveProbe(app, sample, "owner");
  const check = () => checkProbe(app, "sample", {}, { runId: wake.id, spaceId: "personal" });
  setSandboxSupportForTests({ ok: false, reason: "没有隔离能力" });
  for (const mode of ["off", "prefer"] as const) {
    app.config.agents.ownSandbox.mode = mode;
    expect(await check()).toMatchObject({ ok: true, output: "done" });
  }
  app.config.agents.ownSandbox = { mode: "require", includeKinds: ["probe"], writable: [], hidden: [] };
  expect(await check()).toMatchObject({ ok: true });
  const [probe] = await runProbes(app, { names: ["sample"], spaceId: "personal", event: {}, texts: [] });
  expect(probe).toMatchObject({ ok: false, output: expect.stringContaining("没有隔离能力") });
  expect(await tryProbe(app, sample, {}, [])).toMatchObject({ ok: false, exitCode: null, stderr: expect.stringContaining("没有隔离能力") });
  app.config.agents.ownSandbox.includeKinds = ["wake"];
  expect(await check()).toMatchObject({ ok: false, error: expect.stringContaining("没有隔离能力") });
  app.config.agents.ownSandbox.excludeKinds = ["wake"];
  expect(await check()).toMatchObject({ ok: true });
  app.config.agents.ownSandbox.includeKinds = [];
  const rule = await save([{ type: "script", runtime: "node", code: sample.code, timeoutSec: 10, approval: { by: "none" } }]);
  const [queued] = await runActions(app, rule, event("om_block"), "检查");
  await expect(runScript(app, await getRun(app, queued.runId!))).rejects.toThrow("没有隔离能力");
  vi.stubEnv("PATH", app.home);
  expect(await tryProbe(app, { ...sample, runtime: "python" }, {}, []))
    .toMatchObject({ ok: false, exitCode: null, stderr: expect.stringContaining("找不到") });
  expect(readdirSync(app.runsDir).filter(x => x.startsWith(".script-"))).toEqual([]);
});

it.skipIf(!sandboxSupport().ok)("强制隔离本人脚本和预查，保留输入和命令检查，只写本轮临时目录", async () => {
  const home = mkdtempSync("/var/tmp/omem-script-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("CODEX_HOME", join(home, ".codex"));
  vi.stubEnv("OMEM_ARGS", "old");
  vi.stubEnv("SERVICE_KEY", "private");
  const { app, save } = await setup();
  app.baseUrl = "http://127.0.0.1:1";
  const issue = vi.spyOn(tools, "issueToolToken");
  const extra = join(home, "extra");
  for (const name of [".ssh", ".codex", ".declared", ".custom", "extra", "granted"]) {
    mkdirSync(join(home, name));
    writeFileSync(join(home, name, "marker"), "private");
  }
  app.config.agents.ownSandbox = { mode: "require", writable: [extra], hidden: [], loginPaths: ["~/.custom"] };
  app.config.security.protectedCommands = [{ name: "sample-account", state: [".declared"], loginEnv: [] }];
  try {
    await addGrant(app, "owner", { home, path: join(home, "granted"), scopeKind: "all", access: "rw" });
    const code = `
      import { readFileSync, writeFileSync, existsSync } from "node:fs";
      const e = process.env;
      if (readFileSync(0,"utf8") !== e.OMEM_EVENT || process.argv.length !== 2 || process.cwd() !== e.OMEM_WORKDIR) throw Error("input");
      if ([e.SERVICE_KEY,e.OMEM_RUN_DIR,e.OMEM_ARTIFACTS,e.GIT_ASKPASS,e.OMEM_ARGS,e.OMEM_PROBE].some(Boolean)) throw Error("unexpected env");
      if ([".ssh",".codex",".declared",".custom"].some(d=>existsSync(e.HOME+"/"+d+"/marker")) || existsSync(${JSON.stringify(join(app.home, "omem.db"))})) throw Error("private");
      writeFileSync("temp","ok");
      for (const d of ["extra","granted"]) try { writeFileSync(e.HOME+"/"+d+"/output","not persistent"); } catch {}
      console.log(e.OMEM_RULE, JSON.parse(e.OMEM_EVENT).message.id, !!e.OMEM_COMMAND_GATE, !!e.OMEM_TOKEN);
    `;
    const rule = await save([{ type: "script", runtime: "node", code, timeoutSec: 10, approval: { by: "none" } }]);
    const [queued] = await runActions(app, rule, event("om_sample"), "检查");
    const job = await getRun(app, queued.runId!);
    const result = await runScript(app, job);
    expect(result).toMatchObject({ exitCode: 0, stdout: "查退款 om_sample true true\n" });
    const [ctx] = issue.mock.calls.at(-1)!;
    expect(ctx).toMatchObject({ userId: "owner", runId: job.id, spaces: [], tools: new Set(), spaceId: shop });
    expect(ctx.commandSandbox?.own?.plan.rw).toHaveLength(1);
    expect(ctx.commandSandbox?.own?.grants).toEqual([]);
    expect(ctx.commandSandbox?.own?.dataView).toBeUndefined();
    expect(existsSync(ctx.commandSandbox!.own!.plan.rw[0])).toBe(false);
    expect(existsSync(join(extra, "output"))).toBe(false);
    expect(existsSync(join(home, "granted", "output"))).toBe(false);
    expect(await tools.toolContextForToken(app, issue.mock.results.at(-1)!.value)).toBeNull();

    await saveProbe(app, { name: "example", description: "检查", runtime: "bash", match: "case (?<id>[0-9]+)",
      code: 'read -r input || true; test "$input" = "$OMEM_EVENT" && echo "$OMEM_PROBE $OMEM_CAPTURES $OMEM_ARGS"' }, "owner");
    const [probe] = await runProbes(app, { names: ["example"], spaceId: "personal", event: { args: { value: "a $b" } }, texts: ["case 17"] });
    expect(probe).toMatchObject({ ok: true, output: 'example {"0":"case 17","1":"17","id":"17"} {"value":"a $b"}' });
    const inputs = { runId: job.id, spaceId: shop, runtime: "node" as const, stdin: "", env: {}, timeoutSec: 4 };
    expect(await execScript(app, { ...inputs, code: 'process.stdout.write("abcde");process.exitCode=3', outputLimit: 3 }))
      .toMatchObject({ code: 3, stdout: "cde", timedOut: false });
    expect(await execScript(app, { ...inputs, code: "setTimeout(()=>{},20000)", timeoutSec: 0.2 })).toMatchObject({ timedOut: true });
    const controller = new AbortController();
    const calls = issue.mock.calls.length;
    const pending = execScript(app, { ...inputs, signal: controller.signal, code: "setTimeout(()=>{},20000)" });
    await vi.waitFor(() => expect(issue.mock.calls.length).toBeGreaterThan(calls), { timeout: 5000 });
    controller.abort();
    expect(await pending).toMatchObject({ code: null, timedOut: false });
    expect(await tools.toolContextForToken(app, issue.mock.results.at(-1)!.value)).toBeNull();
    expect(readdirSync(app.runsDir).filter(x => x.startsWith(".script-"))).toEqual([]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("规则脚本归规则账号，审批和执行都拒绝换过账号的旧任务", async () => {
  const { app, save, stored } = await setup();
  const rule = await save([{ type: "script", runtime: "node", code: "console.log('ok')", timeoutSec: 10, approval: { by: "none" } }]);
  const [queued] = await runActions(app, rule, event("om_script"), "查退款");
  const job = await getRun(app, queued.runId!);
  expect(await stored(job)).toEqual({ user_id: "owner", space_id: shop });
  await run(app.db, "update runs set user_id=? where id=?", member, job.id);
  await expect(() => decideScript(app, { runId: job.id }, true, "ou_writer")).rejects.toThrow("主人");
  await expect(runScript(app, job)).rejects.toThrow("主人");
});
