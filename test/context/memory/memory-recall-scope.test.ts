import { seqMap } from "../../../src/core/seq.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { roleNames, upkeepRoles } from "../../../src/core/config.ts";
import { all, run, dbTurn } from "../../../src/core/db.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { lessonsForTask, lessonIdsForTask, prepareRun, runRole } from "../../../src/kernel/agent/run/runner.ts";
import { agentSpecSchema } from "../../../src/kernel/agent/prompt/specs.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { createRun, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { boot } from "../../../src/main.ts";
import { ensureFolder, ownFolderNote } from "../../../src/context/memory/folders.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { markUsed, memoriesWithRecall, recallPurpose, recallStats, recordRecalls } from "../../../src/context/memory/recall-stats.ts";
import { idleMemories } from "../../../src/kernel/agent/run/idle-memories.ts";
import { embedPending, embedPendingRows, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { readProcess, SearchTimeout } from "../../../src/context/search/read-process.ts";
import { fakeEmbedder, testApp, readyHome } from "../../helpers.ts";

type TestApp = Awaited<ReturnType<typeof testApp>>;
const apps: TestApp[] = [];
async function setup() {
  const app = await testApp();
  apps.push(app);
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.default = "fake";
  app.config.agents.profiles = [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: {}, idleTimeoutMs: 60000 }];
  return app;
}
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); setEmbedderForTests(null); });
const spec = (tools = ["recall"]) => ({ ...agentSpecSchema.parse({ name: "investigator", description: "发布排查", tools }), prompt: "检查发布约定。" });
const task = (tools?: string[]) => ({ userId: "owner", role: "assistant" as const, spec: spec(tools), spaceId: "personal", task: "项目 A 周二发布前跑回归测试" });
async function memory(app: TestApp, content: string, extra: Partial<Parameters<typeof remember>[1]> = {}) {
  return remember(app, { spaceId: "personal", kind: "experience", content, createdBy: "user", ...extra });
}
async function vectors(app: TestApp) {
  app.config.embeddings.provider = "local";
  setEmbedderForTests(fakeEmbedder());
  await embedPending(app);
  while (await embedPendingRows(app)) {}
}
async function date(app: TestApp, id: string, day: number) {
  await run(app.db, "update memories set updated_at = ? where id = ?", `2026-10-${String(day).padStart(2, "0")}T00:00:00.000Z`, id);
}

