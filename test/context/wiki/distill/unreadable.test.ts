import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { createRun, getRun, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { submitTasks } from "../../../../src/loops/improve/outcome-review.ts";
import { nextBatch, nominate, runDistill, scheduleDistill, settleNominations, settleWrites, type NominationRow } from "../../../../src/context/wiki/distill.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const writer = "wang", other = "lin", space = personalSpaceId(writer);
const ask = async (userId: string) => (await createRun(app, { kind: "ask", userId, spaceId: personalSpaceId(userId), title: "项目 A 验收" })).id;
const row = async (id: string) => (await one<NominationRow>(app.db, "select * from distill_nominations where id=?", id))!;
const setRefs = (id: string, refs: string[]) => run(app.db, "update distill_nominations set refs=? where id=?", JSON.stringify(refs), id);

beforeEach(async () => {
  app = await testApp();
  await createUser(app, { id: writer, name: "小王" });
  await createUser(app, { id: other, name: "小林" });
  // 已经有页面的空间照常写；还没有页面的先等收录提纲（../outline/distill-wait.test.ts）。
  await writePage(app, space, "about", { meta: { title: "关于", summary: "" }, body: "示例空间的说明。" }, { actor: "user" });
});
afterEach(() => {
  vi.restoreAllMocks();
  app.db.close();
});

it.each([true, false])("三条旧提名里一条带了小林的运行，去掉后还有依据=%s", async (keep) => {
  const mine = await ask(writer), hidden = await ask(other);
  const ids = await seqMap([1, 2, 3], async i => (await nominate(app, {
    userId: writer, runId: mine, origin: "run", kind: "case", conclusion: `项目 A 第 ${i} 次验收`,
  })).id);
  await setRefs(ids[2], keep ? [`run:${hidden}`, `run:${mine}`] : [`run:${hidden}`]);
  const [job] = await scheduleDistill(app);
  expect(job.input.ids).toHaveLength(3);
  const expected = keep ? ids : ids.slice(0, 2);
  const planner = vi.spyOn(runner, "runRole").mockImplementation(async () => {
    await settleNominations(app, job.id, expected.map(id => ({ id, decision: "page", page: "cases/check", note: "" })));
    return { text: "已规划", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  const result = await runDistill({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  expect(planner).toHaveBeenCalledTimes(1);
  const input = planner.mock.calls[0][1];
  expect(input).toMatchObject({ userId: writer, role: "wiki-planner", readScope: [space], alsoRead: [space] });
  for (const id of expected) expect(input.task).toContain(id);
  expect(input.task).not.toContain(hidden);
  const child = await getRun(app, (await row(ids[0])).write_run!);
  expect(child.input).toMatchObject({ readSpaces: [space], spaces: [space], distill: expect.arrayContaining(expected) });
  expect(child.input.instructions).not.toContain(hidden);
  expect(result).toMatchObject({ nominations: 3, writing: expected.length, rejected: keep ? 0 : 1 });
  if (keep) {
    expect((await row(ids[2])).refs).toBe(JSON.stringify([`run:${mine}`]));
    expect(result.summary).toBe("已规划");
  } else {
    expect(input.task).not.toContain(ids[2]);
    expect(child.input.instructions).not.toContain(ids[2]);
    expect(await row(ids[2])).toMatchObject({ status: "rejected", refs: "[]", note: "依据所在的空间这个账号读不到", tries: 0 });
    expect(result.summary).toContain("1 条因依据读不到没有写");
  }
  await run(app.db, "update runs set status='done' where id=?", job.id);
  await settleWrites(app);
  expect(await nextBatch(app, Date.now() + 3 * 86400_000)).toBeNull();
});

it("整批都没有可读依据时直接结案", async () => {
  const { id } = await nominate(app, { userId: writer, runId: await ask(writer), origin: "run", kind: "experience", conclusion: "先核对验收单" });
  await setRefs(id, [`run:${await ask(other)}`]);
  const [job] = await scheduleDistill(app, Date.now() + 3 * 86400_000);
  const model = vi.spyOn(runner, "runRole").mockRejectedValue(new Error("本批没有可写的提名"));
  const result = await runDistill({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  expect(result).toMatchObject({ rejected: 1, written: 0, summary: expect.stringContaining("1 条因依据读不到没有写") });
  expect(model).not.toHaveBeenCalled();
});

it("排批后才加入的空间仍在本批范围外，保留原来的材料行引用", async () => {
  const project = (await createSpace(app, { id: "project-a", name: "项目 A" })).id;
  const { id } = await nominate(app, { userId: writer, runId: await ask(writer), origin: "run", kind: "experience", conclusion: "按批次核对验收进度" });
  const [job] = await scheduleDistill(app, Date.now() + 3 * 86400_000);
  await addMember(app, project, writer);
  const late = await createRun(app, { kind: "ask", userId: writer, spaceId: project, title: "核对进度" });
  await setRefs(id, [`run:${late.id}`, "src:example#L1-L2"]);
  const model = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "已核对" } as Awaited<ReturnType<typeof runner.runRole>>);
  await runDistill({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  expect(model.mock.calls[0][1]).toMatchObject({ role: "wiki-writer", readScope: [space], alsoRead: [space] });
  expect(model.mock.calls[0][1].task).not.toContain(late.id);
  expect(JSON.parse((await row(id)).refs)).toEqual(["src:example#L1-L2"]);
});

it.each([
  { recorded: "小林的备注", expected: null },
  { recorded: "手写的核对步骤", expected: "手写的核对步骤" },
])("回扫、合并和写作只带小王能读的运行，处理旧备注「$recorded」", async ({ recorded, expected }) => {
  const runs = [await ask(writer), await ask(other), await ask(writer)];
  for (const [i, id] of runs.entries()) {
    const at = new Date(Date.now() + i * 1000).toISOString();
    await run(app.db, "insert into reply_outcomes(run_id,at,due_at,conversation_id) values(?,?,?,'project-a')", id, at, at);
  }
  const sweep = await createRun(app, { kind: "outcome-review", userId: "owner", spaceId: "personal", title: "回扫",
    input: { picks: runs.map(runId => ({ runId })) } });
  expect(await submitTasks(app, sweep.id, "回扫", [{
    title: "验收进度", type: "进度查询", new_type: { description: "核对进度" }, outcome: "done",
    answers: runs.map((run_id, i) => ({ run_id, label: i === 1 ? "corrected" : "resolved", why: "核对过", missing: i === 1 ? "小林的备注" : undefined })),
  }])).toContain("3 次回答");
  const taskId = (await one<{ id: string }>(app.db, "select id from reply_tasks"))!.id;
  const input = { taskId, origin: "sweep", userId: "owner", kind: "method", conclusion: "按批次查验收单" } as const;
  const { id } = await nominate(app, { ...input, refs: [`run:${runs[0]}`], runId: sweep.id });
  const allowed = [`run:${runs[0]}`, `run:${runs[2]}`];
  expect(await row(id)).toMatchObject({ space_id: space, origin_space: space, status: "pending", refs: JSON.stringify(allowed), wrong: null });
  await setRefs(id, [`run:${runs[1]}`]);
  await run(app.db, "update distill_nominations set detail='只依据小林的回答写的草稿' where id=?", id);
  const again = await createRun(app, { kind: "outcome-review", userId: "owner", spaceId: "personal", title: "再次回扫" });
  expect((await nominate(app, { ...input, refs: [allowed[0]], readScope: [space], runId: again.id, detail: "按批次核对" })).id).toBe(id);
  expect(await row(id)).toMatchObject({ refs: JSON.stringify(allowed), detail: "按批次核对" });

  // 旧版还把每轮的纠错备注拼进了“当时错在”。
  await setRefs(id, runs.map(r => `run:${r}`));
  await run(app.db, "update distill_nominations set wrong=? where id=?", recorded, id);
  const [job] = await scheduleDistill(app, Date.now() + 3 * 86400_000);
  const model = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "已核对" } as Awaited<ReturnType<typeof runner.runRole>>);
  await runDistill({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  expect(model.mock.calls[0][1]).toMatchObject({ role: "wiki-writer", readScope: [space] });
  expect(model.mock.calls[0][1].task).not.toContain("小林的备注");
  expect((await row(id)).wrong).toBe(expected);
});

it("写作账号读不到依据时：查法不建提名，运行留下原因；别的改写在本人的空间，依据都在", async () => {
  const runId = await ask("owner"), hidden = await ask(other);
  const nominated = (kind: string) => callTool({ app, userId: "owner", runId, spaceId: "personal", spaces: null, actor: "agent", role: "assistant", tools: null },
    "nominate_distill", { kind, space, conclusion: "核对验收进度", refs: [`run:${hidden}`], detail: "项目 A 先按批次核对验收进度，再查各批次的验收单。" });
  const result = await nominated("method");
  expect(result).toMatchObject({ isError: true, text: expect.stringMatching(/依据.*读不到/) });
  expect(await all(app.db, "select id from distill_nominations")).toEqual([]);
  expect(await runEvents(app, runId)).toContainEqual(expect.objectContaining({ type: "status", data: { text: expect.stringMatching(/依据.*读不到/) } }));
  expect((await nominated("case")).isError).toBe(false);
  expect(await all(app.db, "select space_id, status, refs from distill_nominations")).toEqual([{ space_id: "personal", status: "pending", refs: JSON.stringify([`run:${runId}`, `run:${hidden}`]) }]);
});

it("本人能读两个个人空间时保留所有依据和顺序", async () => {
  const refs = [`run:${await ask(writer)}`, `run:${await ask(other)}`];
  const { id } = await nominate(app, { userId: "owner", origin: "sweep", kind: "method", space: "personal", conclusion: "按批次核对验收进度", refs });
  expect(await row(id)).toMatchObject({ refs: JSON.stringify(refs), status: "pending" });
});
