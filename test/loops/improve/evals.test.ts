import { seqMap } from "../../../src/core/seq.ts";
import { testApp, win, at, pastAsk, oldSource } from "./eval-fixture.ts";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncCommandGate } from "../../../src/kernel/agent/commands/command-gate.ts";
import { saveOperationRules } from "../../../src/kernel/agent/commands/operation-policy.ts";
import { REPLAY_TOOLS } from "../../../src/loops/improve/replay.ts";
import { addRunEvent, createRun } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, toolList } from "../../../src/agents/tools.ts";
import type { App } from "../../../src/core/app.ts";
import { commandRuleSchema, migrateCommands } from "../../../src/core/config.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { caseDir, citedIn, caseHealth, caseMaterials, collectCase, collectNightly, defaultSet, deleteCase, getCase, loadFrozen, noteHealth, resolveSet, STALE_AFTER, updateCase } from "../../../src/loops/improve/evals/cases.ts";
import { evalTools, NEVER, parseConfig, scoringPoints } from "../../../src/loops/improve/evals/run.ts";
import { canonical, commandKey, HEAD_KEEP, LIVE_TOOLS, NO_DATA, parseTape, plainCommand, readTape, recordCommand, recordTool, sweepTapes, tapeFromEvents, tapePath, TapeReplay, toolKey, type TapeEntry } from "../../../src/loops/improve/evals/tape.ts";
import { answerMessageIds, previewCase } from "../../../src/loops/improve/evals/turns.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { deleteSource, upsertSource } from "../../../src/context/sources/store.ts";
import { deletePage, writePage } from "../../../src/context/wiki/store.ts";
import { registerEvalReplay } from "./eval-replay.ts";

