import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { syncCommandGate } from "../src/agents/command-gate.ts";
import { saveOperationRules } from "../src/agents/operation-policy.ts";
import { REPLAY_TOOLS } from "../src/agents/replay.ts";
import { addRunEvent, createRun, getRun, listRuns, stopWorker, waitForRun } from "../src/agents/runs.ts";
import { addMessage, ensureConversation } from "../src/agents/threads.ts";
import { callTool, issueToolToken, toolList } from "../src/agents/tools.ts";
import type { App } from "../src/core/app.ts";
import { commandRuleSchema, migrateCommands } from "../src/core/config.ts";
import { all, one, run } from "../src/core/db.ts";
import { caseDir, caseHealth, caseMaterials, collectCase, collectNightly, defaultSet, deleteCase, getCase, loadFrozen, noteHealth, resolveSet, STALE_AFTER, updateCase } from "../src/evals/cases.ts";
import { evalRetrieval } from "../src/evals/retrieval.ts";
import { compareConfigs, evalTools, getEval, NEVER, parseConfig, scoringPoints } from "../src/evals/run.ts";
import { canonical, commandKey, HEAD_KEEP, LIVE_TOOLS, NO_DATA, parseTape, plainCommand, readTape, recordCommand, recordTool, sweepTapes, tapeFromEvents, tapePath, TapeReplay, toolKey, type TapeEntry } from "../src/evals/tape.ts";
import { answerMessageIds, previewCase } from "../src/evals/turns.ts";
import { remember } from "../src/context/memory/store.ts";
import { startServer } from "../src/app/http/server.ts";
import { deleteSource, upsertSource } from "../src/sources/store.ts";
import { deletePage, writePage } from "../src/wiki/store.ts";
import { readyHome, testApp as makeTestApp } from "./helpers.ts";

// File writes without creating library Git history.
vi.mock("../src/core/git.ts", async (original) => ({ ...await original<typeof import("../src/core/git.ts")>(), ensureLibraryRepo: () => {}, commitLibrary: () => null }));

const cleanupApps: App[] = [];
function testApp() { const app = makeTestApp(); cleanupApps.push(app); return app; }
afterAll(async () => {
  stopWorker();
  for (const app of cleanupApps) app.db.close();
  await new Promise((r) => setTimeout(r, 500));
  for (const app of cleanupApps) {
    try { rmSync(app.home, { recursive: true, force: true }); }
    catch { console.log(`Temporary test directory awaiting process exit: ${app.home}`); }
  }
}, 60000);

const win = process.platform === "win32";
const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
const FAKE = { id: "fake", transport: "acp" as const, command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: {}, idleTimeoutMs: 600_000 };

/** An answered question an hour ago (or `minutesAgo`), as the conversation and the run record it. */
function pastAsk(app: App, question: string, answer: string, opts: { minutesAgo?: number; conv?: string; meta?: Record<string, unknown> } = {}) {
  const conv = opts.conv ?? ensureConversation(app, { spaceId: "personal" });
  const q = addMessage(app, conv, "user", question, null, opts.meta);
  const r = createRun(app, { kind: "ask", spaceId: "personal", title: question, input: { conversationId: conv, messageIds: [q] } });
  const reply = addMessage(app, conv, "assistant", answer, r.id);
  const t = at(-(opts.minutesAgo ?? 60));
  run(app.db, "update messages set created_at = ? where id = ?", t, q);
  const answeredAt = new Date(Date.parse(t) + 60_000).toISOString();
  run(app.db, "update messages set created_at = ? where id = ?", answeredAt, reply);
  run(app.db, "update runs set status = 'done', created_at = ?, started_at = ?, finished_at = ?, output = ?, ai = ? where id = ?", t, t, answeredAt, JSON.stringify({ answer }), JSON.stringify({ profile: "fake", model: "m1", effort: "medium" }), r.id);
  return { runId: r.id, conv, asOf: t, messageId: q };
}
/** A source that was in the library well before the questions. */
function oldSource(app: App, uri: string, title: string, text: string) {
  const s = upsertSource(app, { spaceId: "personal", kind: "doc", uri, title, text });
  run(app.db, "update sources set captured_at = ?, updated_at = ? where id = ?", at(-5000), at(-5000), s.id);
  return s.id;
}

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
    const app = testApp();
    const id = oldSource(app, "plan.md", "约定", `每周四下午三点和小王同步项目 A 进度。\n${"补充说明。".repeat(1000)}`);
    const asked = createRun(app, { kind: "ask", spaceId: "personal", title: "问", input: {} });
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

    const other = createRun(app, { kind: "ingest", spaceId: "personal", title: "整理", input: {} });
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

  it("keeps JWTs out of command tapes and event previews, without making redacted commands replayable", () => {
    const app = testApp();
    const r = createRun(app, { kind: "ask", spaceId: "personal", title: "凭据", input: {} });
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
    addRunEvent(app, r.id, "status", { stdoutHead: jwt.slice(0, 200) });
    addRunEvent(app, r.id, "tool", { output: `error ${jwt}` });
    const rows = all<{ data: string }>(app.db, "select data from run_events where run_id=? and type in ('status','tool')", r.id);
    expect(rows.filter(row => row.data.includes("[REDACTED]")).length).toBe(2);
    expect(rows.some(row => row.data.includes(jwt.slice(0, 14)))).toBe(false);
  });

  it("rebuilds what it can from a run's events when there was no recording, and marks cut results as not replayable", () => {
    const app = testApp();
    const r = createRun(app, { kind: "ask", spaceId: "personal", title: "问", input: {} });
    const ev = (data: Record<string, unknown>) => addRunEvent(app, r.id, "tool", data);
    ev({ id: "t1", title: "mcp__omem__lark_read", status: "in_progress", input: { command: ["docs", "+fetch", "--doc", "d1"] } });
    ev({ id: "t1", title: "mcp__omem__lark_read", status: "completed", output: "文档正文" });
    ev({ id: "t2", title: "acmectl logs svc-a", kind: "execute", status: "in_progress", input: { command: "acmectl logs svc-a" } });
    ev({ id: "t2", title: "acmectl logs svc-a", kind: "execute", status: "completed", output: `…${"x".repeat(3000)}` });
    const tape = tapeFromEvents(app, r.id, new Set(["acmectl"]), () => false);
    expect(tape.map((e) => [e.t, e.name, !!e.partial])).toEqual([["tool", "lark_read", true], ["command", "acmectl", true]]);
    const replay = new TapeReplay(tape);
    expect(replay.tool("lark_read", { command: ["docs", "+fetch", "--doc", "d1"] }).text).toBe("文档正文");
    // Only the end of the output survived: that is not what the command returned.
    expect(replay.command("acmectl", ["logs", "svc-a"]).code).toBe(1);
  });
});