describe("memory recall scope", () => {
  it("separates upkeep from every answer figure and per-memory count", async () => {
    const app = await setup();
    const pref = await memory(app, "回答用中文。", { kind: "preference" });
    const a = await memory(app, "发布前回归。"), b = await memory(app, "生日在三月。"), c = await memory(app, "回滚先核对版本。");
    await recordRecalls(app, [a.id], { runId: "r1", via: "passive" });
    await recordRecalls(app, [a.id], { runId: "r1", via: "recall" });
    await recordRecalls(app, [pref.id], { runId: "r2", via: "lesson" });
    await markUsed(app, "r1", [a.id]);
    const before = await recallStats(app);
    await recordRecalls(app, [a.id, b.id, c.id, pref.id], { runId: "r3", spec: "ingest" });
    await markUsed(app, "r3", [a.id, b.id, c.id, pref.id]);
    expect(await recallStats(app)).toEqual({ ...before, upkeepRecalls: 4 });
    expect(before).toMatchObject({ total: 4, standing: 1, recalled: 2, neverRecalled: 2, totalRecalls: 3, usedRecalls: 2, distinctRecalls: 2, distinctUsed: 1, passiveRecalls: 1, passiveUsed: 1 });
    expect(before.byVia).toEqual({ passive: { shown: 1, used: 1, memories: 1, runs: 1 }, recall: { shown: 1, used: 1, memories: 1, runs: 1 }, lesson: { shown: 1, used: 0, memories: 1, runs: 1 } });
    expect((await memoriesWithRecall(app)).find((m) => m.id === a.id)).toMatchObject({ recalls: 2, used: 2 });
    expect((await memoriesWithRecall(app)).find((m) => m.id === b.id)).toMatchObject({ recalls: 0, used: 0, lastRecalledAt: null });
    expect((await memoriesWithRecall(app, { sort: "never" })).map((m) => m.id)).not.toContain(pref.id);
    await expect((() => memoriesWithRecall(app, { sort: "recent" }))()).resolves.not.toThrow();
    expect((await memoriesWithRecall(app, { sort: "recent" })).slice(0, 2).map((m) => m.id)).toEqual(expect.arrayContaining([a.id, pref.id]));
  });

  it("classifies only built-in upkeep roles as upkeep", () => {
    expect(recallPurpose("ingest")).toBe("upkeep");
    for (const name of ["heartbeat", "investigator", undefined]) expect(recallPurpose(name)).toBe("answer");
    expect([...upkeepRoles].every((name) => (roleNames as readonly string[]).includes(name))).toBe(true);
  });

  it("never counts a preference as idle: it is followed, not cited", async () => {
    const app = await setup();
    const pref = await memory(app, "回答用中文。", { kind: "preference" });
    const plain = await memory(app, "项目 A 发布前先跑回归测试。");
    for (let i = 0; i < 25; i++) await recordRecalls(app, [pref.id, plain.id], { runId: `task-${i}`, via: "lesson" });
    expect((await idleMemories(app.db, [pref, plain], new Date().toISOString())).map(r => r.id)).toEqual([plain.id]);
    expect((await idleMemories(app.db, null, new Date().toISOString())).map(r => r.id)).toEqual([plain.id]);
  });

  it("fills a task lesson slot after 20 unused automatic recalls and restores it when a lookup helped", async () => {
    const app = await setup();
    app.config.embeddings.provider = "none";
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const ids = (await seqMap(Array.from({ length: 9 }), async (_, i) => {
        vi.setSystemTime(Date.now() + 1000);
        return (await memory(app, `项目 A 发布前的检查步骤 ${i}`)).id;
      })).reverse();
      const first = ids[0];
      for (let i = 0; i < 19; i++) await recordRecalls(app, [first], { runId: `task-${i}`, via: "lesson" });
      await recordRecalls(app, [first], { runId: "search", via: "recall" });
      expect(await lessonIdsForTask(app, task())).toEqual(ids.slice(0, 8));
      await recordRecalls(app, [first], { runId: "chat", via: "passive" });
      expect(await lessonIdsForTask(app, task())).toEqual(ids.slice(1));
      await recordRecalls(app, [first], { runId: "lookup", via: "recall" });
      expect(await lessonIdsForTask(app, task())).toEqual(ids.slice(1));
      await run(app.db, "update memory_recalls set helped = 1 where run_id = ?", "lookup");
      expect(await lessonIdsForTask(app, task())).toEqual(ids.slice(0, 8));
    } finally { vi.useRealTimers(); }
  });

  it("orders folder hints by count, describes them and prefixes spaces only across spaces", async () => {
    const app = await setup();
    for (let i = 0; i < 3; i++) await memory(app, `发布经验 ${i}`, { agent: "investigator", folder: "发布" });
    for (let i = 0; i < 2; i++) await memory(app, `回滚经验 ${i}`, { agent: "investigator", folder: "回滚" });
    await memory(app, "尚未归档", { agent: "investigator" });
    await ensureFolder(app, "personal", "发布", "发布前的检查", "user");
    expect(await ownFolderNote(app, "investigator", 1)).toBe("- 发布（3 条）：发布前的检查\n- 其他目录和未归档的共 3 条");
    expect((await ownFolderNote(app, "investigator")).indexOf("发布")).toBeLessThan((await ownFolderNote(app, "investigator")).indexOf("回滚"));
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    await memory(app, "跨空间的经验", { spaceId: "project-a", agent: "investigator", folder: "调查" });
    expect(await ownFolderNote(app, "investigator")).toContain("空间 personal · 发布");
    expect(await ownFolderNote(app, "investigator")).toContain("空间 project-a · 调查");
  });

  it("keeps memories denied in one space out of standing, task and passive recall", async () => {
    const app = await setup();
    const user = await createUser(app, { id: "reader", name: "项目成员" });
    for (const spaceId of ["shared", "other"]) {
      await createSpace(app, { id: spaceId, name: spaceId });
      await addMember(app, spaceId, user.id, "reader");
      await memory(app, `项目经验-${spaceId}`, { spaceId, agent: "investigator" });
    }
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'memories.view','space','other','deny',current_timestamp,'owner')", user.id);
    const prep = await prepareRun(app, { userId: user.id, runId: null, actor: { spec: spec() }, spaceId: "shared", spaces: ["shared", "other"] });
    expect(prep.recall?.spaces).toEqual(["shared"]);
    for (const instructions of [prep.system, await lessonsForTask(app, { ...task(), spaceId: "shared", userId: user.id })]) {
      expect(instructions).toContain("项目经验-shared");
      expect(instructions).not.toContain("项目经验-other");
    }
  });

  it("tells a task the own and shared lessons close to it, at most 12 and 8, and rejects unvetted ones", async () => {
    const app = await setup();
    const own = await seqMap(Array.from({ length: 20 }), async (_, i) => {
      const m = await memory(app, i === 0 ? "项目 A 周二发布前跑回归测试" : `生日祝福与蛋糕鲜花 ${i}`, { agent: "investigator", folder: "发布" });
      await date(app, m.id, i + 1); return m;
    });
    const shared = await seqMap(Array.from({ length: 10 }), (_, i) => memory(app, `项目 A 周二发布前跑回归测试，经验 ${i}`));
    const bad = await memory(app, "项目 A 周二发布前跑回归测试，尚未复核", { agent: "investigator", createdBy: "agent" });
    const badShared = await memory(app, "项目 A 周二发布前跑回归测试，共享未复核", { createdBy: "agent" });
    await vectors(app);
    const far = await memory(app, "生日祝福与蛋糕鲜花，共享");
    await embedPendingRows(app);
    const ids = await lessonIdsForTask(app, task());
    const text = await lessonsForTask(app, task());
    // Of the profile's own experience only what is close to the task: the birthday ones stay in their folder.
    expect(ids.filter((id) => own.some((m) => m.id === id))).toEqual([own[0].id]);
    expect(ids.filter((id) => shared.some((m) => m.id === id))).toHaveLength(8);
    expect(ids).not.toContain(far.id);
    expect(ids).not.toContain(bad.id); expect(ids).not.toContain(badShared.id);
    expect(text).toContain("还有 19 条"); expect(text).toContain('recall(folder="目录", query="关键词")');
    // An experience is told with its id, to cite or correct.
    expect(text).toContain(`- 经验 mem:${own[0].id}（本档案）：项目 A 周二发布前跑回归测试`);
    expect(text).toContain("照常写它的 mem:<id>");
    // The same for a profile that knows two things.
    const few = [await memory(app, "项目 A 周二发布前跑回归测试", { agent: "releaser" }), await memory(app, "生日祝福与蛋糕鲜花", { agent: "releaser" })];
    await embedPendingRows(app);
    const releaser = await lessonIdsForTask(app, { ...task(), spec: { ...spec(), name: "releaser" } });
    expect(few.filter((m) => releaser.includes(m.id))).toEqual([few[0]]);
    // Without a floor the closest fill the places, however far.
    app.config.memory.lessonFloor = 0;
    const loose = await lessonIdsForTask(app, task());
    expect(loose.filter((id) => own.some((m) => m.id === id))).toHaveLength(12);
    expect(loose).toContain(own[0].id);
    app.config.memory.lessonFloor = 0.55;
    expect(await lessonsForTask(app, task(["search"]))).not.toContain("按目录放着");
    for (const m of [...own, ...shared, far, bad, badShared]) expect(text.includes(m.content)).toBe(ids.includes(m.id));
    app.config.embeddings.provider = "none";
    expect((await lessonIdsForTask(app, task())).filter((id) => own.some((m) => m.id === id))).toEqual(own.slice(8).reverse().map((m) => m.id));
  });

  it("keeps all standing preferences, small own experience sets, then the newest twelve with a map", async () => {
    const app = await setup();
    const prefs = await seqMap(Array.from({ length: 30 }), (_, i) => memory(app, `偏好第 ${i} 项用中文说明。`, { kind: "preference" }));
    const own = await seqMap(Array.from({ length: 12 }), async (_, i) => {
      const m = await memory(app, `本档案经验第 ${i} 项。`, { agent: "investigator", folder: "发布" }); await date(app, m.id, i + 1); return m;
    });
    const shared = await memory(app, "共享经验不在常驻段里。");
    const main = await memory(app, "主助手的专属经验。", { agent: "assistant" });
    const bad = await memory(app, "未复核的偏好。", { kind: "preference", createdBy: "agent" });
    const prep = () => prepareRun(app, { actor: { spec: spec() }, spaceId: "personal", runId: null });
    let p = await prep();
    expect(new Set(p.lessonIds)).toEqual(new Set([...prefs, ...own].map((m) => m.id)));
    for (const m of [...prefs, ...own]) expect(p.system).toContain(m.content);
    expect(p.system).not.toContain(shared.content); expect(p.system).not.toContain(bad.content);
    expect(p.system).not.toContain(main.content);
    const extra = await memory(app, "最新的档案经验。", { agent: "investigator", folder: "发布" }); await date(app, extra.id, 30);
    p = await prep();
    const shown = [extra, ...own.slice(1).reverse()];
    expect(new Set(p.lessonIds)).toEqual(new Set([...prefs, ...shown].map((m) => m.id)));
    for (const m of [...prefs, ...own, extra]) expect(p.system.includes(m.content)).toBe(p.lessonIds.includes(m.id));
    expect(p.system).toContain("还有 1 条"); expect(p.system).toContain("发布（13 条）");
    const assistant = await prepareRun(app, { actor: { role: "assistant" }, spaceId: "personal", runId: null });
    expect(assistant.system).toContain(main.content); expect(assistant.lessonIds).toContain(main.id);
    expect(assistant.recall?.own).toEqual(["assistant"]);
  });
});