describe("the recording: what is kept and how a call is matched", () => {
  it("matches the same call written differently, and nothing else", () => {
    expect(canonical({ b: " x  y ", a: null, c: [], d: { e: "" } })).toEqual({ b: "x y" });
    expect(toolKey("lark_read", { command: "docs get", args: { id: "d1", limit: null } })).toBe(toolKey("lark_read", { args: { id: "d1" }, command: " docs  get " }));
    expect(toolKey("lark_read", { command: "docs get", args: { id: "d1" } })).not.toBe(toolKey("lark_read", { command: "docs get", args: { id: "d2" } }));
    // Lists keep their order: the second page is not the first.
    expect(toolKey("x", { ids: ["a", "b"] })).not.toBe(toolKey("x", { ids: ["b", "a"] }));
    expect(commandKey("/usr/bin/acmectl", ["logs", "svc-a", "--since", "1h", "--json"])).toBe(commandKey("acmectl", ["logs", "--json", "--since=1h", "svc-a"]));
    expect(commandKey("acmectl", ["logs", "svc-a"])).not.toBe(commandKey("acmectl", ["logs", "svc-b"]));
    expect(commandKey("acmectl", ["diff", "a", "b"])).not.toBe(commandKey("acmectl", ["diff", "b", "a"]));
  });

  it("reads one plain command from a shell line and refuses anything it cannot be sure of", () => {
    expect(plainCommand(`acmectl logs "svc a" --since 1h`)).toEqual(["acmectl", "logs", "svc a", "--since", "1h"]);
    expect(plainCommand("acmectl logs svc-a | head")).toBeNull();
    expect(plainCommand("acmectl logs $(cat name)")).toBeNull();
    expect(plainCommand("acmectl logs 'svc")).toBeNull();
  });

  it("answers recorded calls in the order they were made; a call that was not recorded is said so and counted", () => {
    const e = (over: Partial<TapeEntry>): TapeEntry => ({ at: at(-60), t: "tool", name: "lark_read", args: { command: "docs get" }, text: "第一次", ...over });
    const tape = new TapeReplay([e({}), e({ text: "第二次" }), e({ t: "command", name: "acmectl", args: ["status"], text: "ok\n", code: 0 }), e({ name: "search", args: { query: "x" }, live: true, text: "当时的搜索结果" })]);
    expect(tape.tool("lark_read", { command: "docs get" }).text).toBe("第一次");
    expect(tape.tool("lark_read", { command: "docs get" }).text).toBe("第二次");
    expect(tape.tool("lark_read", { command: "docs get" }).text).toBe("第二次");
    expect(tape.command("acmectl", ["status"])).toEqual({ stdout: "ok\n", stderr: "", code: 0 });
    const miss = tape.tool("lark_read", { command: "docs list" });
    expect(miss.isError).toBe(true);
    expect(miss.text.startsWith(NO_DATA)).toBe(true);
    const missed = tape.command("acmectl", ["deploy", "prod"]);
    expect(missed.code).toBe(1);
    expect(missed.stderr).toContain(NO_DATA);
    // A library read is never answered from the recording, even when it was recorded.
    expect(tape.tool("search", { query: "x" }).isError).toBe(true);
    expect(tape.misses.map((m) => m.name)).toEqual(["lark_read", "acmectl", "search"]);
    expect(tape.hits).toBe(4);
  });

  it("re-runs read the library with exactly the tools the nightly replay uses, and never offers tools that act", () => {
    expect([...LIVE_TOOLS].sort()).toEqual([...REPLAY_TOOLS].sort());
    const names = new Set(toolList().map((t) => t.name));
    for (const n of NEVER) expect(names.has(n), n).toBe(true);
    const offered = evalTools();
    for (const t of toolList().filter((t) => t.write)) expect(offered).not.toContain(t.name);
    for (const n of NEVER) expect(offered).not.toContain(n);
    expect(offered).toEqual(expect.arrayContaining([...REPLAY_TOOLS, "lark_read"]));
  });

  it("records an ask run's tool calls in its own folder: library reads by their head, outside reads whole; other runs are not recorded", async () => {
    const app = await testApp();
    const id = await oldSource(app, "plan.md", "约定", `每周四下午三点和小王同步项目 A 进度。\n${"补充说明。".repeat(1000)}`);
    const asked = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "问", input: {} });
    const ctx = { app, runId: asked.id, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const, userId: "owner" };
    const read = await callTool(ctx, "read_source", { source: id });
    expect(read.text.length).toBeGreaterThan(HEAD_KEEP);
    await callTool(ctx, "list_rules", {});
    await callTool(ctx, "remember", { content: "小王负责项目 A 的周报。", kind: "fact" });
    recordCommand(app, asked.id, { command: "/usr/bin/acmectl", args: ["status", "--env", "prod"], code: 0, stdout: "healthy\n", stderr: "" });
    const tape = readTape(app, asked.id)!;
    expect(tape.map((e) => [e.t, e.name, !!e.live, !!e.write])).toEqual([["tool", "read_source", true, false], ["tool", "list_rules", false, false], ["tool", "remember", false, true], ["command", "acmectl", false, false]]);
    expect(tape[0].text.length).toBe(HEAD_KEEP);
    expect(tape[0].cut).toBe(read.text.length);
    expect(tape[0].args).toEqual({ source: id });
    expect(tape[3]).toMatchObject({ args: ["status", "--env", "prod"], text: "healthy\n", code: 0 });
    if (!win) expect(statMode(tapePath(app, asked.id))).toBe(0o600);

    const other = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "整理", input: {} });
    await callTool({ ...ctx, runId: other.id }, "list_rules", {});
    expect(readTape(app, other.id)).toBeNull();
    // The owner's own calls (the web page, the CLI) are not an agent's.
    await callTool({ ...ctx, actor: "user" as const }, "list_rules", {});
    expect(readTape(app, asked.id)).toHaveLength(4);

    // Old recordings go after the retention days; a collected case keeps its own copy.
    expect(sweepTapes(app, 14, Date.now() + 13 * 86400_000)).toBe(0);
    expect(sweepTapes(app, 14, Date.now() + 15 * 86400_000)).toBe(1);
    expect(existsSync(tapePath(app, asked.id))).toBe(false);
  });

  it("keeps JWTs out of command tapes and event previews, without making redacted commands replayable", async () => {
    const app = await testApp();
    const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "凭据", input: {} });
    const jwt = [Buffer.from('{"alg":"example"}').toString("base64url"), "a".repeat(300), "signature"].join(".");
    const args = ["whoami"];
    for (const patch of [{ stdout: jwt }, { stderr: jwt }, { args: [jwt] },
      { files: [{ path: "a", encoding: "base64" as const, data: Buffer.from(jwt).toString("base64") }] }]) {
      recordCommand(app, r.id, { command: "demo", args, stdout: "ordinary result", stderr: "", code: 0, ...patch });
    }
    const saved = readTape(app, r.id)!;
    expect(saved).toHaveLength(4);
    expect(saved.every(e => !e.files && !e.text && e.partial && e.cut)).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(jwt.slice(0, 14));
    expect(new TapeReplay(saved).recordedCommand("demo", args)).toBeNull();
    await addRunEvent(app, r.id, "status", { stdoutHead: jwt.slice(0, 200) });
    await addRunEvent(app, r.id, "tool", { output: `error ${jwt}` });
    const rows = await all<{ data: string }>(app.db, "select data from run_events where run_id=? and type in ('status','tool')", r.id);
    expect(rows.filter(row => row.data.includes("[REDACTED]")).length).toBe(2);
    expect(rows.some(row => row.data.includes(jwt.slice(0, 14)))).toBe(false);
  });

  it("rebuilds what it can from a run's events when there was no recording, and marks cut results as not replayable", async () => {
    const app = await testApp();
    const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "问", input: {} });
    const ev = (data: Record<string, unknown>) => addRunEvent(app, r.id, "tool", data);
    await ev({ id: "t1", title: "mcp__omem__lark_read", status: "in_progress", input: { command: ["docs", "+fetch", "--doc", "d1"] } });
    await ev({ id: "t1", title: "mcp__omem__lark_read", status: "completed", output: "文档正文" });
    await ev({ id: "t2", title: "acmectl logs svc-a", kind: "execute", status: "in_progress", input: { command: "acmectl logs svc-a" } });
    await ev({ id: "t2", title: "acmectl logs svc-a", kind: "execute", status: "completed", output: `…${"x".repeat(3000)}` });
    const tape = await tapeFromEvents(app, r.id, new Set(["acmectl"]), () => false);
    expect(tape.map((e) => [e.t, e.name, !!e.partial])).toEqual([["tool", "lark_read", true], ["command", "acmectl", true]]);
    const replay = new TapeReplay(tape);
    expect(replay.tool("lark_read", { command: ["docs", "+fetch", "--doc", "d1"] }).text).toBe("文档正文");
    // Only the end of the output survived: that is not what the command returned.
    expect(replay.command("acmectl", ["logs", "svc-a"]).code).toBe(1);
  });

  it("freezes the lines a call named in the citation itself", async () => {
    const app = await testApp();
    const id = await oldSource(app, "stock.md", "库存约定", "一\n二\n三\n四\n五");
    const asked = await pastAsk(app, "库存怎么约定的", "按第四条。");
    recordTool(app, asked.runId, "read_source", { source: `src:${id}#L3-L4` }, { text: "三\n四", isError: false }, 1, false);
    const c = await collectCase(app, asked.runId, { userId: "owner", by: "owner" });
    expect(JSON.parse(readFileSync(join(caseDir(app, c.id), "sources", `${id}.json`), "utf8"))).toMatchObject({ role: "read", ranges: [[3, 4]] });
  });
});

