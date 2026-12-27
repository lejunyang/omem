import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createDigestJob, getDigestJob } from "../../../src/context/memory/digest.ts";
import { getMemory, remember, supersede, updateMemoryText } from "../../../src/context/memory/store.ts";
import { addSourceNote, reviewQueue, reviewSourceNote, sourceNotes } from "../../../src/context/sources/intake/attention.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { scheduleMemoryReview, scheduleNoteReview } from "../../../src/kernel/agent/jobs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, getRun, listRuns, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { insights } from "../../../src/loops/insights/insights.ts";
import { testApp } from "../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  await new Promise<void>(r => setImmediate(r));
});
async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.notes.review.enabled = app.config.memory.review.enabled = true;
  return app;
}

/** What the reviewer hands in during a run, and the tasks it was given. */
function agent(answer: (runId: string, tasks: string[]) => Promise<void>) {
  const tasks: string[] = [];
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    tasks.push(input.task);
    await answer(input.runId!, tasks);
    return { text: "看完了", profileId: "judge" } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  return tasks;
}
async function handle(app: App, job: Run) {
  await run(app.db, "update runs set status = 'running', started_at = created_at where id = ?", job.id);
  const out = await __testHandlers.get(job.kind)!({ app, run: await getRun(app, job.id), signal: new AbortController().signal, event() {}, output() {} }) as Record<string, unknown>;
  await run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", new Date().toISOString(), job.id);
  return out;
}
const tool = async (app: App, role: string, runId: string, name: string, args: object) => {
  const r = await callTool((await toolContextForToken(app, issueToolToken({ userId: "owner", runId, actor: "agent", role, spaceId: "personal", spaces: ["personal"], tools: null, agentProfile: "judge" })))!, name, args);
  expect(r.isError, r.text).toBe(false);
  return r.text;
};
const results = async (app: App) => Object.fromEntries((await all<{ target: string; result: string; skipped: string }>(app.db, "select target, result, skipped from batch_results")).map(r => [r.target, r.skipped || r.result]));
const failed = (app: App, kind: string) => run(app.db, "update runs set status = 'failed' where kind = ? and status = 'running'", kind);