describe("recall scope over ACP", () => {
  async function backend(mode: "echo" | "thread") {
    const home = mkdtempSync(join(tmpdir(), "omem-recall-scope-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { default: "fake", profiles: [{ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: mode } }] }, sessions: { mergeMs: 0 } }));
    return boot(await readyHome(home), { port: 0, quiet: true, background: false });
  }

  it("adds task memories and records answer lessons and passive hits, but not upkeep", async () => {
    const { app, server } = await backend("echo");
    try {
      const lesson = await memory(app, "项目 A 周二发布前跑回归测试", { agent: "assistant" });
      const fact = await memory(app, "项目 A 周二发布前跑回归测试，先确认回滚版本。", { kind: "fact" });
      await vectors(app); app.config.memory.passive.threshold = 0.5;
      const [answerRun, upkeepRun] = await dbTurn(async () => {
        const answerRun = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "发布检查", input: { inline: true } });
        const upkeepRun = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "整理材料", input: { inline: true } });
        await run(app.db, "update runs set status = 'done' where id in (?,?)", answerRun.id, upkeepRun.id);
        return [answerRun, upkeepRun];
      });
      const result = await runRole(app, { role: "assistant", spaceId: "personal", task: "项目 A 周二发布前跑回归测试", runId: answerRun.id, profileId: "fake" });
      const echo = JSON.parse(result.text);
      expect(echo.prompt).toContain("按这次任务自动找到的"); expect(echo.prompt).toContain(`mem:${fact.id}`);
      // The lesson is in the instructions, with its id to cite; the found memories do not repeat it.
      expect(echo.prompt.split("## 可能相关的记忆")[1]).not.toContain(`mem:${lesson.id}`);
      expect(echo.prompt.split("## 可能相关的记忆")[0]).toContain(`经验 mem:${lesson.id}（本档案）`);
      expect(JSON.stringify(echo)).toContain(lesson.content);
      expect(await all(app.db, "select memory_id, via, purpose from memory_recalls where run_id = ? order by via", answerRun.id)).toEqual([{ memory_id: lesson.id, via: "lesson", purpose: "answer" }, { memory_id: fact.id, via: "passive", purpose: "answer" }]);
      const upkeep = await runRole(app, { role: "ingest", spaceId: "personal", task: "项目 A 周二发布前跑回归测试", runId: upkeepRun.id, profileId: "fake" });
      expect(JSON.parse(upkeep.text).prompt).not.toContain("## 可能相关的记忆");
      expect(await all(app.db, "select * from memory_recalls where run_id = ?", upkeepRun.id)).toEqual([]);
    } finally { await releaseAll(); await server.close(); }
  }, 60000);

  // After a restart the vector process loads its matrices for minutes and everything else on its lane
  // waits behind that: a run starting then (or taken back by restart hold) must still start, told the same lessons.
  it("starts the turn when the vector lookup for its lessons times out", async () => {
    const { app, server } = await backend("echo");
    const lane = vi.spyOn(readProcess(app, "vector"), "request").mockRejectedValue(new SearchTimeout());
    try {
      // Shared experience: which of it a task is told is decided by vectors, not by which is newer.
      const shared = await memory(app, "项目 A 周二发布前跑回归测试"), far = await memory(app, "生日祝福与蛋糕鲜花");
      await date(app, shared.id, 1);
      await vectors(app);
      const told = () => lessonIdsForTask(app, { userId: "owner", role: "assistant", spaceId: "personal", task: "项目 A 周二发布前跑回归测试" });
      const r = await dbTurn(async () => {
        const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "发布检查", input: { inline: true } });
        await run(app.db, "update runs set status = 'done' where id = ?", r.id);
        return r;
      });
      const result = await runRole(app, { role: "assistant", spaceId: "personal", task: "项目 A 周二发布前跑回归测试", runId: r.id, profileId: "fake" });
      expect(lane.mock.calls.map(([job]) => job.op)).toContain("near-rows");
      // The same vectors, read in this process instead.
      const given = JSON.stringify(JSON.parse(result.text));
      expect(given).toContain(shared.content); expect(given).not.toContain(far.content);
      expect(await told()).toEqual([shared.id]);
      // Any other failure of the search process (it died, the channel broke) is no reason to fail the run either.
      lane.mockRejectedValue(new Error("检索进程通信失败"));
      expect(await told()).toEqual([shared.id]);
      // Nothing has a vector yet: the newest first.
      await run(app.db, "update search_rows set embedding = null");
      expect(await told()).toEqual([far.id, shared.id]);
    } finally { lane.mockRestore(); await releaseAll(); await server.close(); }
  }, 60000);

  it("does not repeat a standing preference in chat, and passively adds accepted shared experience", async () => {
    const { app, server } = await backend("thread");
    try {
      const pref = await memory(app, "项目 A 周二发布前跑回归测试，用中文说明。", { kind: "preference" });
      const shared = await memory(app, "项目 A 周二发布前跑回归测试，先核对版本。", { createdBy: "agent" });
      await run(app.db, "update memories set review_verdict = 'keep' where id = ?", shared.id);
      await vectors(app); app.config.memory.passive.threshold = 0.5;
      const first = await receive(app, { userId: "owner", channel: "web", text: "项目 A 周二发布前跑回归测试？", mergeMs: 0 });
      const result = await waitForRun(app, first.runId!);
      expect(result.error).toBeNull();
      const echo = JSON.parse((result.output as { answer: string }).answer);
      expect(echo.memories).toContain(shared.id); expect(echo.memories).not.toContain(pref.id);
      const rows = await all<{ memory_id: string }>(app.db, "select memory_id from memory_recalls where run_id = ? and via = 'passive'", first.runId!);
      expect(rows).toEqual([{ memory_id: shared.id }]);
    } finally { await releaseAll(); await server.close(); }
  }, 60000);
});