function statMode(file: string) {
  return statSync(file).mode & 0o777;
}

describe("collecting a case: the evidence is frozen, and stands in only for what changed", async () => {
  const app = await testApp();
  const text = "每周四下午三点和小王同步项目 A 进度。\n会后由小林发纪要。";
  let sourceId = "";
  let memId = "";
  let caseId = "";
  let base: Awaited<ReturnType<typeof pastAsk>>;
  const view = async (id: string) => {
    const { pack, tape } = loadFrozen(app, id);
    const c = await getCase(app, id, "owner");
    return { ctx: { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const, userId: "owner", view: { asOf: c.asOf, cache: new Map(), frozen: pack, tape: new TapeReplay(tape) } }, pack, tape, c };
  };

  it("keeps the question, the cited evidence with its version, and the recording, under a stable id", async () => {
    sourceId = await oldSource(app, "plan.md", "同步约定", text);
    const mem = await remember(app, { spaceId: "personal", kind: "fact", content: "小林负责项目 A 的会议纪要。" });
    memId = mem.id;
    await run(app.db, "update memories set created_at = ? where id = ?", at(-3000), memId);
    base = await pastAsk(app, "和小王什么时候同步项目 A", `每周四下午三点，见 [同步约定](src:${sourceId}#L1-L1)；纪要由小林发（mem:${memId}）。`);
    recordTool(app, base.runId, "search", { query: "和小王什么时候同步" }, { text: "1. 同步约定", isError: false }, 12, false);
    recordTool(app, base.runId, "read_source", { source: sourceId }, { text, isError: false }, 8, false);
    recordTool(app, base.runId, "lark_read", { command: ["calendar", "+agenda", "--day", "thu"] }, { text: "周四 15:00 项目 A 周会", isError: false }, 300, false);
    recordCommand(app, base.runId, { command: "acmectl", args: ["oncall", "--team", "a"], code: 0, stdout: "小王\n", stderr: "" });

    const c = await collectCase(app, base.runId, { userId: "owner", by: "owner", reference: "每周四下午三点。", rubric: ["说出每周四下午三点", "引用了约定原文"], tags: ["项目 A"] });
    caseId = c.id;
    expect(c.id).toMatch(/^ec[0-9a-z]+$/);
    expect(c).toMatchObject({ kind: "ask", status: "active", spaceId: "personal", baseRunId: base.runId, asOf: base.asOf, addedBy: "owner", complete: true, missing: [], tags: ["项目 A"], reference: "每周四下午三点。" });
    expect(c.question).toBe("和小王什么时候同步项目 A");
    expect(c.original.answer).toContain("每周四下午三点");
    expect(c.rubric).toEqual([{ id: 1, text: "说出每周四下午三点" }, { id: 2, text: "引用了约定原文" }]);
    expect(c.materials).toMatchObject({ tape: "recorded", calls: { live: 2, outside: 1, commands: 1, writes: 0, lost: 0 }, sources: 1, memories: 1, pages: 0 });
    expect(c.materials.gold).toEqual({ sources: [{ id: sourceId, ranges: [[1, 1]] }], memories: [memId], pages: [] });

    const dir = caseDir(app, c.id);
    expect(dir.startsWith(join(app.home, "evals"))).toBe(true);
    const frozen = JSON.parse(readFileSync(join(dir, "sources", `${sourceId}.json`), "utf8"));
    expect(frozen).toMatchObject({ id: sourceId, role: "cited", whole: true, lines: 2, segments: [{ from: 1, text }] });
    expect(frozen.hash).toBe((await one<{ hash: string }>(app.db, "select hash from sources where id = ?", sourceId))!.hash);
    expect(JSON.parse(readFileSync(join(dir, "memories.json"), "utf8"))[0]).toMatchObject({ id: memId, role: "cited" });
    expect(parseTape(readFileSync(join(dir, "tape.jsonl"), "utf8"))).toHaveLength(4);
    expect(JSON.parse(readFileSync(join(dir, "case.json"), "utf8")).id).toBe(c.id);

    // The same answer is one case; other kinds of runs are refused in plain words.
    await expect(collectCase(app, base.runId, { userId: "owner", by: "owner" })).rejects.toThrow(/已经在评测集里/);
    const other = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", title: "整理", input: {} });
    await expect(collectCase(app, other.id, { userId: "owner", by: "owner" })).rejects.toThrow(/只能把助手回答过的问答/);
  });

  it("while the library still has the evidence as it was, a re-run reads the library", async () => {
    const { ctx, pack, tape, c } = await view(caseId);
    expect(await caseHealth(app, c, pack, tape)).toEqual({ health: "stable", notes: [] });
    const r = await callTool(ctx, "read_source", { source: sourceId });
    expect(r.text).toContain("每周四下午三点");
    expect(r.text).not.toContain("冻结");
    expect(pack.used.size).toBe(0);
  });

  it("a source rewritten since is read from the frozen copy and said to be one; search still only finds what today's index has", async () => {
    await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "plan.md", title: "同步约定", text: "改成每周二上午十点同步，地点在三楼。" });
    const { ctx, pack, tape, c } = await view(caseId);
    expect(await pack.sourceStanding(app, sourceId)).toBe("frozen");
    const health = await caseHealth(app, c, pack, tape);
    expect(health.health).toBe("frozen");
    expect(health.notes[0]).toContain("同步约定");
    const r = await callTool(ctx, "read_source", { source: sourceId, from: 1, to: 1 });
    expect(r.text).toContain("每周四下午三点和小王同步项目 A 进度。");
    expect(r.text).toContain("冻结的那一份");
    expect(r.text).toContain(`src:${sourceId}#L1-L1`);
    expect(r.text).not.toContain("每周二");
    expect([...pack.used]).toEqual([`src:${sourceId}`]);
    // Nothing is put into search results: the frozen text is not in today's index.
    const found = await callTool(ctx, "search", { query: "每周四下午三点同步" });
    expect(found.text).not.toContain("每周四下午三点");
    // Outside the evaluation the library reads as it is now.
    expect((await callTool({ ...ctx, view: undefined }, "read_source", { source: sourceId })).text).toContain("每周二");
    expect((await caseMaterials(app, caseId, "owner")).sources[0]).toMatchObject({ id: sourceId, standing: "frozen", role: "cited" });
  });

  it("a removed source is read from the frozen copy too; one that was never frozen makes the case drift", async () => {
    await deleteSource(app, sourceId);
    const { ctx, pack, tape, c } = await view(caseId);
    expect((await callTool(ctx, "read_source", { source: sourceId })).text).toContain("会后由小林发纪要。");
    expect((await caseHealth(app, c, pack, tape)).health).toBe("frozen");
    rmSync(join(caseDir(app, caseId), "sources", `${sourceId}.json`));
    const bare = loadFrozen(app, caseId);
    const health = await caseHealth(app, c, bare.pack, bare.tape);
    expect(health.health).toBe("drifted");
    expect(health.notes.join()).toContain("没有冻结到");
  });

  it("everything that is not a library read is answered from the recording and never carried out", async () => {
    const { ctx } = await view(caseId);
    const tape = ctx.view.tape;
    expect(await callTool(ctx, "lark_read", { command: ["calendar", "+agenda", "--day", " thu "] })).toEqual({ text: "周四 15:00 项目 A 周会", isError: false });
    const miss = await callTool(ctx, "lark_read", { command: ["calendar", "+agenda", "--day", "fri"] });
    expect(miss.isError).toBe(true);
    expect(miss.text).toContain(NO_DATA);
    // A tool that would change something gets the same answer: there is no path to the real one.
    const rules = (await one<{ n: number }>(app.db, "select count(*) n from rules"))!.n;
    expect((await callTool(ctx, "list_rules", {})).text).toContain(NO_DATA);
    expect((await callTool({ ...ctx, shadow: { parentRunId: "r-none" } }, "remember", { content: "不该写进去", kind: "fact" })).text).not.toContain("已记住");
    expect((await one<{ n: number }>(app.db, "select count(*) n from memories where content = '不该写进去'"))!.n).toBe(0);
    expect((await one<{ n: number }>(app.db, "select count(*) n from rules"))!.n).toBe(rules);
    expect(tape.misses.map((m) => m.name)).toEqual(["lark_read", "list_rules"]);
  });

  it("a case that keeps drifting leaves the default set, unless the owner pinned it; edits and deletion are the owner's", async () => {
    let c = await getCase(app, caseId, "owner");
    for (let i = 0; i < STALE_AFTER; i++) {
      await noteHealth(app, c, "drifted");
      c = await getCase(app, caseId, "owner");
    }
    expect(c).toMatchObject({ status: "stale", driftStreak: STALE_AFTER });
    expect((await defaultSet(app, "owner")).map((x) => x.id)).not.toContain(caseId);
    expect((await resolveSet(app, "all", "owner")).map((x) => x.id)).toContain(caseId);
    c = await updateCase(app, caseId, { status: "active", pinned: true, rubric: ["说出每周四下午三点"], reference: "" }, "owner");
    expect(c).toMatchObject({ status: "active", driftStreak: 0, pinned: true, reference: "", rubric: [{ id: 1, text: "说出每周四下午三点" }] });
    for (let i = 0; i < STALE_AFTER; i++) await noteHealth(app, await getCase(app, caseId, "owner"), "drifted");
    expect((await getCase(app, caseId, "owner")).status).toBe("active");
    await noteHealth(app, await getCase(app, caseId, "owner"), "stable");
    expect((await getCase(app, caseId, "owner")).driftStreak).toBe(0);
    expect((await resolveSet(app, "tag:项目 A", "owner")).map((x) => x.id)).toEqual([caseId]);

    await deleteCase(app, caseId, "owner");
    expect(existsSync(caseDir(app, caseId))).toBe(false);
    await expect(() => getCase(app, caseId, "owner")).rejects.toThrow(/没有这道评测题/);
    // The answer can be collected again; the deleted one keeps its id for old results.
    expect((await collectCase(app, base.runId, { userId: "owner", by: "owner" })).id).not.toBe(caseId);
  });

  it("says what could not be frozen instead of refusing: the case is kept and marked incomplete", async () => {
    const gone = await oldSource(app, "gone.md", "旧排期", "项目 A 在三月发布。");
    const q = await pastAsk(app, "项目 A 什么时候发布", `三月，见 [旧排期](src:${gone}#L1-L1)。`, { minutesAgo: 90 });
    await addRunEvent(app, q.runId, "tool", { id: "t1", title: "mcp__omem__lark_read", status: "in_progress", input: { command: ["docs", "+fetch", "--doc", "d9"] } });
    await addRunEvent(app, q.runId, "tool", { id: "t1", title: "mcp__omem__lark_read", status: "completed", output: `…${"正文".repeat(1500)}` });
    await deleteSource(app, gone);
    const c = await collectCase(app, q.runId, { userId: "owner", by: "owner" });
    expect(c.complete).toBe(false);
    expect(c.missing).toEqual([expect.stringContaining("早于工具录像"), expect.stringContaining("《旧排期》已经移除")]);
    expect(c.materials).toMatchObject({ tape: "events", calls: { lost: 1 }, sources: 0 });
    const { pack, tape } = loadFrozen(app, c.id);
    expect((await caseHealth(app, c, pack, tape)).health).toBe("drifted");
    expect(scoringPoints(c)).toEqual([]);
  });
});

