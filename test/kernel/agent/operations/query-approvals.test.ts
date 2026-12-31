import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CredentialCommand } from "../../../../packages/plugin-sdk/credential.ts";
import { addAskSink, answerAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { gateOperation } from "../../../../src/kernel/agent/commands/command-gate.ts";
import { registerCredential } from "../../../../src/kernel/agent/credentials/credential-registry.ts";
import { describeCall } from "../../../../src/kernel/agent/commands/operation-facts.ts";
import { commandInputs } from "../../../../src/kernel/agent/commands/command-inputs.ts";
import { credentialCommand } from "../../../../src/kernel/agent/credentials/credential-outcome.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { run } from "../../../../src/core/db.ts";
import { createUser, OWNER } from "../../../../src/core/users.ts";
import { testApp } from "../../../helpers.ts";

const name = "acme";
let app: Awaited<ReturnType<typeof testApp>>, runId: string, drop: (() => void) | undefined, dropSink: () => void;
const describe = vi.fn<NonNullable<CredentialCommand["describe"]>>();
const judge = vi.fn<NonNullable<CredentialCommand["judge"]>>();

const newRun = async (parentId?: string) => {
  const id = (await createRun(app, { userId: OWNER, kind: "ask", title: "查询项目", parentId })).id;
  await run(app.db, "update runs set status='running' where id=?", id);
  return id;
};
const gate = (argv: string[], id = runId, turn = "turn-1", stage: "wrapper" | "before-wrapper" = "wrapper") => gateOperation(app,
  { app, runId: id, userId: OWNER, commandHomeUser: OWNER, actor: "agent", role: "assistant", spaceId: "personal", spaces: [], tools: null, commandTurn: turn } as never,
  { kind: "command", executable: name, argv, cwd: app.home }, { stage });
const pending = () => listAsks(app, { status: "pending" });
const cards = async (n: number) => { await vi.waitFor(async () => expect(await pending()).toHaveLength(n)); return pending(); };

beforeEach(async () => {
  app = await testApp();
  dropSink = addAskSink({ show: async () => true });
  await createUser(app, { id: "member", name: "示例成员" });
  runId = await newRun();
  // `query <text>`: reads unless it says otherwise; `file <path>`: the text the host read decides.
  describe.mockReset().mockImplementation(({ argv, inputs }) => {
    const base = { dynamic: true as const, op: argv.join(" "), label: "查询项目" };
    const text = argv[0] === "file" ? inputs?.find(i => i.path === argv[1])?.text : undefined;
    if (text !== undefined) return { ...base, effect: text.startsWith("select") ? "read" : "write" };
    if (argv[1]?.startsWith("update")) return { ...base, effect: "write" };
    return argv[0] === "file" ? { ...base, effect: "unknown" } : { ...base, effect: "unknown", group: "query" };
  });
  judge.mockReset().mockImplementation(({ described }) => described?.effect === "read" ? null : { action: "approve", approver: "caller", title: "确认查询", reason: "有没核对过的选项" });
  drop = await registerCredential("fixture", {
    id: "account", name: "示例", login: async () => ({ user: "fixture" }),
    provides: { commands: [{ name, describe, judge, inputs: argv => argv[0] === "file" ? argv.slice(1) : [] }] },
  });
});
afterEach(() => { drop?.(); dropSink(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); });

it("一张卡选“这一轮的同类查询都通过”后，本轮同类查询不再问，写入和没核对全的仍然单独问", async () => {
  const first = gate(["query", "one"]);
  const [ask] = await cards(1);
  expect(ask!.options.map(o => o.label)).toEqual(["只这一次", "这一轮的同类查询都通过"]);
  await expect(answerAsk(app, ask!.id, { by: "member", approved: true, choice: 1 })).rejects.toThrow();
  await answerAsk(app, ask!.id, { by: OWNER, approved: true, choice: 1 });
  expect((await first).decision).toBe("allow");
  expect((await gate(["query", "two"])).decision).toBe("allow");
  expect((await gate(["query", "three"], runId, "turn-2")).decision).toBe("allow");
  for (const argv of [["query", "update rows"], ["file", "query.txt"]]) {
    const call = gate(argv);
    const [other] = await cards(1);
    expect(other!.options.map(o => o.label)).toEqual(["只这一次"]);
    await answerAsk(app, other!.id, { by: OWNER, approved: false });
    expect((await call).decision).toBe("deny");
  }
  const elsewhere = gate(["query", "two"], await newRun());
  await answerAsk(app, (await cards(1))[0]!.id, { by: OWNER, approved: false });
  expect((await elsewhere).decision).toBe("deny");
});

it("同时弹出的同类卡片，批一张整轮的，其余的一起放行；写入那张还在等", async () => {
  const reads = [gate(["query", "a"]), gate(["query", "b"]), gate(["query", "c"])];
  const write = gate(["query", "update rows"]);
  const open = await cards(4);
  const chosen = open.find(a => a.options.length === 2)!;
  await answerAsk(app, chosen.id, { by: OWNER, approved: true, choice: 1 });
  expect((await Promise.all(reads)).map(r => r.decision)).toEqual(["allow", "allow", "allow"]);
  const [left] = await cards(1);
  expect(left!.options.map(o => o.label)).toEqual(["只这一次"]);
  await answerAsk(app, left!.id, { by: OWNER, approved: false });
  expect((await write).decision).toBe("deny");
});

it("等待时间过了才批准的，叫醒后的那一轮直接用上，不再弹第二张", async () => {
  for (const [choice, argv] of [[0, ["query", "late"]], [1, ["query", "late too"]], [0, ["file", "late.txt"]], [0, ["query", "update rows"]]] as const) {
    const before = await newRun();
    const waiting = gate([...argv], before);
    const [ask] = await cards(1);
    // The run stops waiting before the approver answers, and the approval wakes another run to retry.
    const retry = await newRun(before);
    await run(app.db, "update asks set context=json_set(context,'$.retryRunId',?) where id=?", retry, ask!.id);
    await answerAsk(app, ask!.id, { by: OWNER, approved: true, choice });
    expect((await waiting).decision).toBe("allow");
    await run(app.db, "update asks set context=json_remove(context,'$.used') where id=?", ask!.id);
    await run(app.db, "update runs set status='done' where id=?", before);
    expect((await gate([...argv], retry, "turn-9")).decision, argv.join(" ")).toBe("allow");
    expect(await pending()).toHaveLength(0);
    if (choice === 0) {
      // Still once: the second time it asks again.
      const again = gate([...argv], retry, "turn-9");
      await answerAsk(app, (await cards(1))[0]!.id, { by: OWNER, approved: false });
      expect((await again).decision).toBe("deny");
    } else expect((await gate(["query", "another"], retry, "turn-9")).decision).toBe("allow");
    expect((await getAsk(app, ask!.id)).status).toBe("answered");
  }
});

it("插件没有逐条描述的命令，过了等待时间的批准同样用得上", async () => {
  describe.mockReturnValue(null);
  judge.mockReturnValue({ action: "approve", approver: "caller", key: "item", title: "确认写入", reason: "写操作" });
  const waiting = gate(["set", "item"]);
  const [ask] = await cards(1);
  const retry = await newRun(runId);
  await run(app.db, "update asks set context=json_set(context,'$.retryRunId',?) where id=?", retry, ask!.id);
  await answerAsk(app, ask!.id, { by: OWNER, approved: true, choice: 0 });
  expect((await waiting).decision).toBe("allow");
  await run(app.db, "update asks set context=json_remove(context,'$.used') where id=?", ask!.id);
  expect((await gate(["set", "item"], retry, "turn-2")).decision).toBe("allow");
});

it("只有整条核对过、性质未知的调用能带 group", async () => {
  const entry = credentialCommand(name)!;
  const call = { command: name, argv: ["query"], cwd: app.home, member: OWNER, runId };
  for (const [value, ok] of [
    [{ dynamic: true, op: "q", effect: "unknown", group: "query" }, true],
    [{ dynamic: true, op: "q", effect: "write", group: "query" }, false],
    [{ dynamic: true, op: "q", effect: "read", group: "query" }, false],
    [{ op: "q", effect: "unknown", group: "query" }, false],
    [{ dynamic: true, op: "q", effect: "unknown", group: "a\nb" }, false],
  ] as const) {
    describe.mockReturnValue(value as never);
    expect((await describeCall(app, entry, call))?.group, JSON.stringify(value)).toBe(ok ? "query" : undefined);
  }
});

it("查询写在文件里：读到只读的直接过，写入的要批；批了以后内容换了就不再算数", async () => {
  writeFileSync(join(app.home, "read.sql"), "select 1");
  writeFileSync(join(app.home, "write.sql"), "update rows");
  expect((await gate(["file", "read.sql"])).decision).toBe("allow");
  expect(await pending()).toHaveLength(0);
  const waiting = gate(["file", "write.sql"]);
  const [ask] = await cards(1);
  expect(JSON.stringify(ask)).not.toContain("update rows");
  writeFileSync(join(app.home, "write.sql"), "update everything");
  await answerAsk(app, ask!.id, { by: OWNER, approved: true, choice: 0 });
  expect((await waiting).decision).toBe("deny");
});

it.runIf(process.platform !== "win32")("成员本轮的查询文件读全后才能同批确认，换文件要重新检查正文", async () => {
  const userId = "member";
  const { id } = await createRun(app, { userId, kind: "ask", title: "查询分批数据" });
  await run(app.db, "update runs set status='running' where id=?", id);
  const runDir = join(realpathSync(app.home), "runs", id, "scratch");
  mkdirSync(runDir, { recursive: true });
  const commandSandbox = { profile: { ownAccount: { home: join(app.home, "account"), ro: [], hide: [app.home] } },
    workspace: { ro: [], rw: [], runDirs: { runDir } } };
  const query = (file: string) => gateOperation(app,
    { app, runId: id, userId, commandHomeUser: userId, commandSandbox, actor: "agent", role: "assistant", spaceId: "personal", spaces: [], tools: null } as never,
    { kind: "command", executable: name, argv: ["file", file], cwd: runDir }, { stage: "wrapper" });
  describe.mockImplementation(({ argv, inputs }) => {
    const text = inputs?.[0]?.text;
    return { dynamic: true, op: argv.join(" "), effect: text?.startsWith("update") ? "write" : "unknown",
      ...(text?.startsWith("select") && { group: "query" }) };
  });
  writeFileSync(join(runDir, "a.sql"), "select 1".padEnd(1_400_000));
  writeFileSync(join(runDir, "b.sql"), "select 2");
  const first = query("a.sql");
  const [ask] = await cards(1);
  expect(ask!.options.map(o => o.label)).toContain("这一轮的同类查询都通过");
  await answerAsk(app, ask!.id, { by: userId, approved: true, choice: 1 });
  expect((await first).decision).toBe("allow");
  expect((await query("b.sql")).decision).toBe("allow");
  writeFileSync(join(runDir, "b.sql"), "update rows");
  const write = query("b.sql");
  const [other] = await cards(1);
  expect(other!.options.map(o => o.label)).toEqual(["只这一次"]);
  await answerAsk(app, other!.id, { by: userId, approved: false });
  expect((await write).decision).toBe("deny");
});

it("文件还没写出来时，进命令入口之前先不问，由入口在执行前判", async () => {
  expect((await gate(["file", "later.sql"], runId, "turn-1", "before-wrapper")).decision).toBe("allow");
  expect(await pending()).toHaveLength(0);
  const waiting = gate(["file", "later.sql"]);
  await answerAsk(app, (await cards(1))[0]!.id, { by: OWNER, approved: false });
  expect((await waiting).decision).toBe("deny");
});

it("只读得到这一轮看得见的普通文本文件", () => {
  const command = { name, inputs: (argv: readonly string[]) => argv };
  const read = (...files: string[]) => commandInputs({}, command, files, app.home);
  mkdirSync(join(app.home, "folder"));
  writeFileSync(join(app.home, "a.sql"), "select 1");
  writeFileSync(join(app.home, "binary"), Buffer.from([0xff, 0xfe, 0x00]));
  writeFileSync(join(app.home, "large"), "x".repeat(4 * 1024 * 1024 + 1));
  writeFileSync(join(app.home, "batch.sql"), "x".repeat(4 * 1024 * 1024));
  expect(read("batch.sql").inputs[0]?.text.length).toBe(4 * 1024 * 1024);
  expect(read("a.sql", "batch.sql")).toEqual({ inputs: [{ path: "a.sql", text: "select 1" }], unread: true });
  expect(read("a.sql")).toEqual({ inputs: [{ path: "a.sql", text: "select 1" }], unread: false });
  expect(read("a.sql", "a.sql").inputs).toHaveLength(1);
  for (const file of ["folder", "binary", "large", "missing", "-", "~/a.sql"]) expect(read(file), file).toEqual({ inputs: [], unread: true });
  expect(read("a.sql", "missing")).toEqual({ inputs: [{ path: "a.sql", text: "select 1" }], unread: true });
  expect(read("1", "2", "3", "4", "5")).toEqual({ inputs: [], unread: true });
  expect(commandInputs({}, { name }, ["a.sql"], app.home)).toEqual({ inputs: [], unread: false });
  expect(commandInputs({}, { name, inputs: () => { throw new Error("x"); } }, [], app.home)).toEqual({ inputs: [], unread: true });
});

it.runIf(process.platform !== "win32")("沙箱里的 /tmp 是这一轮自己的，指到外面的链接和看不见的路径不读", () => {
  // Outside /tmp, like the data folder: only there the run also sees its private /tmp under the host's path (privateTmpAlias).
  const outside = mkdtempSync(join(realpathSync("/var/tmp"), "omem-inputs-")), inside = mkdtempSync("/tmp/omem-inputs-");
  try {
    const reader = (home: string) => {
      const work = join(home, "work"), tmp = join(home, "private-tmp"), hidden = join(home, "hidden");
      for (const dir of [work, tmp, hidden]) { mkdirSync(dir); writeFileSync(join(dir, "q.sql"), dir); }
      symlinkSync(join(hidden, "q.sql"), join(tmp, "link.sql"));
      const scope = { profile: { env: {} }, workspace: { ro: [], rw: [work], privateTmp: tmp },
        own: { env: {}, home, hidden: [], plan: { privateTmp: tmp, ro: [], rw: [work], hide: [hidden], masked: [], privateDirs: [] } } } as never;
      const read = (cwd: string, file: string) => commandInputs({ commandSandbox: scope }, { name, inputs: argv => argv }, [file], cwd).inputs[0]?.text;
      return { work, tmp, hidden, read };
    };
    for (const home of [outside, inside]) {
      const { work, tmp, hidden, read } = reader(home);
      expect(read("/tmp", "q.sql")).toBe(tmp);
      expect(read(work, "/tmp/q.sql")).toBe(tmp);
      expect(read(work, "q.sql")).toBe(work);
      expect(read(tmp, "q.sql")).toBe(home === outside ? tmp : undefined);
      expect(read("/tmp", "link.sql")).toBeUndefined();
      expect(read("/tmp", join(hidden, "q.sql"))).toBeUndefined();

      const runDir = join(hidden, "scratch"), artifactDir = join(hidden, "inbox");
      for (const dir of [runDir, artifactDir]) { mkdirSync(dir); writeFileSync(join(dir, "q.sql"), "select 1"); }
      symlinkSync(join(hidden, "q.sql"), join(runDir, "link.sql"));
      const memberRead = (cwd: string, file: string, runDirs = {}) => commandInputs({ commandSandbox: {
        profile: { ownAccount: { home: work, ro: [], hide: [hidden] } }, workspace: { ro: [], rw: [], privateTmp: tmp, runDirs }
      } as never }, { name, inputs: argv => argv }, [file], cwd).inputs[0]?.text;
      expect(memberRead(work, join(runDir, "q.sql"), { runDir })).toBe("select 1");
      expect(memberRead(runDir, "q.sql", { runDir })).toBe("select 1");
      expect(memberRead(work, join(artifactDir, "q.sql"), { artifactDir })).toBe("select 1");
      expect(memberRead(runDir, "link.sql", { runDir })).toBeUndefined();
      expect(memberRead(runDir, "../q.sql", { runDir })).toBeUndefined();
      expect(memberRead(runDir, "q.sql")).toBeUndefined();
    }
  } finally { for (const dir of [outside, inside]) rmSync(dir, { recursive: true, force: true }); }
});
