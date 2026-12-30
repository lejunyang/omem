import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { one, run } from "../../../src/core/db.ts";
import { OWNER, createUser } from "../../../src/core/users.ts";
import { __testHandlers, cancelRun, createRun, getRun, listRuns, queueReason, ResumeRunAt, startWorker, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { describeOutput, outputCondition, outputHolds, type OutputCondition } from "../../../src/kernel/runs/script-watch.ts";
import { decideProposal, deleteProbe, getProbe, saveProbe, tryProbeOnce } from "../../../src/loops/rules/probes/probes.ts";
import { egressSupport, setSandboxSupportForTests } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { cancelWake, pendingWakes } from "../../../src/loops/supervise/wakes.ts";
import { testApp } from "../../helpers.ts";

const holds = (c: OutputCondition, out: string, base?: string) => outputHolds(outputCondition.parse(c), out, base);

describe("conditions on a script's output", () => {
  it("reads text, JSON values and changes, and combines them", () => {
    const out = JSON.stringify({ errors: 12, status: "degraded", ok: false, items: [{ state: "open" }] });
    expect(holds({ field: "json.errors", op: "gte", value: "10" }, out)).toBe(true);
    expect(holds({ field: "json.errors", op: "gte", value: 20 } as never, out)).toBe(false);
    expect(holds({ field: "json.items.0.state", op: "equals", value: "open" }, out)).toBe(true);
    expect(holds({ field: "json.ok", op: "is", value: false }, out)).toBe(true);
    expect(holds({ not: { field: "text", op: "contains", value: "发布完成" } }, "还在发布")).toBe(true);
    expect(holds({ all: [{ field: "json.errors", op: "gte", value: "10" }, { field: "json.status", op: "equals", value: "ok" }] }, out)).toBe(false);
    expect(holds({ field: "changed", op: "is", value: true }, "a", "a")).toBe(false);
    expect(holds({ field: "changed", op: "is", value: true }, "b", "a")).toBe(true);
    // Only the named value counts: a time stamp next to it does not.
    expect(holds({ field: "changed.status", op: "is", value: true }, '{"at":2,"status":"ok"}', '{"at":1,"status":"ok"}')).toBe(false);
    expect(holds({ field: "changed.status", op: "is", value: true }, '{"at":2,"status":"bad"}', '{"at":1,"status":"ok"}')).toBe(true);
  });

  it("does not know, instead of saying no or 0, when the value is missing", () => {
    expect(holds({ field: "json.errors", op: "lte", value: "0" }, "{}")).toBeUndefined();
    expect(holds({ not: { field: "json.errors", op: "gte", value: "1" } }, "{}")).toBeUndefined();
    expect(holds({ field: "json.errors", op: "gte", value: "1" }, "not json")).toBeUndefined();
    expect(holds({ field: "json.errors", op: "gte", value: "1" }, '{"errors":null}')).toBeUndefined();
  });

  it("refuses fields it does not know and says a condition in words", () => {
    expect(outputCondition.safeParse({ field: "stdout", op: "contains", value: "x" }).success).toBe(false);
    expect(describeOutput({ all: [{ field: "json.errors", op: "gte", value: "10" }, { not: { field: "text", op: "contains", value: "正常" } }] })).toBe("errors 至少 10，并且 输出里没有「正常」");
  });
});

it.skipIf(!egressSupport().ok || !existsSync("/usr/bin/python3"))("临时观测在链接 HOME 下使用版本管理器选中的 Python，读不到凭据", async ({ onTestFinished }) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "watch-runtime-")));
  const home = join(root, "home"), alias = join(root, "alias");
  for (const dir of ["shims", "runtime/bin", "runtime/lib", ".omem/secrets"]) mkdirSync(join(home, dir), { recursive: true });
  symlinkSync(home, alias);
  vi.stubEnv("HOME", alias);
  vi.stubEnv("PATH", join(alias, "shims") + ":" + process.env.PATH);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const app = await testApp(join(alias, ".omem"));
  onTestFinished(() => app.db.close());
  writeFileSync(join(app.home, "secrets", "fixture"), "private");
  writeFileSync(join(home, "manager"), '#!/bin/sh\n[ "$*" = "which python3" ] && echo "$HOME/runtime/bin/python3"\n', { mode: 0o755 });
  symlinkSync(join(home, "manager"), join(home, "shims", "python3"));
  writeFileSync(join(home, "runtime/lib/marker"), "ready");
  writeFileSync(join(home, "runtime/bin/python3"), '#!/bin/sh\nexport MARKER="$HOME/runtime/lib/marker"\nexec /usr/bin/python3 "$@"\n', { mode: 0o755 });
  const code = [
    "import os, pathlib, subprocess",
    "home = pathlib.Path.home()",
    "for base in (home, home.resolve()):",
    "    assert not os.access(base / '.omem/secrets', os.R_OK)",
    "    assert not os.access(base / '.omem/secrets/fixture', os.R_OK)",
    "marker = os.environ['MARKER']",
    "assert not os.access(marker, os.W_OK)",
    "print(subprocess.check_output(['cat', marker], text=True))",
  ].join("\n");
  const trial = await tryProbeOnce(app, "临时:检查", {}, { spaceId: "personal", userId: "owner", parentId: null, title: "临时观测" },
    { name: "检查", runtime: "python", code, timeout_sec: 15 });
  expect(trial, trial.error).toMatchObject({ ok: true, output: "ready" });
});