describe("collecting a session", () => {
  it("walks both ways from the middle, respects gaps, steps over background runs, and includes absorbed messages", async () => {
    const app = await testApp();
    const earlier = await pastAsk(app, "前一段的话", `前一段的长回答${"甲".repeat(1800)}末尾`, { minutesAgo: 600, meta: { asker: "小林" } });
    const first = await pastAsk(app, "查一下出库状态", "还缺时间。", { conv: earlier.conv, minutesAgo: 100, meta: { asker: "小林" } });
    const middle = await pastAsk(app, "继续查一下", "读到了处理记录。", { conv: earlier.conv, minutesAgo: 80 });
    const joined = await pastAsk(app, "这张图也请看看 [图片1]", "", { conv: earlier.conv, minutesAgo: 79, meta: { asker: "小王", attachments: [{ label: "图片1", filename: "示例.png", name: "aabbccddeeff0011.png", kind: "image" }] } });
    await run(app.db, "delete from messages where run_id = ?", joined.runId);
    await run(app.db, "update messages set run_id = ? where id = ?", middle.runId, joined.messageId);
    await run(app.db, "update runs set status = 'cancelled', output = ? where id = ?", JSON.stringify({ steeredInto: middle.runId }), joined.runId);
    await run(app.db, "update runs set output = json_set(output, '$.steered', json(?)) where id = ?", JSON.stringify([joined.messageId]), middle.runId);
    await run(app.db, "insert into feedback(id, channel, message_id, run_id, actor_id, actor_kind, emoji, polarity, at) values('fb-session', 'lark', 'om_demo', ?, 'owner', 'owner', 'ThumbsDown', 'negative', ?)", first.runId, at(-90));
    const lastAnswer = `原回答全文：${"乙".repeat(2000)}末尾`;
    const last = await pastAsk(app, "再看一下凭据", lastAnswer, { conv: earlier.conv, minutesAgo: 60 });
    const wake = await createRun(app, { userId: "owner", kind: "ask", title: "唤醒", input: { conversationId: earlier.conv, wake: true } });
    await run(app.db, "update runs set status = 'done', created_at = ? where id = ?", at(-50), wake.id);
    const next = await pastAsk(app, "另一个问题", "另一个答案", { conv: earlier.conv, minutesAgo: 40 });

    const preview = await previewCase(app, middle.runId, {}, "owner");
    expect(preview.kind).toBe("session");
    expect(preview.suggested).toEqual({ from: 0, to: 3 });
    // The wake between the last two questions is not a question: the stretch goes on past it.
    expect(preview.turns.map((t) => [t.runId, t.asker])).toEqual([[first.runId, "小林"], [middle.runId, "本人"], [last.runId, "本人"], [next.runId, "本人"]]);
    expect(preview.turns[2].answer).toBe(lastAnswer.slice(0, 200));
    expect((await previewCase(app, joined.runId, { from: joined.runId, to: last.runId }, "owner")).turns.map((t) => t.runId)).toEqual([middle.runId, last.runId]);
    expect((await previewCase(app, next.runId, {}, "owner")).turns.map((t) => t.runId)).toEqual([first.runId, middle.runId, last.runId, next.runId]);
    expect((await previewCase(app, earlier.runId, {}, "owner")).kind).toBe("ask");
    await expect(() => previewCase(app, middle.runId, { from: earlier.runId }, "owner")).rejects.toThrow(/起止运行/);
    await expect(() => previewCase(app, middle.runId, { from: last.runId, to: first.runId }, "owner")).rejects.toThrow(/起止运行/);
    await expect(() => previewCase(app, middle.runId, {}, "another-user")).rejects.toThrow(/没有这次运行/);

    const single = await collectCase(app, middle.runId, { userId: "owner", by: "owner", scope: "turn" });
    const c = await collectCase(app, middle.runId, { userId: "owner", by: "owner" });
    expect(c).toMatchObject({ kind: "session", question: "查一下出库状态", asOf: first.asOf, baseRunId: middle.runId });
    expect(c.context).toContain("小林（");
    expect(c.context).toContain("前一段的长回答" + "甲".repeat(1800) + "末尾");
    expect(c.context).not.toContain("查一下出库状态");
    expect(c.turns[1].question).toContain("小王：这张图也请看看 [图片1]");
    expect(c.turns[1].question).toContain("示例.png");
    expect(c.turns[0].original).toMatchObject({ said: "继续查一下", emoji: ["ThumbsDown"], ms: 60_000, ai: { profile: "fake", model: "m1" } });
    expect(c.turns[2].original.answer).toBe(lastAnswer);
    expect((await getCase(app, single.id, "owner")).kind).toBe("ask");
    await expect(collectCase(app, last.runId, { userId: "owner", by: "owner", scope: "turn" })).rejects.toMatchObject({ status: 409, caseId: c.id });
  });

  it("lists a follow-up exactly six hours after the answer, but not one after that gap, and collects it only when asked", async () => {
    const app = await testApp();
    const first = await pastAsk(app, "第一个问题", "第一个回答", { minutesAgo: 900 });
    const second = await pastAsk(app, "跟上一轮", "第二个回答", { conv: first.conv, minutesAgo: 539 });
    const third = await pastAsk(app, "另起一段", "第三个回答", { conv: first.conv, minutesAgo: 100 });
    const edge = new Date(Date.parse(first.asOf) + 361 * 60_000).toISOString();
    await run(app.db, "update messages set created_at = ? where id = ?", edge, second.messageId);
    const preview = await previewCase(app, first.runId, {}, "owner");
    expect(preview.turns.map((t) => t.runId)).toEqual([first.runId, second.runId]);
    // Six hours later is still pickable, but a pause that long usually means another matter.
    expect(preview.suggested).toEqual({ from: 0, to: 0 });
    expect(preview.kind).toBe("ask");
    expect((await previewCase(app, first.runId, { to: second.runId }, "owner")).turns.map((t) => t.runId)).toEqual([first.runId, second.runId]);
    expect((await previewCase(app, second.runId, {}, "owner")).suggested).toEqual({ from: 1, to: 1 });
    expect((await previewCase(app, third.runId, {}, "owner")).turns.map((t) => t.runId)).toEqual([third.runId]);
  });

  it("does not give a configuration the original answers through the indexed conversation", async () => {
    const app = await testApp();
    const first = await pastAsk(app, "物流查询", "这一句是原回答，不能给重答看。\n原回答续行。", { minutesAgo: 90 });
    const second = await pastAsk(app, "再查仓库", "原答二", { conv: first.conv, minutesAgo: 30 });
    const source = (await one<{ id: string }>(app.db, "select id from sources where uri = ?", `conversation:${first.conv}`))!;
    await run(app.db, "update sources set captured_at = ? where id = ?", at(-120), source.id);
    const ctx = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const, userId: "owner", view: { asOf: second.asOf, hideMessages: await answerMessageIds(app, [first.runId, second.runId]) } };
    const read = await callTool(ctx, "read_source", { source: source.id });
    expect(read.text).toContain("物流查询");
    expect(read.text).not.toContain("原回答续行");
    const [id] = ctx.view.hideMessages;
    expect((await callTool(ctx, "read_source", { source: `msg:${id}` })).text).toContain("重答时不提供");
  });

  it("评测按原答地址记引用，录像只计有明确出处且读成功的 Wiki 页", async () => {
    const app = await testApp();
    await writePage(app, "personal", "退货/流程", { meta: { title: "退货流程", aliases: ["旧流程"] }, body: "检查包装。" }, { commit: false });
    const answer = "[流程](omem://spaces/personal/wiki/旧流程.md#步骤) [[旧流程]] [[项目甲:退款|退款]] <omem://spaces/项目甲/wiki/退款.md> [相对](./猜测.md) `[[示例]]`";
    expect([...(await citedIn(app, answer, "personal")).pages]).toEqual(["personal/旧流程", "项目甲/退款"]);
    for (const slug of ["退货/包装", "退货/运费", "失败", "猜测"])
      await writePage(app, "personal", slug, { meta: { title: slug }, body: "退货说明" }, { commit: false });
    const ask = await pastAsk(app, "退货条件？", "[流程](omem://spaces/personal/wiki/退货/流程.md) [相对](./猜测.md)");
    recordTool(app, ask.runId, "read_page", { page: "./包装.md", from_page: "退货/首页" }, { text: "包装", isError: false }, 10, false);
    recordTool(app, ask.runId, "read_page", { page: "omem://spaces/personal/wiki/退货/运费.md#说明" }, { text: "运费", isError: false }, 10, false);
    recordTool(app, ask.runId, "read_page", { page: "omem://spaces/personal/wiki/失败.md" }, { text: "不可读", isError: true }, 10, false);
    const c = await collectCase(app, ask.runId, { userId: "owner", by: "owner" });
    expect(c.materials.gold.pages).toEqual(["personal/退货/流程"]);
    expect([...loadFrozen(app, c.id).pack.pages.keys()]).toEqual(["personal/退货/流程", "personal/退货/包装", "personal/退货/运费"]);
  });

  it("unites the recordings and evidence without exposing later frozen content to an early round", async () => {
    const app = await testApp();
    const before = await oldSource(app, "stock.md", "库存", "最初的库存记录");
    const first = await pastAsk(app, "货发出去了吗", `还要查 [库存](src:${before}#L1)。`, { minutesAgo: 120 });
    const later = await oldSource(app, "shipped.md", "发货", "发货记录");
    await run(app.db, "update sources set captured_at = ?, updated_at = ? where id = ?", at(-90), at(-90), later);
    const chat = await upsertSource(app, { spaceId: "personal", kind: "conversation", uri: "demo-conversation", title: "出库对话", text: `[${at(-130).slice(0, 16).replace("T", " ")}] 已拣货\n[${at(-90).slice(0, 16).replace("T", " ")}] 已出库\n这一行跟随第二条消息` });
    await run(app.db, "update sources set captured_at = ?, updated_at = ? where id = ?", at(-150), at(-80), chat.id);
    const mem = await remember(app, { spaceId: "personal", kind: "fact", content: "这个批次已送到站点。" });
    await run(app.db, "update memories set created_at = ? where id = ?", at(-90), mem.id);
    await writePage(app, "personal", "outbound", { meta: { title: "出库纪要" }, body: "这一批已经送到站点。" });
    await run(app.db, "update pages set updated_at = ? where id = 'personal/outbound'", at(-90));
    const second = await pastAsk(app, "中午那次呢", `已发货 [发货](src:${later}#L1) [聊天](src:${chat.id}#L2-L3)，见 mem:${mem.id}。`, { conv: first.conv, minutesAgo: 60 });
    recordTool(app, first.runId, "read_source", { source: before }, { text: "库存记录", isError: false }, 10, false);
    recordTool(app, second.runId, "list_rules", {}, { text: "该时段已出库", isError: false }, 10, false);
    recordTool(app, second.runId, "read_page", { page: "personal/outbound" }, { text: "出库纪要", isError: false }, 10, false);
    const c = await collectCase(app, second.runId, { userId: "owner", by: "owner" });
    const { pack, tape } = loadFrozen(app, c.id);
    expect(c.materials.gold.sources.map((s) => s.id)).toEqual([before, later, chat.id]);
    expect([...pack.memories.keys()]).toEqual([mem.id]);
    expect([...pack.pages.keys()]).toEqual(["personal/outbound"]);
    expect((await caseMaterials(app, c.id, "owner")).calls.map((t) => [t.name, t.turn])).toEqual([["read_source", 1], ["list_rules", 2], ["read_page", 2]]);
    expect(new TapeReplay(tape).tool("list_rules", {}).text).toBe("该时段已出库");
    await deleteSource(app, later);
    await deleteSource(app, chat.id);
    await run(app.db, "delete from memories where id = ?", mem.id);
    await deletePage(app, "personal", "outbound");
    const ctx = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const, userId: "owner", view: { frozen: pack, asOf: first.asOf, cutFrozen: true as const } };
    const early = await callTool(ctx, "read_source", { source: chat.id });
    expect(early.text).toContain("已拣货");
    expect(early.text).not.toContain("已出库");
    expect((await callTool(ctx, "read_source", { source: later })).text).not.toContain("发货记录");
    expect((await callTool(ctx, "read_source", { source: `mem:${mem.id}` })).text).not.toContain("这个批次已送到站点");
    expect((await callTool(ctx, "read_page", { page: "outbound" })).text).not.toContain("这一批已经送到站点");
    const late = { ...ctx, view: { ...ctx.view, asOf: second.asOf } };
    expect((await callTool(late, "read_source", { source: chat.id })).text).toContain("这一行跟随第二条消息");
    expect((await callTool(late, "read_source", { source: later })).text).toContain("发货记录");
    expect((await callTool(late, "read_source", { source: `mem:${mem.id}` })).text).toContain("这个批次已送到站点");
    expect((await callTool(late, "read_page", { page: "outbound" })).text).toContain("这一批已经送到站点");
  });
});