describe("复核材料标注，逐条记结果", () => {
  const doc = async (app: App) => (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "退款.md", title: "退款说明", text: Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 条规定`).join("\n") })).id;
  const note = async (app: App, source: string, line: number, text = "以更新的约定为准") => (await addSourceNote(app, { sourceId: source, kind: "wrong", note: text, by: "agent", lineStart: line })).id;
  const review = (app: App, runId: string, ids: number[], verdict = "keep") =>
    tool(app, "note-reviewer", runId, "review_notes", { verdicts: ids.map(note_id => ({ note_id, verdict, reason: "核对过原文" })) });

  it("只交一半时另一半下一批先看；连着两批没轮到的单独再看，第三次还没有就留给本人", async () => {
    const app = await setup(), source = await doc(app);
    app.config.notes.review.batch = 2;
    const ids = await seqMap([1, 2, 3, 4], line => note(app, source, line));
    // Only the first of each batch is ever answered, and never note 2.
    const tasks = agent(async (runId, sofar) => {
      const asked = [...sofar.at(-1)!.matchAll(/## 标注 (\d+)/g)].map(m => Number(m[1]));
      const answer = asked.find(id => id !== ids[1]);
      if (answer) await review(app, runId, [answer]);
    });
    expect(await handle(app, (await scheduleNoteReview(app))[0])).toMatchObject({ reviewed: 1 });
    expect(await results(app)).toEqual({ [ids[0]]: "fine", [ids[1]]: "missed" });

    await handle(app, (await scheduleNoteReview(app))[0]);
    expect(tasks[1].indexOf(`标注 ${ids[1]} `)).toBeLessThan(tasks[1].indexOf(`标注 ${ids[2]} `));
    expect(tasks[1]).not.toContain(`标注 ${ids[0]} `);
    expect(await results(app)).toMatchObject({ [ids[1]]: "missed", [ids[2]]: "fine" });

    const [normal, alone] = await scheduleNoteReview(app);
    expect(alone.input).toEqual({ retry: [String(ids[1])] });
    await handle(app, normal);
    expect(tasks[2]).not.toContain(`标注 ${ids[1]} `);
    await handle(app, alone);
    expect(await results(app)).toEqual({ [ids[0]]: "fine", [ids[1]]: "gave-up", [ids[2]]: "fine", [ids[3]]: "fine" });
    expect((await reviewQueue(app, "personal")).notes.map(n => n.id)).toEqual([ids[1]]);
    expect(await scheduleNoteReview(app)).toEqual([]);
  });

  it("中途失败后重跑，只看还没交结果的，也不算一次没轮到", async () => {
    const app = await setup(), source = await doc(app), [a, b] = await seqMap([1, 2], line => note(app, source, line));
    let crash = true;
    const tasks = agent(async runId => {
      await review(app, runId, [crash ? a : b], "reject");
      if (crash) { crash = false; throw new Error("后端断开"); }
    });
    const [job] = await scheduleNoteReview(app);
    await expect(handle(app, job)).rejects.toThrow("后端断开");
    expect(await one(app.db, "select misses from batch_results where target = ?", String(b))).toEqual({ misses: 0 });
    // The same run started over.
    await handle(app, job);
    expect(tasks[1]).not.toContain(`标注 ${a} `);
    expect(tasks[1]).toContain(`标注 ${b} `);
    expect(await results(app)).toEqual({ [a]: "withdrawn", [b]: "withdrawn" });
  });

  it("内容和上次一样的沿用结论；原文没了的、有人已经定了的不再交给 Agent，各记原因", async () => {
    const app = await setup(), source = await doc(app);
    const first = await note(app, source, 1), unsure = await note(app, source, 2);
    const tasks = agent(async (runId, sofar) => {
      if (sofar.length > 1) return review(app, runId, [Number(/## 标注 (\d+)/.exec(sofar.at(-1)!)![1])]).then(() => {});
      await tool(app, "note-reviewer", runId, "review_notes", { verdicts: [{ note_id: first, verdict: "keep", reason: "成立", note: "现行按第三条" }, { note_id: unsure, verdict: "unsure", reason: "两边都有道理" }] });
    });
    await handle(app, (await scheduleNoteReview(app))[0]);
    expect(await results(app)).toEqual({ [first]: "changed", [unsure]: "unsure" });

    // Added again by a later run: the same words on the same lines, once in the wording the reviewer gave it.
    const again = await note(app, source, 1, "现行按第三条"), still = await note(app, source, 2);
    const gone = await note(app, source, 3), decided = await note(app, source, 4), left = await note(app, source, 5);
    await run(app.db, "update source_notes set stale_at = '2026-12-01' where id = ?", gone);
    await reviewSourceNote(app, decided, "confirm");
    const out = await handle(app, (await scheduleNoteReview(app))[0]);
    expect(out).toMatchObject({ reviewed: 1, skipped: 4 });
    expect([...tasks[1].matchAll(/## 标注 (\d+)/g)].map(m => Number(m[1]))).toEqual([left]);
    expect(await results(app)).toMatchObject({ [again]: "same", [still]: "same", [gone]: "gone", [decided]: "owner", [left]: "fine" });
    expect((await sourceNotes(app, source)).find(n => n.id === again)).toMatchObject({ status: "reviewed" });
    expect((await reviewQueue(app, "personal")).notes.map(n => n.id).sort()).toEqual([still, gone].sort());

    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: app.config.timezone }).format(new Date());
    const [section] = (await insights(app, "owner", { from: today, to: today }, { sections: ["yield"] })).sections;
    const cell = (col: string) => section.metrics.find(m => m.cell?.row === "材料标注复核" && m.cell.col === col)?.value;
    // The two added again replaced the two judged first; each row of the record counts once.
    expect([cell("等着"), cell("看了"), cell("没问题"), cell("改了"), cell("拿不准"), cell("这次没轮到"), cell("没看成"), cell("筛掉")]).toEqual([0, 3, 1, 1, 1, 0, 0, 4]);
    expect(section.metrics.find(m => m.key === "yield:items:note-review:skipped")?.note).toContain("内容和上次看过时一样 2 条，已经被取代或删掉 1 条，本人写的或改过的 1 条");
  });
});

describe("复核记忆，逐条记结果", () => {
  // A second apart: batches take the oldest first, and several made in one millisecond have no order.
  let made = 0;
  const memory = async (app: App, content: string, runId: string | null = "r_wrote") => {
    const m = await remember(app, { spaceId: "personal", kind: "fact", content, createdBy: "agent" });
    await run(app.db, "update memories set run_id = ?, created_at = ? where id = ?", runId, new Date(Date.now() - 600_000 + ++made * 1000).toISOString(), m.id);
    return m.id;
  };
  const verdicts = (app: App, runId: string, given: Record<string, string>) =>
    tool(app, "memory-reviewer", runId, "review_memories", { verdicts: Object.entries(given).map(([memory_id, verdict]) => ({ memory_id, verdict, reason: "核对过", ...(verdict === "rewrite" ? { content: "小王负责项目 A 的接口。" } : {}) })) });

  it("每条有自己的结果，没交的不再被标成看过，下一批先看", async () => {
    const app = await setup();
    const [keep, rewrite, retract, unsure, left] = await seqMap(["项目 A 每周二发布。", "接口小王管。", "昨天开过会。", "项目 A 的预算是 120 元。", "项目 B 没有测试环境。"], c => memory(app, c));
    const tasks = agent((runId, sofar) => verdicts(app, runId, sofar.length === 1 ? { [keep]: "keep", [rewrite]: "rewrite", [retract]: "retract", [unsure]: "unsure" } : { [left]: "keep" }).then(() => {}));
    expect(await handle(app, (await scheduleMemoryReview(app))[0])).toMatchObject({ reviewed: 4, missed: 1 });
    expect(await results(app)).toEqual({ [keep]: "fine", [rewrite]: "changed", [retract]: "withdrawn", [unsure]: "unsure", [left]: "missed" });
    expect(await getMemory(app, left)).toMatchObject({ reviewedAt: null });
    expect(await getMemory(app, unsure)).toMatchObject({ status: "active", reviewVerdict: "unclear" });
    await handle(app, (await scheduleMemoryReview(app))[0]);
    expect(tasks[1]).toContain(left);
    for (const id of [keep, retract, unsure]) expect(tasks[1]).not.toContain(id);
    expect(await getMemory(app, left)).toMatchObject({ reviewVerdict: "keep" });
    expect(await scheduleMemoryReview(app)).toEqual([]);
  });

  it("被取代的、本人改过的和内容没变的筛掉并记原因；三次没有结论的记没看成", async () => {
    const app = await setup();
    app.config.memory.review.batch = 1;
    const seen = await memory(app, "项目 A 每周二发布。"), silent = await memory(app, "项目 B 没有测试环境。");
    const replaced = await memory(app, "项目 C 由小林负责。"), edited = await memory(app, "项目 D 的预算是 120 元。");
    await supersede(app, replaced, { content: "项目 C 由小王负责。", createdBy: "user" });
    await updateMemoryText(app, edited, { content: "项目 D 的预算是 150 元。" });
    const tasks = agent(async (runId, sofar) => { if (sofar.at(-1)!.includes(seen)) await verdicts(app, runId, { [seen]: "keep" }); });
    expect(await handle(app, (await scheduleMemoryReview(app))[0])).toMatchObject({ reviewed: 1, skipped: 2 });
    expect(await results(app)).toEqual({ [seen]: "fine", [replaced]: "gone", [edited]: "owner" });
    // Sent back to review with nothing about it changed: the verdict stands and nobody is asked.
    await run(app.db, "update memories set reviewed_at = null, created_at = '2026-01-01' where id = ?", seen);
    expect(await handle(app, (await scheduleMemoryReview(app))[0])).toMatchObject({ quiet: true, skipped: 1 });
    expect((await results(app))[seen]).toBe("same");
    expect(await getMemory(app, seen)).toMatchObject({ reviewVerdict: "keep" });
    for (let i = 0; i < 3; i++) await handle(app, (await scheduleMemoryReview(app))[0]);
    expect(tasks).toHaveLength(4);
    expect((await results(app))[silent]).toBe("gave-up");
    expect(await getMemory(app, silent)).toMatchObject({ status: "active", reviewVerdict: "unclear" });
    expect(await scheduleMemoryReview(app)).toEqual([]);
  });

  it("同一批中途重启，只补没回答的，统计保留本批两次提交的结果", async () => {
    const app = await setup(), a = await memory(app, "项目 A 周二发布。"), b = await memory(app, "项目 B 周四评审。");
    const tasks = agent(async (runId, sofar) => {
      await verdicts(app, runId, { [sofar.length === 1 ? a : b]: "keep" });
      if (sofar.length === 1) throw new Error("中断");
    });
    const [job] = await scheduleMemoryReview(app);
    await expect(handle(app, job)).rejects.toThrow("中断");
    expect(await handle(app, job)).toMatchObject({ reviewed: 2, missed: 0 });
    expect(tasks[1]).not.toContain(a);
    expect(tasks[1]).toContain(b);
  });

  it("最后一次重试时本人已改过，保留本人的结论", async () => {
    const app = await setup(), id = await memory(app, "项目 A 周二发布。");
    agent(async (_runId, sofar) => {
      if (sofar.length === 3) await updateMemoryText(app, id, { content: "项目 A 周三发布。" });
    });
    for (let i = 0; i < 3; i++) await handle(app, (await scheduleMemoryReview(app))[0]);
    expect(await getMemory(app, id)).toMatchObject({ createdBy: "user", reviewVerdict: "keep" });
    expect((await results(app))[id]).toBe("owner");
  });

  it("失败的一批不把记忆标成看过", async () => {
    const app = await setup(), id = await memory(app, "项目 A 每周二发布。");
    agent(async () => { throw new Error("额度用完"); });
    await expect(handle(app, (await scheduleMemoryReview(app))[0])).rejects.toThrow("额度用完");
    await failed(app, "memory-review");
    expect(await getMemory(app, id)).toMatchObject({ reviewedAt: null });
    expect((await scheduleMemoryReview(app))[0].input).toEqual({});
  });
});

describe("整理存量材料，每份一个结果", () => {
  it("记下了和没什么可记算读过，没读完的留到下一批先读，三批都没读完就不再拿出来", async () => {
    const app = await setup();
    const ids = await seqMap(["甲", "乙", "丙", "丁"], async t => (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: t, title: t, text: `${t} 的正文` })).id);
    const job = await createDigestJob(app, "owner", { mode: "digest", space: "personal", batch: 3 });
    const batch = async () => (await listRuns(app, { kind: "digest", status: "queued" }))[0];
    const taken = (r: Run) => r.input.sourceIds as string[];
    const done = async () => (await all<{ source_id: string }>(app.db, "select source_id from digest_done where job_id = ?", job.id)).map(r => r.source_id).sort();
    const first = await batch(), [wrote, nothing, unread] = taken(first), rest = ids.find(id => !taken(first).includes(id))!;
    const tasks = agent(async (runId, sofar) => {
      const give = (source_id: string, result: string) => ({ source_id, result });
      const now = sofar.length === 1 ? [give(wrote, "wrote"), give(nothing, "nothing"), give(unread, "unread"), give(rest, "wrote")] : sofar.length === 2 ? [give(rest, "nothing")] : [];
      if (now.length) expect(await tool(app, "distiller", runId, "digest_results", { results: now })).toBeTruthy();
    });
    await handle(app, first);
    expect(await results(app)).toEqual({ [wrote]: "wrote", [nothing]: "nothing", [unread]: "missed" });
    expect(await done()).toEqual([wrote, nothing].sort());
    expect(await getDigestJob(app, job.id)).toMatchObject({ status: "active", done: 2 });

    expect(taken(await batch())).toEqual([unread, rest]);
    await handle(app, await batch());
    expect(tasks[1]).not.toContain(`### ${wrote} `);
    // Two batches in a row did not get through it: on its own now.
    expect(taken(await batch())).toEqual([unread]);
    await handle(app, await batch());
    expect(await results(app)).toMatchObject({ [unread]: "gave-up", [rest]: "nothing" });
    expect((await getDigestJob(app, job.id)).status).toBe("done");
    expect(await done()).toEqual([...ids].sort());
  });

  it("重启后接着跑同一批，交过结果的不再附上正文", async () => {
    const app = await setup();
    const ids = await seqMap(["甲", "乙"], async t => (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: t, title: t, text: `${t} 的正文` })).id);
    await createDigestJob(app, "owner", { mode: "digest", space: "personal" });
    const job = (await listRuns(app, { kind: "digest", status: "queued" }))[0];
    const tasks = agent(async (runId, sofar) => {
      await tool(app, "distiller", runId, "digest_results", { results: [{ source_id: ids[sofar.length - 1], result: "nothing" }] });
      if (sofar.length === 1) throw new Error("进程重启");
    });
    await expect(handle(app, job)).rejects.toThrow("进程重启");
    await handle(app, job);
    expect(tasks[1]).not.toContain("甲 的正文");
    expect(tasks[1]).toContain("乙 的正文");
    expect(await results(app)).toEqual({ [ids[0]]: "nothing", [ids[1]]: "nothing" });
  });
});