describe("a wake that waits on a script", () => {
  let app: Awaited<ReturnType<typeof testApp>>, thread: Awaited<ReturnType<typeof createThread>>, ctx: NonNullable<Awaited<ReturnType<typeof toolContextForToken>>>, file: string;
  /** What the script prints next. “!” makes it fail. */
  const prints = (text: string) => writeFileSync(file, text);
  const CODE = `import fs from "node:fs";const e=JSON.parse(fs.readFileSync(0,"utf8"));const t=fs.readFileSync(e.args.file,"utf8");if(t==="!"){console.error("连不上");process.exit(2)}fs.appendFileSync(e.args.file+".log","x");console.log(t)`;
  const checked = () => existsSync(`${file}.log`) ? readFileSync(`${file}.log`, "utf8").length : 0;
  const tick = async (id: string) => __testHandlers.get("wake")!({ app, run: await getRun(app, id), signal: new AbortController().signal } as never) as Promise<{ summary: string; runId?: string }>;
  const quietTick = async (id: string) => {
    const e = await tick(id).then((r) => new Error(`woke: ${r.summary}`), (e) => e);
    expect(e, e?.message).toBeInstanceOf(ResumeRunAt);
    return e as ResumeRunAt;
  };
  const set = (on: Record<string, unknown>, note = "错误多了就查原因") =>
    callTool(ctx, "wake", { note, on_script: { script: "错误数", args: { file }, when: { field: "json.errors", op: "gte", value: "10" }, ...on } });
  const idOf = (text: string) => /已设唤醒 (\S+)：/.exec(text)![1];

  beforeEach(async () => {
    app = await testApp();
    file = join(mkdtempSync(join(tmpdir(), "omem-script-wake-")), "out.txt");
    thread = await createThread(app, { spaceId: "personal", channel: "web", userId: OWNER });
    await run(app.db, "insert into runs(id,kind,space_id,status,title,input,user_id,created_at) values(?,?,?,?,?,?,?,?)", "r_setter", "ask", "personal", "running", "t", JSON.stringify({ conversationId: thread.id }), OWNER, new Date().toISOString());
    ctx = (await toolContextForToken(app, issueToolToken({ userId: OWNER, runId: "r_setter", spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
    await saveProbe(app, { name: "错误数", description: "查一个服务的错误数，参数 file", runtime: "node", code: CODE }, OWNER);
  });
  afterEach(() => new Promise<void>((r) => setImmediate(r)));

  it("没有隔离时临时脚本试跑失败，不落到宿主执行", async () => {
    const temporary = { name: "临时检查", runtime: "node", code: 'console.log(42)' };
    setSandboxSupportForTests({ ok: false, reason: "测试不支持隔离" });
    try {
      const r = await callTool(ctx, "wake", { note: "查看变化", on_script: { temporary, when: { field: "text", op: "contains", value: "42" } } });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("沙箱");
      expect(await pendingWakes(app)).toEqual([]);
    } finally {
      setSandboxSupportForTests(undefined);
    }
  });

  it.skipIf(!egressSupport().ok)("临时脚本经工具和沙箱实跑，试跑加定时一共连续两次才交给原会话", async () => {
    const temporary = { name: "错误数", runtime: "node", code: 'console.log(JSON.stringify({errors: JSON.parse(process.env.OMEM_ARGS).value}))' };
    const r = await callTool(ctx, "wake", { note: "核对原因", on_script: { temporary, args: { value: 42 },
      when: { field: "json.errors", op: "gte", value: 10 }, times: 2 } });
    expect(r.isError, r.text).toBe(false);
    expect(await threadMessages(app, thread.id)).toEqual([]);
    const fired = await tick(idOf(r.text));
    expect(fired.runId, fired.summary).toBeTruthy();
    expect(await threadMessages(app, thread.id)).toMatchObject([{ text: expect.stringContaining('{"errors":42}') }]);
    expect((await getProbe(app, "错误数"))?.code).toBe(CODE);
    expect(await getProbe(app, "临时:错误数")).toBeNull();
  });

  it("checks in one run without an agent, and wakes with the output once the condition holds", async () => {
    prints('{"errors":1}');
    const r = await set({ every: "5m" });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("errors 至少 10");
    expect(r.text).toContain('{"errors":1}');
    const id = idOf(r.text);
    expect(checked()).toBe(1);
    const before = (await listRuns(app, {})).length;
    const next = await quietTick(id);
    expect(Date.parse(next.at) - Date.now()).toBeGreaterThan(4 * 60_000);
    await quietTick(id);
    expect((await listRuns(app, {})).length).toBe(before);
    expect(await threadMessages(app, thread.id)).toHaveLength(0);
    expect(await queueReason(app, await getRun(app, id))).toContain("再查一次");
    const [w] = await pendingWakes(app, { conversationId: thread.id });
    expect(w).toMatchObject({ id, kind: "script", script: { name: "错误数", every: "每 5 分钟", checks: 3, condition: "errors 至少 10" } });
    expect(w.script!.recent[0]).toMatchObject({ ok: true, met: false, text: '{"errors":1}' });

    prints('{"errors":31}');
    const fired = await tick(id);
    expect(await getRun(app, fired.runId!)).toMatchObject({ kind: "ask", input: { conversationId: thread.id, wake: true } });
    const [note] = await threadMessages(app, thread.id);
    expect(note.text).toContain("错误多了就查原因");
    expect(note.text).toContain("errors 至少 10");
    expect(note.text).toContain('```text\n{"errors":31}\n```');
    expect(note.text).toContain("查了 4 次");
  }, 60_000);

  it("wants several checks in a row when asked, and starts over after one that does not hold", async () => {
    prints('{"errors":50}');
    const id = idOf((await set({ times: 3 })).text);
    await quietTick(id);
    prints('{"errors":0}');
    await quietTick(id);
    prints('{"errors":50}');
    await quietTick(id);
    await quietTick(id);
    expect((await tick(id)).summary).toContain("连续 3 次");
  }, 60_000);

  it("wakes after three checks that say nothing, whether the script fails or a value is missing", async () => {
    prints('{"errors":1}');
    const id = idOf((await set({})).text);
    prints("!");
    await quietTick(id);
    prints("{}");
    await quietTick(id);
    // A check that works in between starts the count again.
    prints('{"errors":2}');
    await quietTick(id);
    prints("!");
    await quietTick(id);
    await quietTick(id);
    expect((await tick(id)).summary).toMatch(/连续 3 次没给出能判断的结果：退出码 2：连不上/);
    expect(await threadMessages(app, thread.id)).toHaveLength(1);
  }, 60_000);

  it("wakes at the latest time even though nothing happened", async () => {
    prints('{"errors":1}');
    const id = idOf((await set({ at_most: "30m" })).text);
    await quietTick(id);
    await run(app.db, "update runs set input = json_set(input, '$.onScript.until', ?) where id = ?", new Date(Date.now() - 1000).toISOString(), id);
    expect((await tick(id)).summary).toContain("条件一直没满足");
  }, 60_000);

  it("tells the agent right away about a script that does not work, one that is missing, or a condition that already holds", async () => {
    prints("!");
    const broken = await set({});
    expect(broken).toMatchObject({ isError: true });
    expect(broken.text).toContain("连不上");
    await saveProbe(app, { name: "写错了", description: "用了 require", runtime: "node", code: `const fs = require("fs");\n${"// 说明\n".repeat(80)}` }, OWNER);
    expect((await set({ script: "写错了" })).text).toContain("require is not defined");
    prints('{"errors":99}');
    const already = await set({});
    expect(already.text).toContain("条件现在就满足");
    expect(already.text).toContain('{"errors":99}');
    const missing = await set({ script: "没有这个" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("- 错误数：查一个服务的错误数，参数 file");
    expect((await callTool(ctx, "wake", { on_script: {} })).text).toContain("- 错误数：");
    expect(await callTool(ctx, "wake", { after: "1h" })).toMatchObject({ isError: true, text: expect.stringContaining("要写 note") });
    expect((await set({ every: "10s" })).isError).toBe(true);
    expect((await callTool(ctx, "wake", { note: "两种一起", after: "1h", on_script: { script: "错误数" } })).isError).toBe(true);
    expect(await pendingWakes(app)).toHaveLength(0);
  }, 60_000);

  it("waits for a proposed script to be saved, then checks it; 不要 wakes the agent to find another way", async () => {
    prints('{"errors":1}');
    const proposal = { name: "新脚本", description: "查错误数", runtime: "node" as const, code: CODE, why: "要反复查" };
    const propose = (name: string) => run(app.db, "insert into kv(key,value) values(?,?)", `rule-probe-proposed:${name}`, new Date().toISOString());
    await propose("新脚本");
    const r = await set({ script: "新脚本" });
    expect(r.text).toContain("等本人保存");
    const id = idOf(r.text);
    await quietTick(id);
    expect(checked()).toBe(0);
    expect((await pendingWakes(app))[0].script).toMatchObject({ waiting: true, checks: 0 });
    await decideProposal(app, { proposal }, "save", "本人");
    await quietTick(id);
    expect(checked()).toBe(1);

    await propose("别的脚本");
    const other = idOf((await set({ script: "别的脚本" })).text);
    await decideProposal(app, { proposal: { ...proposal, name: "别的脚本" } }, "drop", "本人");
    expect((await tick(other)).summary).toContain("不在预查库里");
  }, 60_000);

  it("honours skip_if_owner_replies, and says a script nobody saved in time was never run", async () => {
    prints('{"errors":1}');
    const r = await callTool(ctx, "wake", { note: "看一眼", skip_if_owner_replies: true, on_script: { script: "错误数", args: { file }, when: { field: "json.errors", op: "gte", value: "10" } } });
    await addMessage(app, thread.id, "user", "我自己看了", null, { userId: OWNER });
    prints('{"errors":40}');
    expect((await tick(idOf(r.text))).summary).toContain("本人之后已经说过话");
    await run(app.db, "insert into kv(key,value) values('rule-probe-proposed:新脚本', '1')");
    const id = idOf((await set({ script: "新脚本" })).text);
    await run(app.db, "update runs set input = json_set(input, '$.onScript.until', ?) where id = ?", new Date(Date.now() - 1000).toISOString(), id);
    expect((await tick(id)).summary).toContain("还没保存，一次都没查");
  }, 60_000);

  it("starts its comparison again when the owner changes the code, and wakes when the script is deleted", async () => {
    prints("a".repeat(30_000));
    const long = idOf((await set({ when: { field: "changed", op: "is", value: true } })).text);
    await quietTick(long);
    await cancelRun(app, long);
    prints("a");
    const id = idOf((await set({ when: { field: "changed", op: "is", value: true } })).text);
    await new Promise((r) => setTimeout(r, 5));
    await saveProbe(app, { ...(await getProbe(app, "错误数"))!, code: CODE.replace("console.log(t)", "console.log('v2 '+t)") }, OWNER);
    await quietTick(id);
    prints("b");
    expect((await tick(id)).summary).toContain("输出和开始时不一样");
    prints("a");
    const gone = idOf((await set({ when: { field: "changed", op: "is", value: true } })).text);
    await deleteProbe(app, "错误数", OWNER);
    expect((await tick(gone)).summary).toContain("不在预查库里");
  }, 60_000);

  it("stops when the conversation is gone or it is cancelled, and is only for the owner", async () => {
    prints('{"errors":1}');
    const id = idOf((await set({})).text);
    expect((await callTool(ctx, "cancel_wake", {})).text).toContain("[脚本]");
    await expect(cancelWake(app, id, "someone")).rejects.toThrow("没有这个唤醒");
    await run(app.db, "update runs set status='running' where id=?", id);
    expect((await pendingWakes(app)).map((w) => w.id)).toEqual([id]);
    await run(app.db, "update runs set status='queued' where id=?", id);
    await cancelWake(app, id, OWNER);
    expect((await getRun(app, id)).status).toBe("cancelled");
    const other = idOf((await set({})).text);
    const n = checked();
    await run(app.db, "delete from conversations where id=?", thread.id);
    expect((await tick(other)).summary).toContain("会话已不存在");
    expect(checked()).toBe(n);
    await cancelRun(app, other);

    await createUser(app, { id: "reader", name: "小林" });
    await run(app.db, "insert into runs(id,kind,space_id,status,title,input,user_id,created_at) values(?,?,?,?,?,?,?,?)", "r_member", "ask", "personal", "running", "t", "{}", "reader", new Date().toISOString());
    const member = (await toolContextForToken(app, issueToolToken({ userId: "reader", runId: "r_member", spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
    expect((await callTool(member, "wake", { note: "x", agent: "assistant", on_script: { script: "错误数" } })).isError).toBe(true);
  }, 60_000);

  it("is checked by the worker while background work holds every slot", async () => {
    app.config.concurrency = 1;
    prints('{"errors":1}');
    const id = idOf((await set({})).text);
    let release!: () => void;
    const gate = new Promise<void>((done) => { release = done; });
    const kinds = ["heartbeat", "ask"] as const;
    const before = kinds.map((k) => __testHandlers.get(k));
    __testHandlers.set("heartbeat", async () => { await gate; return {}; });
    __testHandlers.set("ask", async () => ({ quiet: true }));
    try {
      const long = await createRun(app, { userId: OWNER, kind: "heartbeat", title: "长任务" });
      await startWorker(app);
      await vi.waitFor(async () => expect((await getRun(app, long.id)).status).toBe("running"));
      await run(app.db, "update runs set not_before=? where id=?", new Date(Date.now() - 1000).toISOString(), id);
      await vi.waitFor(() => expect(checked()).toBe(2), { timeout: 20_000 });
      await vi.waitFor(async () => expect((await getRun(app, id)).status).toBe("queued"), { timeout: 20_000 });
      expect(Date.parse((await one<{ not_before: string }>(app.db, "select not_before from runs where id=?", id))!.not_before)).toBeGreaterThan(Date.now());
      expect((await getRun(app, id)).output.script).toMatchObject({ checks: 2 });
      prints('{"errors":40}');
      await run(app.db, "update runs set not_before=? where id=?", new Date(Date.now() - 1000).toISOString(), id);
      expect((await waitForRun(app, id)).output.summary).toContain("errors 至少 10");
      expect((await getRun(app, long.id)).status).toBe("running");
    } finally {
      release();
      stopWorker();
      kinds.forEach((k, i) => before[i] ? __testHandlers.set(k, before[i]) : __testHandlers.delete(k));
    }
  }, 60_000);

  it("does not overwrite code the owner changed after a change was proposed", async () => {
    const base = (await getProbe(app, "错误数"))!.updatedAt;
    const proposal = { name: "错误数", description: "新说明", runtime: "node" as const, code: "console.log(2)", why: "少查一项", replace: true };
    expect(await decideProposal(app, { proposal: { ...proposal, base: "2020-01-01T00:00:00.000Z" } }, "save", "本人")).toMatchObject({ saved: false });
    expect((await getProbe(app, "错误数"))!.code).toBe(CODE);
    expect(await decideProposal(app, { proposal: { ...proposal, base } }, "drop", "本人")).toMatchObject({ saved: false, note: "保留原来的代码" });
    expect(await decideProposal(app, { proposal: { ...proposal, base } }, "save", "本人")).toMatchObject({ saved: true });
    expect((await getProbe(app, "错误数"))!.code).toBe("console.log(2)");
    expect(await one(app.db, "select 1 from kv where key like 'rule-probe-proposed:%'")).toBeUndefined();
  });
});