describe("the assistant's own picks", () => {
  it("collects questions the owner reacted badly to or corrected, a few a night, marked as its own, once", async () => {
    const app = await testApp();
    const bad = await pastAsk(app, "项目 A 的发布窗口是哪天", "周四。", { minutesAgo: 300 });
    await run(app.db, "insert into feedback(id, channel, message_id, run_id, actor_id, actor_kind, emoji, polarity, at) values('fb1', 'lark', 'om_x', ?, 'u1', 'owner', 'ThumbsDown', 'negative', ?)", bad.runId, at(-290));
    const fine = await pastAsk(app, "上周的周报写了吗", "写了，见周报。", { minutesAgo: 200 });
    const more = await seqMap([1, 2, 3], async (i) => {
      const q = await pastAsk(app, `第 ${i} 个被否定的问题是什么`, "不知道。", { minutesAgo: 100 + i });
      await run(app.db, "insert into feedback(id, channel, message_id, run_id, actor_id, actor_kind, emoji, polarity, at) values(?, 'lark', ?, ?, 'u1', 'owner', 'ThumbsDown', 'negative', ?)", `fbm${i}`, `om_m${i}`, q.runId, at(-90));
      return q;
    });
    const first = await collectNightly(app);
    expect(first.added).toHaveLength(3);
    const cases = await all<{ base_run_id: string; added_by: string; signal: string; tags: string }>(app.db, "select base_run_id, added_by, signal, tags from eval_cases");
    expect(cases.every((c) => c.added_by === "assistant" && c.signal === "negative" && JSON.parse(c.tags).length === 1)).toBe(true);
    expect(cases.map((c) => c.base_run_id)).not.toContain(fine.runId);
    const second = await collectNightly(app);
    expect(second.added).toHaveLength(1);
    expect((await collectNightly(app)).added).toHaveLength(0);
    const picked = new Set((await all<{ base_run_id: string }>(app.db, "select base_run_id from eval_cases")).map((c) => c.base_run_id));
    expect(picked).toEqual(new Set([bad.runId, ...more.map((m) => m.runId)]));
    // One the owner deleted does not come back the next night.
    const one_ = (await all<{ id: string }>(app.db, "select id from eval_cases limit 1"))[0].id;
    await deleteCase(app, one_, "owner");
    expect((await collectNightly(app)).added).toHaveLength(0);
  });
});