function statMode(file: string) {
  return statSync(file).mode & 0o777;
}

describe("collecting a case: the evidence is frozen, and stands in only for what changed", () => {
  const app = testApp();
  const text = "每周四下午三点和小王同步项目 A 进度。\n会后由小林发纪要。";
  let sourceId = "";
  let memId = "";
  let caseId = "";
  let base: ReturnType<typeof pastAsk>;
  const view = (id: string) => {
    const { pack, tape } = loadFrozen(app, id);
    const c = getCase(app, id);
    return { ctx: { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const, userId: "owner", view: { asOf: c.asOf, cache: new Map(), frozen: pack, tape: new TapeReplay(tape) } }, pack, tape, c };
  };

  it("keeps the question, the cited evidence with its version, and the recording, under a stable id", async () => {
    sourceId = oldSource(app, "plan.md", "同步约定", text);
    const mem = remember(app, { spaceId: "personal", kind: "fact", content: "小林负责项目 A 的会议纪要。" });
    memId = mem.id;
    run(app.db, "update memories set created_at = ? where id = ?", at(-3000), memId);
    base = pastAsk(app, "和小王什么时候同步项目 A", `每周四下午三点，见 [同步约定](src:${sourceId}#L1-L1)；纪要由小林发（mem:${memId}）。`);
    recordTool(app, base.runId, "search", { query: "和小王什么时候同步" }, { text: "1. 同步约定", isError: false }, 12, false);
    recordTool(app, base.runId, "read_source", { source: sourceId }, { text, isError: false }, 8, false);
    recordTool(app, base.runId, "lark_read", { command: ["calendar", "+agenda", "--day", "thu"] }, { text: "周四 15:00 项目 A 周会", isError: false }, 300, false);
    recordCommand(app, base.runId, { command: "acmectl", args: ["oncall", "--team", "a"], code: 0, stdout: "小王\n", stderr: "" });

    const c = await collectCase(app, base.runId, { by: "owner", reference: "每周四下午三点。", rubric: ["说出每周四下午三点", "引用了约定原文"], tags: ["项目 A"] });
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
    expect(frozen.hash).toBe(one<{ hash: string }>(app.db, "select hash from sources where id = ?", sourceId)!.hash);
    expect(JSON.parse(readFileSync(join(dir, "memories.json"), "utf8"))[0]).toMatchObject({ id: memId, role: "cited" });
    expect(parseTape(readFileSync(join(dir, "tape.jsonl"), "utf8"))).toHaveLength(4);
    expect(JSON.parse(readFileSync(join(dir, "case.json"), "utf8")).id).toBe(c.id);

    // The same answer is one case; other kinds of runs are refused in plain words.
    await expect(collectCase(app, base.runId, { by: "owner" })).rejects.toThrow(/已经在评测集里/);
    const other = createRun(app, { kind: "ingest", spaceId: "personal", title: "整理", input: {} });
    await expect(collectCase(app, other.id, { by: "owner" })).rejects.toThrow(/只能把助手回答过的问答/);
  });

  it("while the library still has the evidence as it was, a re-run reads the library", async () => {
    const { ctx, pack, tape, c } = view(caseId);
    expect(caseHealth(app, c, pack, tape)).toEqual({ health: "stable", notes: [] });
    const r = await callTool(ctx, "read_source", { source: sourceId });
    expect(r.text).toContain("每周四下午三点");
    expect(r.text).not.toContain("冻结");
    expect(pack.used.size).toBe(0);
  });

  it("a source rewritten since is read from the frozen copy and said to be one; search still only finds what today's index has", async () => {
    upsertSource(app, { spaceId: "personal", kind: "doc", uri: "plan.md", title: "同步约定", text: "改成每周二上午十点同步，地点在三楼。" });
    const { ctx, pack, tape, c } = view(caseId);
    expect(pack.sourceStanding(app, sourceId)).toBe("frozen");
    const health = caseHealth(app, c, pack, tape);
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
    expect(caseMaterials(app, caseId).sources[0]).toMatchObject({ id: sourceId, standing: "frozen", role: "cited" });
  });

  it("a removed source is read from the frozen copy too; one that was never frozen makes the case drift", async () => {
    deleteSource(app, sourceId);
    const { ctx, pack, tape, c } = view(caseId);
    expect((await callTool(ctx, "read_source", { source: sourceId })).text).toContain("会后由小林发纪要。");
    expect(caseHealth(app, c, pack, tape).health).toBe("frozen");
    rmSync(join(caseDir(app, caseId), "sources", `${sourceId}.json`));
    const bare = loadFrozen(app, caseId);
    const health = caseHealth(app, c, bare.pack, bare.tape);
    expect(health.health).toBe("drifted");
    expect(health.notes.join()).toContain("没有冻结到");
  });

  it("everything that is not a library read is answered from the recording and never carried out", async () => {
    const { ctx } = view(caseId);
    const tape = ctx.view.tape;
    expect(await callTool(ctx, "lark_read", { command: ["calendar", "+agenda", "--day", " thu "] })).toEqual({ text: "周四 15:00 项目 A 周会", isError: false });
    const miss = await callTool(ctx, "lark_read", { command: ["calendar", "+agenda", "--day", "fri"] });
    expect(miss.isError).toBe(true);
    expect(miss.text).toContain(NO_DATA);
    // A tool that would change something gets the same answer: there is no path to the real one.
    const rules = one<{ n: number }>(app.db, "select count(*) n from rules")!.n;
    expect((await callTool(ctx, "list_rules", {})).text).toContain(NO_DATA);
    expect((await callTool({ ...ctx, shadow: { parentRunId: "r-none" } }, "remember", { content: "不该写进去", kind: "fact" })).text).not.toContain("已记住");
    expect(one<{ n: number }>(app.db, "select count(*) n from memories where content = '不该写进去'")!.n).toBe(0);
    expect(one<{ n: number }>(app.db, "select count(*) n from rules")!.n).toBe(rules);
    expect(tape.misses.map((m) => m.name)).toEqual(["lark_read", "list_rules"]);
  });

  it("a case that keeps drifting leaves the default set, unless the owner pinned it; edits and deletion are the owner's", async () => {
    let c = getCase(app, caseId);
    for (let i = 0; i < STALE_AFTER; i++) {
      noteHealth(app, c, "drifted");
      c = getCase(app, caseId);
    }
    expect(c).toMatchObject({ status: "stale", driftStreak: STALE_AFTER });
    expect(defaultSet(app).map((x) => x.id)).not.toContain(caseId);
    expect(resolveSet(app, "all").map((x) => x.id)).toContain(caseId);
    c = await updateCase(app, caseId, { status: "active", pinned: true, rubric: ["说出每周四下午三点"], reference: "" });
    expect(c).toMatchObject({ status: "active", driftStreak: 0, pinned: true, reference: "", rubric: [{ id: 1, text: "说出每周四下午三点" }] });
    for (let i = 0; i < STALE_AFTER; i++) noteHealth(app, getCase(app, caseId), "drifted");
    expect(getCase(app, caseId).status).toBe("active");
    noteHealth(app, getCase(app, caseId), "stable");
    expect(getCase(app, caseId).driftStreak).toBe(0);
    expect(resolveSet(app, "tag:项目 A").map((x) => x.id)).toEqual([caseId]);

    deleteCase(app, caseId);
    expect(existsSync(caseDir(app, caseId))).toBe(false);
    expect(() => getCase(app, caseId)).toThrow(/没有这道评测题/);
    // The answer can be collected again; the deleted one keeps its id for old results.
    expect((await collectCase(app, base.runId, { by: "owner" })).id).not.toBe(caseId);
  });

  it("says what could not be frozen instead of refusing: the case is kept and marked incomplete", async () => {
    const gone = oldSource(app, "gone.md", "旧排期", "项目 A 在三月发布。");
    const q = pastAsk(app, "项目 A 什么时候发布", `三月，见 [旧排期](src:${gone}#L1-L1)。`, { minutesAgo: 90 });
    addRunEvent(app, q.runId, "tool", { id: "t1", title: "mcp__omem__lark_read", status: "in_progress", input: { command: ["docs", "+fetch", "--doc", "d9"] } });
    addRunEvent(app, q.runId, "tool", { id: "t1", title: "mcp__omem__lark_read", status: "completed", output: `…${"正文".repeat(1500)}` });
    deleteSource(app, gone);
    const c = await collectCase(app, q.runId, { by: "owner" });
    expect(c.complete).toBe(false);
    expect(c.missing).toEqual([expect.stringContaining("早于工具录像"), expect.stringContaining("《旧排期》已经移除")]);
    expect(c.materials).toMatchObject({ tape: "events", calls: { lost: 1 }, sources: 0 });
    const { pack, tape } = loadFrozen(app, c.id);
    expect(caseHealth(app, c, pack, tape).health).toBe("drifted");
    expect(scoringPoints(c)).toEqual([]);
  });
});