describe("configurations", () => {
  it("reads the command line's short form", () => {
    expect(parseConfig("ai=codex,gpt-x,low; skill=+checklist; skill=-old-way; skill=review@abc1234; note=先查原文; label=新模型")).toEqual({
      label: "新模型", note: "先查原文", ai: { profile: "codex", model: "gpt-x", effort: "low" },
      skills: [{ name: "checklist", mode: "add" }, { name: "old-way", mode: "off" }, { name: "review", mode: "off" }, { name: "review", mode: "add", rev: "abc1234" }],
    });
    expect(parseConfig("role=source")).toEqual({ label: "", role: { source: true } });
    expect(parseConfig("")).toEqual({ label: "" });
    expect(() => parseConfig("model=x")).toThrow(/不认识的配置项/);
  });
});

/**
 * Commands through the gate (agents/command-gate.ts), with a real server and the generated wrapper:
 * an ask run's command is recorded with its output; an evaluation arm's is answered from the
 * recording and the real program is never started.
 */
describe.skipIf(win)("guarded commands: recorded when run, replayed without running", () => {
  let app: App;
  let server: FastifyInstance;
  let realDir: string;
  let counter: string;
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const exec = (args: string[], token: string) =>
    new Promise<{ code: number | null; out: string; err: string }>((done) => {
      const guarded = syncCommandGate(app.home, app.config.security.commandRules);
      const p = spawn("acmectl", args, { env: { ...process.env, OMEM_URL: app.baseUrl, OMEM_TOKEN: token, [pathKey]: [guarded, realDir, process.env[pathKey]].filter(Boolean).join(delimiter) } });
      let out = "";
      let err = "";
      p.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
      p.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
      p.on("close", (code) => done({ code, out, err }));
    });
  const ran = () => (existsSync(counter) ? readFileSync(counter, "utf8").trim().split("\n").length : 0);

  beforeAll(async () => {
    app = await testApp();
    realDir = mkdtempSync(join(tmpdir(), "omem-acme-"));
    counter = join(realDir, "ran.log");
    writeFileSync(join(realDir, "acmectl"), `#!/bin/sh\necho "$@" >> "${counter}"\necho REAL "$@"\necho warn >&2\nexit 3\n`);
    chmodSync(join(realDir, "acmectl"), 0o755);
    await saveOperationRules(app, migrateCommands([commandRuleSchema.parse({ command: "acmectl", args: "^deploy", action: "approve", waitSeconds: 5 })]));
    server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  });
  afterAll(async () => { await server?.close(); });

  it("keeps the output and exit code of a command an ask run ran, and gives them back to a re-run that asks the same", async () => {
    const asked = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "问", input: {} });
    const token = issueToolToken({ userId: "owner", runId: asked.id, spaceId: "personal", spaces: null, tools: null, actor: "agent" });
    const live = await exec(["status", "--env", "prod"], token);
    // The agent may see one [omem] line after a failure (command-trouble.ts); the recording keeps the command's own output.
    expect(live, live.err).toMatchObject({ code: 3, out: "REAL status --env prod\n" });
    expect(live.err).toMatch(/^warn\n(\[omem\] .*\n)?$/);
    expect(ran()).toBe(1);
    // The wrapper reports after the command ends.
    const until = Date.now() + 5000;
    while (!readTape(app, asked.id)?.length && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    const tape = readTape(app, asked.id)!;
    expect(tape).toHaveLength(1);
    expect(tape[0]).toMatchObject({ t: "command", name: "acmectl", args: ["status", "--env", "prod"], text: "REAL status --env prod\n", stderr: "warn\n", code: 3 });

    const arm = await createRun(app, { userId: "owner", kind: "eval-arm", spaceId: "personal", title: "重答", input: {} });
    const replay = new TapeReplay(tape);
    const armToken = issueToolToken({ userId: "owner", runId: arm.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", view: { asOf: at(-1), tape: replay } });
    expect(await exec(["status", "--env=prod"], armToken)).toEqual({ code: 3, out: "REAL status --env prod\n", err: "warn\n" });
    const miss = await exec(["status", "--env", "staging"], armToken);
    expect(miss.code).toBe(1);
    expect(miss.out).toBe("");
    expect(miss.err).toContain(NO_DATA);
    // A command that would wait for the owner's approval is not asked about either: it has no data, and that is all.
    const guardedMiss = await exec(["deploy", "prod"], armToken);
    expect(guardedMiss.code).toBe(1);
    expect(guardedMiss.err).toContain(NO_DATA);
    expect((await one<{ n: number }>(app.db, "select count(*) n from asks"))!.n).toBe(0);
    expect(ran()).toBe(1);
    expect(replay.misses.map((m) => (m.args as string[]).join(" "))).toEqual(["status --env staging", "deploy prod"]);
    // An arm's own commands are not recorded.
    expect(readTape(app, arm.id)).toBeNull();
  });
});

registerEvalReplay();