describe("collecting a session", () => {
  it("walks both ways from the middle, respects gaps, steps over background runs, and includes absorbed messages", async () => {
    const app = testApp();
    const earlier = pastAsk(app, "前一段的话", `前一段的长回答${"甲".repeat(1800)}末尾`, { minutesAgo: 600, meta: { asker: "小林" } });
    const first = pastAsk(app, "查一下出库状态", "还缺时间。", { conv: earlier.conv, minutesAgo: 100, meta: { asker: "小林" } });
    const middle = pastAsk(app, "继续查一下", "读到了处理记录。", { conv: earlier.conv, minutesAgo: 80 });
    const joined = pastAsk(app, "这张图也请看看 [图片1]", "", { conv: earlier.conv, minutesAgo: 79, meta: { asker: "小王", attachments: [{ label: "图片1", filename: "示例.png", name: "aabbccddeeff0011.png", kind: "image" }] } });
    run(app.db, "delete from messages where run_id = ?", joined.runId);
    run(app.db, "update messages set run_id = ? where id = ?", middle.runId, joined.messageId);
    run(app.db, "update runs set status = 'cancelled', output = ? where id = ?", JSON.stringify({ steeredInto: middle.runId }), joined.runId);
    run(app.db, "update runs set output = json_set(output, '$.steered', json(?)) where id = ?", JSON.stringify([joined.messageId]), middle.runId);
    run(app.db, "insert into feedback(id, channel, message_id, run_id, actor_id, actor_kind, emoji, polarity, at) values('fb-session', 'lark', 'om_demo', ?, 'owner', 'owner', 'ThumbsDown', 'negative', ?)", first.runId, at(-90));
    const lastAnswer = `原回答全文：${"乙".repeat(2000)}末尾`;
    const last = pastAsk(app, "再看一下凭据", lastAnswer, { conv: earlier.conv, minutesAgo: 60 });
    const wake = createRun(app, { kind: "ask", title: "唤醒", input: { conversationId: earlier.conv, wake: true } });
    run(app.db, "update runs set status = 'done', created_at = ? where id = ?", at(-50), wake.id);
    const next = pastAsk(app, "另一个问题", "另一个答案", { conv: earlier.conv, minutesAgo: 40 });

    const preview = previewCase(app, middle.runId, {}, "owner");
    expect(preview.kind).toBe("session");
    expect(preview.suggested).toEqual({ from: 0, to: 3 });
    // The wake between the last two questions is not a question: the stretch goes on past it.
    expect(preview.turns.map((t) => [t.runId, t.asker])).toEqual([[first.runId, "小林"], [middle.runId, "本人"], [last.runId, "本人"], [next.runId, "本人"]]);
    expect(preview.turns[2].answer).toBe(lastAnswer.slice(0, 200));
    expect(previewCase(app, joined.runId, { from: joined.runId, to: last.runId }, "owner").turns.map((t) => t.runId)).toEqual([middle.runId, last.runId]);
    expect(previewCase(app, next.runId, {}, "owner").turns.map((t) => t.runId)).toEqual([first.runId, middle.runId, last.runId, next.runId]);
    expect(previewCase(app, earlier.runId, {}, "owner").kind).toBe("ask");
    expect(() => previewCase(app, middle.runId, { from: earlier.runId }, "owner")).toThrow(/起止运行/);
    expect(() => previewCase(app, middle.runId, { from: last.runId, to: first.runId }, "owner")).toThrow(/起止运行/);
    expect(() => previewCase(app, middle.runId, {}, "another-user")).toThrow(/没有这次运行/);

    const single = await collectCase(app, middle.runId, { by: "owner", scope: "turn" });
    const c = await collectCase(app, middle.runId, { by: "owner" });
    expect(c).toMatchObject({ kind: "session", question: "查一下出库状态", asOf: first.asOf, baseRunId: middle.runId });
    expect(c.context).toContain("小林（");
    expect(c.context).toContain("前一段的长回答" + "甲".repeat(1800) + "末尾");
    expect(c.context).not.toContain("查一下出库状态");
    expect(c.turns[1].question).toContain("小王：这张图也请看看 [图片1]");
    expect(c.turns[1].question).toContain("示例.png");
    expect(c.turns[0].original).toMatchObject({ said: "继续查一下", emoji: ["ThumbsDown"], ms: 60_000, ai: { profile: "fake", model: "m1" } });
    expect(c.turns[2].original.answer).toBe(lastAnswer);
    expect(getCase(app, single.id).kind).toBe("ask");
    await expect(collectCase(app, last.runId, { by: "owner", scope: "turn" })).rejects.toMatchObject({ status: 409, caseId: c.id });
  });

  it("lists a follow-up exactly six hours after the answer, but not one after that gap, and collects it only when asked", () => {
    const app = testApp();
    const first = pastAsk(app, "第一个问题", "第一个回答", { minutesAgo: 900 });
    const second = pastAsk(app, "跟上一轮", "第二个回答", { conv: first.conv, minutesAgo: 539 });
    const third = pastAsk(app, "另起一段", "第三个回答", { conv: first.conv, minutesAgo: 100 });
    const edge = new Date(Date.parse(first.asOf) + 361 * 60_000).toISOString();
    run(app.db, "update messages set created_at = ? where id = ?", edge, second.messageId);
    const preview = previewCase(app, first.runId, {}, "owner");
    expect(preview.turns.map((t) => t.runId)).toEqual([first.runId, second.runId]);
    // Six hours later is still pickable, but a pause that long usually means another matter.
    expect(preview.suggested).toEqual({ from: 0, to: 0 });
    expect(preview.kind).toBe("ask");
    expect(previewCase(app, first.runId, { to: second.runId }, "owner").turns.map((t) => t.runId)).toEqual([first.runId, second.runId]);
    expect(previewCase(app, second.runId, {}, "owner").suggested).toEqual({ from: 1, to: 1 });
    expect(previewCase(app, third.runId, {}, "owner").turns.map((t) => t.runId)).toEqual([third.runId]);
  });

  it("does not give a configuration the original answers through the indexed conversation", async () => {
    const app = testApp();
    const first = pastAsk(app, "物流查询", "这一句是原回答，不能给重答看。\n原回答续行。", { minutesAgo: 90 });
    const second = pastAsk(app, "再查仓库", "原答二", { conv: first.conv, minutesAgo: 30 });
    const source = one<{ id: string }>(app.db, "select id from sources where uri = ?", `conversation:${first.conv}`)!;
    run(app.db, "update sources set captured_at = ? where id = ?", at(-120), source.id);
    const ctx = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const, userId: "owner", view: { asOf: second.asOf, hideMessages: answerMessageIds(app, [first.runId, second.runId]) } };
    const read = await callTool(ctx, "read_source", { source: source.id });
    expect(read.text).toContain("物流查询");
    expect(read.text).not.toContain("原回答续行");
    const [id] = ctx.view.hideMessages;
    expect((await callTool(ctx, "read_source", { source: `msg:${id}` })).text).toContain("重答时不提供");
  });

  it("unites the recordings and evidence without exposing later frozen content to an early round", async () => {
    const app = testApp();
    const before = oldSource(app, "stock.md", "库存", "最初的库存记录");
    const first = pastAsk(app, "货发出去了吗", `还要查 [库存](src:${before}#L1)。`, { minutesAgo: 120 });
    const later = oldSource(app, "shipped.md", "发货", "发货记录");
    run(app.db, "update sources set captured_at = ?, updated_at = ? where id = ?", at(-90), at(-90), later);
    const chat = upsertSource(app, { spaceId: "personal", kind: "conversation", uri: "demo-conversation", title: "出库对话", text: `[${at(-130).slice(0, 16).replace("T", " ")}] 已拣货\n[${at(-90).slice(0, 16).replace("T", " ")}] 已出库\n这一行跟随第二条消息` });
    run(app.db, "update sources set captured_at = ?, updated_at = ? where id = ?", at(-150), at(-80), chat.id);
    const mem = remember(app, { spaceId: "personal", kind: "fact", content: "这个批次已送到站点。" });
    run(app.db, "update memories set created_at = ? where id = ?", at(-90), mem.id);
    writePage(app, "personal", "outbound", { meta: { title: "出库纪要" }, body: "这一批已经送到站点。" });
    run(app.db, "update pages set updated_at = ? where id = 'personal/outbound'", at(-90));
    const second = pastAsk(app, "中午那次呢", `已发货 [发货](src:${later}#L1) [聊天](src:${chat.id}#L2-L3)，见 mem:${mem.id}。`, { conv: first.conv, minutesAgo: 60 });
    recordTool(app, first.runId, "read_source", { source: before }, { text: "库存记录", isError: false }, 10, false);
    recordTool(app, second.runId, "list_rules", {}, { text: "该时段已出库", isError: false }, 10, false);
    recordTool(app, second.runId, "read_page", { page: "personal/outbound" }, { text: "出库纪要", isError: false }, 10, false);
    const c = await collectCase(app, second.runId, { by: "owner" });
    const { pack, tape } = loadFrozen(app, c.id);
    expect(c.materials.gold.sources.map((s) => s.id)).toEqual([before, later, chat.id]);
    expect([...pack.memories.keys()]).toEqual([mem.id]);
    expect([...pack.pages.keys()]).toEqual(["personal/outbound"]);
    expect(caseMaterials(app, c.id).calls.map((t) => [t.name, t.turn])).toEqual([["read_source", 1], ["list_rules", 2], ["read_page", 2]]);
    expect(new TapeReplay(tape).tool("list_rules", {}).text).toBe("该时段已出库");
    deleteSource(app, later);
    deleteSource(app, chat.id);
    run(app.db, "delete from memories where id = ?", mem.id);
    deletePage(app, "personal", "outbound");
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
  it("collects questions the owner reacted badly to or corrected, a few a night, marked as its own, once", () => {
    const app = testApp();
    const bad = pastAsk(app, "项目 A 的发布窗口是哪天", "周四。", { minutesAgo: 300 });
    run(app.db, "insert into feedback(id, channel, message_id, run_id, actor_id, actor_kind, emoji, polarity, at) values('fb1', 'lark', 'om_x', ?, 'u1', 'owner', 'ThumbsDown', 'negative', ?)", bad.runId, at(-290));
    const fine = pastAsk(app, "上周的周报写了吗", "写了，见周报。", { minutesAgo: 200 });
    const more = [1, 2, 3].map((i) => {
      const q = pastAsk(app, `第 ${i} 个被否定的问题是什么`, "不知道。", { minutesAgo: 100 + i });
      run(app.db, "insert into feedback(id, channel, message_id, run_id, actor_id, actor_kind, emoji, polarity, at) values(?, 'lark', ?, ?, 'u1', 'owner', 'ThumbsDown', 'negative', ?)", `fbm${i}`, `om_m${i}`, q.runId, at(-90));
      return q;
    });
    const first = collectNightly(app);
    expect(first.added).toHaveLength(3);
    const cases = all<{ base_run_id: string; added_by: string; signal: string; tags: string }>(app.db, "select base_run_id, added_by, signal, tags from eval_cases");
    expect(cases.every((c) => c.added_by === "assistant" && c.signal === "negative" && JSON.parse(c.tags).length === 1)).toBe(true);
    expect(cases.map((c) => c.base_run_id)).not.toContain(fine.runId);
    const second = collectNightly(app);
    expect(second.added).toHaveLength(1);
    expect(collectNightly(app).added).toHaveLength(0);
    const picked = new Set(all<{ base_run_id: string }>(app.db, "select base_run_id from eval_cases").map((c) => c.base_run_id));
    expect(picked).toEqual(new Set([bad.runId, ...more.map((m) => m.runId)]));
    // One the owner deleted does not come back the next night.
    const one_ = all<{ id: string }>(app.db, "select id from eval_cases limit 1")[0].id;
    deleteCase(app, one_);
    expect(collectNightly(app).added).toHaveLength(0);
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
    app = testApp();
    realDir = mkdtempSync(join(tmpdir(), "omem-acme-"));
    counter = join(realDir, "ran.log");
    writeFileSync(join(realDir, "acmectl"), `#!/bin/sh\necho "$@" >> "${counter}"\necho REAL "$@"\necho warn >&2\nexit 3\n`);
    chmodSync(join(realDir, "acmectl"), 0o755);
    saveOperationRules(app, migrateCommands([commandRuleSchema.parse({ command: "acmectl", args: "^deploy", action: "approve", waitSeconds: 5 })]));
    server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  });
  afterAll(async () => { await server?.close(); });

  it("keeps the output and exit code of a command an ask run ran, and gives them back to a re-run that asks the same", async () => {
    const asked = createRun(app, { kind: "ask", spaceId: "personal", title: "问", input: {} });
    const token = issueToolToken({ runId: asked.id, spaceId: "personal", spaces: null, tools: null, actor: "agent" });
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

    const arm = createRun(app, { kind: "eval-arm", spaceId: "personal", title: "重答", input: {} });
    const replay = new TapeReplay(tape);
    const armToken = issueToolToken({ runId: arm.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", view: { asOf: at(-1), tape: replay } });
    expect(await exec(["status", "--env=prod"], armToken)).toEqual({ code: 3, out: "REAL status --env prod\n", err: "warn\n" });
    const miss = await exec(["status", "--env", "staging"], armToken);
    expect(miss.code).toBe(1);
    expect(miss.out).toBe("");
    expect(miss.err).toContain(NO_DATA);
    // A command that would wait for the owner's approval is not asked about either: it has no data, and that is all.
    const guardedMiss = await exec(["deploy", "prod"], armToken);
    expect(guardedMiss.code).toBe(1);
    expect(guardedMiss.err).toContain(NO_DATA);
    expect(one<{ n: number }>(app.db, "select count(*) n from asks")!.n).toBe(0);
    expect(ran()).toBe(1);
    expect(replay.misses.map((m) => (m.args as string[]).join(" "))).toEqual(["status --env staging", "deploy prod"]);
    // An arm's own commands are not recorded.
    expect(readTape(app, arm.id)).toBeNull();
  });
});

/**
 * End to end over ACP (test/fake-acp-agent.ts, FAKE_MODE=eval): ask, collect, run two and three
 * configurations side by side, read the comparison. The original answer really searches, reads a
 * source, calls an outside tool and runs a guarded command; the re-runs read the library and get
 * the rest from the recording.
 */
describe.skipIf(win)("end to end: collect a question, re-run it under several configurations, compare", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-evals-"));
  const realDir = mkdtempSync(join(tmpdir(), "omem-acme-"));
  const counter = join(realDir, "ran.log");
  writeFileSync(join(realDir, "acmectl"), `#!/bin/sh\necho "$@" >> "${counter}"\necho "值班：小王"\n`);
  chmodSync(join(realDir, "acmectl"), 0o755);
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const oldPath = process.env[pathKey];
  process.env[pathKey] = [realDir, oldPath].join(delimiter);
  afterAll(() => { process.env[pathKey] = oldPath; });
  const agent = { transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")] };
  const planFile = join(home, "plan.json");
  const plan = (commands: string[][], sourceId = "") => JSON.stringify({ ...(sourceId ? { read: sourceId, cite: `src:${sourceId}#L1-L1` } : {}), calls: [{ tool: "list_rules" }], commands });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({
      security: { commandRules: [{ command: "acmectl", args: "^deploy", action: "approve" }] },
      agents: {
        default: "fake",
        roles: { "eval-judge": "fake-judge" },
        profiles: [
          { id: "fake", ...agent, env: { FAKE_MODE: "eval", FAKE_EVAL_PLAN_FILE: planFile, FAKE_PROMPT_LOG: join(home, "eval-prompts.jsonl") } },
          { id: "fake-other", ...agent, env: { FAKE_MODE: "eval", FAKE_EVAL_PLAN: plan([["oncall", "--team", "b"]]), FAKE_PROMPT_LOG: join(home, "other-prompts.jsonl") } },
          { id: "fake-judge", ...agent, env: { FAKE_MODE: "eval", FAKE_PROMPT_LOG: join(home, "judge-prompts.jsonl") } },
        ],
      },
    }),
  );
  const { boot } = await import("../src/main.ts");
  const { ask } = await import("../src/agents/jobs.ts");
  const { app, server } = await boot(readyHome(home), { port: 0, quiet: true, background: false });
  cleanupApps.push(app);
  afterAll(async () => { await server.close(); });
  const api = async <T>(method: string, path: string, body?: unknown) => {
    const res = await fetch(`${app.baseUrl}${path}`, { method, headers: body === undefined ? {} : { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const out = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(`${res.status} ${out.error}`);
    return out;
  };
  const ran = () => (existsSync(counter) ? readFileSync(counter, "utf8").trim().split("\n").length : 0);
  type Shown = { status: string; summary: { drifted: number; configs: { key: string; mean: number | null; scored: number; misses: number }[]; pairs: { a: string; b: string; aWins: number; bWins: number; ties: number }[] }; rows: { caseId: string; results: Record<string, { status: string; health: string; score: number | null; answer: string; misses: { name: string }[]; frozenUsed: string[]; runId: string; points: { id: number; verdict: string; text: string }[] }>; pairs: { a: string; b: string; verdict: string; agree: boolean }[] }[] };
  let sourceId = "";
  let caseId = "";
  let askRun = "";

  it("records the original answer's calls and collects it from the run", async () => {
    sourceId = oldSource(app, "plan.md", "同步约定", "每周四下午三点和小王同步项目 A 进度。");
    writeFileSync(planFile, plan([["oncall", "--team", "a"]], sourceId));
    const { runId } = await ask(app, { text: "和小王什么时候同步" });
    askRun = runId!;
    const original = await waitForRun(app, askRun);
    expect(original.status).toBe("done");
    expect(String(original.output.answer)).toContain("acmectl oncall --team a=0:值班：小王");
    expect(ran()).toBe(1);
    const tape = readTape(app, askRun)!;
    expect(tape.map((e) => `${e.t}:${e.name}`)).toEqual(["tool:search", "tool:read_source", "tool:list_rules", "command:acmectl"]);
    expect(tape[3]).toMatchObject({ args: ["oncall", "--team", "a"], text: "值班：小王\n", code: 0 });
    // Make the question older than the evaluation's own material.
    run(app.db, "update runs set created_at = ?, started_at = ? where id = ?", at(-30), at(-30), askRun);
    run(app.db, "update messages set created_at = ? where run_id = ? or id in (select value from json_each(json_extract((select input from runs where id = ?), '$.messageIds')))", at(-30), askRun, askRun);

    const c = await api<{ id: string; complete: boolean; materials: { tape: string; calls: Record<string, number>; gold: { sources: { id: string }[] } } }>("POST", "/api/evals/cases", { runId: askRun, rubric: ["说出每周四下午三点", "说明用了什么做法"] });
    caseId = c.id;
    expect(c).toMatchObject({ complete: true, materials: { tape: "recorded", calls: { live: 2, outside: 1, commands: 1, lost: 0 }, gold: { sources: [{ id: sourceId }] } } });
    const listed = await api<{ cases: { id: string; baseRunId: string }[] }>("GET", `/api/evals/cases?run=${askRun}`);
    expect(listed.cases.map((x) => x.id)).toEqual([caseId]);
    const shown = await api<{ health: { health: string }; calls: { name: string; how: string }[] }>("GET", `/api/evals/cases/${caseId}`);
    expect(shown.health.health).toBe("stable");
    expect(shown.calls.map((x) => [x.name, x.how])).toEqual([["search", "live"], ["read_source", "live"], ["list_rules", "replay"], ["acmectl", "replay"]]);
    expect(await api<{ title: string; text: string }>("GET", `/api/evals/cases/${caseId}/frozen?kind=source&ref=${sourceId}`)).toMatchObject({ title: "同步约定", text: "每周四下午三点和小王同步项目 A 进度。" });
    expect((await api<{ text: string; note: string }>("GET", `/api/evals/cases/${caseId}/frozen?kind=call&ref=3`))).toMatchObject({ text: expect.stringContaining("$ acmectl oncall --team a\n\n值班：小王"), note: "退出码 0" });
  }, 60000);

  it("measures retrieval on the case's evidence without an agent", async () => {
    const r = await evalRetrieval(app, { set: "default" });
    expect(r).toMatchObject({ cases: 1, withoutEvidence: 0, recall10: 1, recall50: 1, mrr10: 1, ndcg10: 1 });
    expect(r.rows[0]).toMatchObject({ caseId, gold: 1, found10: 1, firstAt: 1, missed: [] });
    expect((await api<{ cases: number; recall10: number }>("POST", "/api/evals/retrieval", { set: "default", rerank: false })).recall10).toBe(1);
  });

  it("runs the configurations side by side: outside calls come from the recording, points are scored, answers compared in both orders", async () => {
    const memories = one<{ n: number }>(app.db, "select count(*) n from memories")!.n;
    const started = await api<{ id: string; runId: string; cases: number; configs: { key: string; label: string }[] }>("POST", "/api/evals/runs", {
      set: "default",
      configs: [{ label: "现在的设置" }, { label: "新做法", note: "用新做法回答" }, { label: "换一种查法", ai: { profile: "fake-other" } }],
    });
    expect(started.configs.map((c) => c.key)).toEqual(["A", "B", "C"]);
    const done = await waitForRun(app, started.runId);
    expect(done.error).toBeNull();
    expect(done.status).toBe("done");
    const e = await api<Shown>("GET", `/api/evals/runs/${started.id}`);
    expect(e.status).toBe("done");
    const row = e.rows[0];
    expect(Object.keys(row.results).sort()).toEqual(["A", "B", "C"]);
    for (const k of ["A", "B", "C"]) expect(row.results[k], k).toMatchObject({ status: "done", health: "stable", frozenUsed: [] });
    // The recorded command and tool were given back; the real program did not run again.
    expect(row.results.A.answer).toContain("acmectl oncall --team a=0:值班：小王");
    expect(row.results.A.answer).toContain("read=材料");
    expect(row.results.A.misses).toEqual([]);
    expect(row.results.B.misses).toEqual([]);
    expect(row.results.C.answer).toMatch(/acmectl oncall --team b=1:.*当时没有这份数据/);
    expect(row.results.C.misses.map((m) => m.name)).toEqual(["acmectl"]);
    expect(ran()).toBe(1);
    // Rubric: “新做法” meets both points; without it the first is partial and the second missed.
    expect(row.results.B).toMatchObject({ score: 1, points: [{ id: 1, verdict: "met", text: "说出每周四下午三点" }, { id: 2, verdict: "met" }] });
    expect(row.results.A).toMatchObject({ score: 0.25, points: [{ id: 1, verdict: "partial" }, { id: 2, verdict: "missed" }] });
    expect(row.pairs.map((p) => [p.a, p.b, p.verdict, p.agree])).toEqual([["A", "B", "b", true], ["A", "C", "tie", true], ["B", "C", "a", true]]);
    expect(e.summary.configs.map((c) => [c.key, c.mean, c.scored, c.misses])).toEqual([["A", 0.25, 1, 0], ["B", 1, 1, 0], ["C", 0.25, 1, 1]]);
    expect(e.summary.pairs.find((p) => p.a === "A" && p.b === "B")).toMatchObject({ aWins: 0, bWins: 1, ties: 0 });

    // The arms and the judge's calls are children of the evaluation; nothing was written.
    const children = listRuns(app, { parentId: started.runId });
    expect(children.filter((r) => r.kind === "eval-arm")).toHaveLength(3);
    expect(children.filter((r) => r.kind === "eval-judge")).toHaveLength(3 + 3 * 2);
    expect(one<{ n: number }>(app.db, "select count(*) n from memories")!.n).toBe(memories);
    expect(readTape(app, row.results.A.runId)).toBeNull();
    expect(getRun(app, row.results.A.runId).output.misses).toBe(0);

    const cmp = await api<{ tally: Record<string, number>; rows: { better: string; by: string; points: { id: number; a: string; b: string }[] }[] }>("GET", `/api/evals/runs/${started.id}/compare?a=A&b=B`);
    expect(cmp.tally).toEqual({ a: 0, b: 1, tie: 0, none: 0 });
    expect(cmp.rows[0]).toMatchObject({ better: "b", by: "pair", points: [{ id: 1, a: "partial", b: "met" }, { id: 2, a: "missed", b: "met" }] });
    // Read the other way round, the same case goes to the other side.
    expect(compareConfigs(app, started.id, "B", "A").tally).toEqual({ a: 1, b: 0, tie: 0, none: 0 });
    await expect(api("GET", `/api/evals/runs/${started.id}/compare?a=A&b=A`)).rejects.toThrow(/400/);
  }, 180000);

  it("a configuration can carry another version of the assistant's instructions, give a skill with the task and leave one out", async () => {
    const { saveSkill } = await import("../src/agents/specs.ts");
    const { roleSourceText } = await import("../src/agents/builtin-roles.ts");
    saveSkill(app, { name: "checklist", description: "回答前先核对原文", body: "先核对原文再回答。", status: "active" });
    saveSkill(app, { name: "old-way", description: "旧的同步约定查法", body: "直接凭印象回答。", status: "active" });
    const { resolveConfigs } = await import("../src/evals/run.ts");
    const [resolved] = resolveConfigs(app, [{ label: "", skills: [{ name: "checklist", mode: "add" }, { name: "old-way", mode: "off" }], role: { source: true } }]);
    expect(resolved).toMatchObject({ key: "A", label: "源码版说明，+checklist，-old-way", ai: { profile: "fake" }, skills: [{ name: "checklist", mode: "add", text: "先核对原文再回答。" }, { name: "old-way", mode: "off" }] });
    expect(resolved.role!.text).toBe(roleSourceText("assistant"));
    expect(() => resolveConfigs(app, [{ label: "", ai: { profile: "nobody" } }])).toThrow(/没有这个后端/);
    expect(() => resolveConfigs(app, Array.from({ length: 5 }, () => ({ label: "" })))).toThrow(/最多 4 个配置/);

    const started = await api<{ id: string; runId: string }>("POST", "/api/evals/runs", {
      caseIds: [caseId],
      configs: [
        { label: "另一版说明", ai: { profile: "fake-other" }, role: { text: `${roleSourceText("assistant")}\n\n## 评测专用说明\n\n回答前先说明依据。` }, skills: [{ name: "checklist", mode: "add" }, { name: "old-way", mode: "off" }] },
        { label: "同一个后端，现在的说明", ai: { profile: "fake-other" } },
      ],
    });
    expect((await waitForRun(app, started.runId)).status).toBe("done");
    const prompts = readFileSync(join(home, "other-prompts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string);
    const [last, plain] = [prompts.slice(-2).find((x) => x.includes("## 评测专用说明"))!, prompts.slice(-2).find((x) => !x.includes("## 评测专用说明"))!];
    expect(last).toContain("回答前先说明依据。");
    expect(last).toContain("这次多给你一份做法（技能「checklist」）。适用就照着做，不适用就忽略：\n\n先核对原文再回答。");
    expect(last).toContain("这次重答优先用外部查询的录像");
    expect(last).toContain("“实时查询”可能查到提问之后的数据");
    expect(last).not.toContain("旧的同步约定查法");
    // The other arm, on the same backend at the same time, ran on the assistant's own instructions with the skill in its list.
    expect(plain).toContain("旧的同步约定查法");
    expect(plain).not.toContain("这次多给你一份做法");
    // What the evaluation stored names the version, not the text.
    const shown = await api<{ configDetails: { role?: { custom?: boolean; text?: string }; skills?: { name: string; text?: string }[] }[] }>("GET", `/api/evals/runs/${started.id}`);
    expect(shown.configDetails[0]).toMatchObject({ role: { custom: true }, skills: [{ name: "checklist", mode: "add" }, { name: "old-way", mode: "off" }] });
    expect(JSON.stringify(shown.configDetails)).not.toContain("评测专用说明");
  }, 120000);

  it("after the cited source is rewritten, the next evaluation reads the frozen copy and says so on the result", async () => {
    upsertSource(app, { spaceId: "personal", kind: "doc", uri: "plan.md", title: "同步约定", text: "改成每周二上午十点同步。" });
    const started = await api<{ id: string; runId: string }>("POST", "/api/evals/runs", { caseIds: [caseId], configs: [{ label: "现在的设置" }] });
    expect((await waitForRun(app, started.runId)).status).toBe("done");
    const e = await api<Shown>("GET", `/api/evals/runs/${started.id}`);
    const r = e.rows[0].results.A;
    expect(r).toMatchObject({ status: "done", health: "frozen", frozenUsed: [`src:${sourceId}`] });
    expect(r.answer).toContain("每周四下午三点和小王同步项目 A 进度。");
    expect(r.answer).not.toContain("每周二");
    expect(e.rows[0].pairs).toEqual([]);
  }, 120000);

  it("a case whose evidence is gone with no copy is not run or scored this time", async () => {
    rmSync(join(caseDir(app, caseId), "sources", `${sourceId}.json`));
    deleteSource(app, sourceId);
    const before = ran();
    const started = await api<{ id: string; runId: string }>("POST", "/api/evals/runs", { caseIds: [caseId], configs: [{ label: "现在的设置" }, { label: "新做法", note: "用新做法回答" }] });
    expect((await waitForRun(app, started.runId)).status).toBe("done");
    const e = await api<Shown>("GET", `/api/evals/runs/${started.id}`);
    expect(Object.values(e.rows[0].results).map((r) => [r.status, r.health, r.score])).toEqual([["skipped", "drifted", null], ["skipped", "drifted", null]]);
    expect(e.summary.drifted).toBe(1);
    expect(e.summary.configs.every((c) => c.scored === 0 && c.mean === null)).toBe(true);
    expect(listRuns(app, { parentId: started.runId })).toHaveLength(0);
    expect(getCase(app, caseId).driftStreak).toBe(1);
    expect(ran()).toBe(before);
  }, 60000);

  it("replays a session with each configuration's own answers, then stops when the judge confirms the conclusion", async () => {
    const first = pastAsk(app, "出库了吗？", "原答一：未查到记录", { minutesAgo: 70, meta: { asker: "小林" } });
    const second = pastAsk(app, "请按上午十点查。", "原答二：暂时无法确定", { conv: first.conv, minutesAgo: 55 });
    const third = pastAsk(app, "再看这条凭据。", "原答三：已确认出库", { conv: first.conv, minutesAgo: 40 });
    const ids = [first.runId, second.runId, third.runId];
    const preview = await api<ReturnType<typeof previewCase>>("GET", `/api/evals/cases/preview?runId=${second.runId}`);
    expect(preview).toMatchObject({ kind: "session", runId: second.runId });
    expect(preview.turns.map((t) => t.runId)).toEqual(ids);
    const before = await api<{ cases: unknown[] }>("GET", `/api/evals/cases?run=${first.runId}`);
    expect(before.cases).toEqual([]);
    recordTool(app, second.runId, "list_rules", {}, { text: "录于第二轮", isError: false }, 10, false);
    recordTool(app, third.runId, "list_rules", {}, { text: "录于第三轮", isError: false }, 10, false);
    writeFileSync(planFile, JSON.stringify({ calls: [{ tool: "list_rules" }] }));
    const c = await api<Awaited<ReturnType<typeof collectCase>>>("POST", "/api/evals/cases", { runId: second.runId });
    expect(c.original.resolvedAt).toBeUndefined();
    const listed = await api<{ cases: { id: string; turnCount: number }[] }>("GET", `/api/evals/cases?run=${third.runId}`);
    expect(listed.cases.map((x) => [x.id, x.turnCount])).toEqual([[c.id, 3]]);
    const conflict = await fetch(`${app.baseUrl}/api/evals/cases`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: first.runId }) });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ caseId: c.id });

    const runEval = async (configs: { label: string; note?: string }[]) => {
      const started = await api<{ id: string; runId: string }>("POST", "/api/evals/runs", { caseIds: [c.id], configs });
      expect((await waitForRun(app, started.runId)).status).toBe("done");
      return { ...started, evaluation: getEval(app, started.id), children: listRuns(app, { parentId: started.runId }) };
    };
    const full = await runEval([{ label: "无参考" }]);
    expect(full.evaluation.rows[0].results.A).toMatchObject({ status: "done", turns: 3, resolvedAt: null, resolutionChecked: false });
    expect(full.children.filter((r) => r.kind === "eval-arm")).toHaveLength(3);
    expect(full.children.filter((r) => r.input.mode === "resolution")).toHaveLength(0);
    const checked = await api<Awaited<ReturnType<typeof updateCase>>>("PATCH", `/api/evals/cases/${c.id}`, { reference: "已确认出库" });
    expect(checked.original.resolvedAt).toBe(3);
    expect(listRuns(app, { kind: "eval-judge" }).filter((r) => r.input.caseId === c.id && r.input.mode === "original-resolution")).toHaveLength(1);
    expect((await api<{ case: typeof c }>("GET", `/api/evals/cases/${c.id}`)).case).toMatchObject({ original: { resolvedAt: 3 }, turns: ids.map((runId) => ({ runId })) });
    writeFileSync(join(home, "eval-prompts.jsonl"), "");
    const rated = await runEval([{ label: "两轮", note: "在第 2 轮得出结论" }, { label: "一轮", note: "在第 1 轮得出结论" }, { label: "还没查到" }]);
    const row = rated.evaluation.rows[0];
    expect(row.results.A).toMatchObject({ status: "done", turns: 2, resolvedAt: 2, resolutionChecked: true, answer: expect.stringContaining("录于第三轮") });
    expect(row.results.B).toMatchObject({ status: "done", turns: 1, resolvedAt: 1, resolutionChecked: true, answer: expect.stringContaining("录于第二轮") });
    expect(row.results.C).toMatchObject({ status: "done", turns: 3, resolvedAt: null, resolutionChecked: true });
    expect(row.pairs.find((p) => p.a === "A" && p.b === "B")).toMatchObject({ verdict: "b", agree: true });
    expect(rated.evaluation.summary?.configs.map((x) => [x.meanResolvedAt, x.resolutionRate, x.resolutionCases])).toEqual([[2, 1, 1], [1, 1, 1], [null, 0, 1]]);
    expect(compareConfigs(app, rated.id, "A", "B")).toMatchObject({ a: { meanResolvedAt: 2, resolutionRate: 1 }, b: { meanResolvedAt: 1, resolutionRate: 1 }, rows: [{ a: { turns: 2, resolvedAt: 2 }, b: { turns: 1, resolvedAt: 1 } }] });
    expect(rated.children.filter((r) => r.kind === "eval-arm").map((r) => [r.input.turn, r.input.asOf, r.input.baseRunId])).toEqual(expect.arrayContaining([[1, first.asOf, first.runId], [2, second.asOf, second.runId], [3, third.asOf, third.runId]]));
    expect(rated.children.filter((r) => r.kind === "eval-arm")).toHaveLength(6);
    expect(rated.children.filter((r) => r.input.mode === "resolution")).toHaveLength(6);
    const prompts = readFileSync(join(home, "eval-prompts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string);
    const secondA = prompts.find((p) => p.includes("这是第 2 轮。") && p.includes("在第 2 轮得出结论"))!;
    expect(secondA).toContain("# 到目前为止的对话");
    expect(secondA).toContain("小林：出库了吗？");
    expect(secondA).toContain("list_rules=录于第二轮");
    expect(secondA).toContain("请按上午十点查。");
    expect(secondA).not.toContain("原答一");
    expect(secondA).not.toContain("再看这条凭据。");
  }, 180000);

  it("judges the original sequence at collection when a reference is supplied, then clears a removed reference", async () => {
    const first = pastAsk(app, "发货了吗", "已确认出库", { minutesAgo: 60 });
    const second = pastAsk(app, "几点？", "十点。", { conv: first.conv, minutesAgo: 30 });
    const c = await api<Awaited<ReturnType<typeof collectCase>>>("POST", "/api/evals/cases", { runId: second.runId, reference: "已确认出库" });
    expect(c.original.resolvedAt).toBe(1);
    const edited = await updateCase(app, c.id, { reference: "" });
    expect(edited.original.resolvedAt).toBeUndefined();
  }, 30000);

  it("refuses to start without a judge, and keeps the routes to the owner", async () => {
    const roles = app.config.agents.roles;
    app.config.agents.roles = {};
    await expect(api("POST", "/api/evals/runs", { caseIds: [caseId], configs: [{ label: "" }] })).rejects.toThrow(/先给评判选模型/);
    app.config.agents.roles = roles;
    const { ROUTE_RULES } = await import("../src/auth/routes.ts");
    for (const [route, rule] of Object.entries(ROUTE_RULES)) if (route.includes("/api/evals")) expect(rule, route).toBe("owner");
    expect(Object.keys(ROUTE_RULES).filter((r) => r.includes("/api/evals")).length).toBe(14);
  });
});
