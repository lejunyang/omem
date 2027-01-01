import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";

/** What the fake writer of the tour does with its task and a way to hand in; every task it was given is kept. */
type Role = { role: string; runId: string; task: string; cwd?: string; addTools?: string[]; spaces?: string[] };
let write: (input: Role, hand: (args: Record<string, unknown>) => Promise<string>) => Promise<void> = async () => {};
const asked: Role[] = [];
vi.mock("../../../../src/kernel/agent/run/runner.ts", async (orig) => ({
  ...(await orig<typeof import("../../../../src/kernel/agent/run/runner.ts")>()),
  runRole: async (app: App, input: Role) => {
    asked.push(input);
    const { callTool } = await import("../../../../src/agents/tools.ts");
    await write(input, async (args) => (await callTool({ app, userId: "owner", runId: input.runId, spaceId: "shop-api", spaces: input.spaces ?? null, tools: new Set(input.addTools), actor: "agent", role: input.role }, "submit_tour", args)).text);
    return { text: "写完了", profileId: "fake", agent: "fake", ai: { profile: "fake" } };
  },
}));

await import("../../../../src/kernel/agent/jobs.ts");
const { __testHandlers, addRunEvent, createRun, getRun, setRunOutput } = await import("../../../../src/kernel/agent/run/runs.ts");
const { createBranchReview } = await import("../../../../src/loops/coding/code.ts");
const { checkoutBranch } = await import("../../../../src/loops/coding/run/worktrees.ts");
const { addTask, listTasks, updateTask } = await import("../../../../src/loops/coding/tasks/code-tasks.ts");
const { changeTourNotes, questionTour, readNotes, readTour, requestTour } = await import("../../../../src/loops/coding/tour/tour.ts");
const { writeDueTours } = await import("../../../../src/loops/coding/tour/auto.ts");
const { reasonsBrief, tourMode } = await import("../../../../src/loops/coding/tour/mode.ts");
const { callTool } = await import("../../../../src/agents/tools.ts");
const { all, dbLater, run: sql } = await import("../../../../src/core/db.ts");
const { createSpace, getSpace, updateSpace } = await import("../../../../src/core/spaces.ts");
const { testApp } = await import("../../../helpers.ts");

const app = await testApp();
const mine = { userId: "owner", spaces: null };
afterAll(() => app.db.close());

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const dir = mkdtempSync(join(tmpdir(), "omem-tour-"));
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
const commit = (files: Record<string, string>, message: string) => {
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  git("add", "-A");
  git("commit", "-q", "-m", message);
};
git("init", "-q", "-b", "main");
commit({ "refund.ts": "export function refundAmount() {\n  return 0;\n}\n" }, "init");
git("checkout", "-q", "-b", "feature/refund");
commit({
  "refund.ts": "// 已发货的走售后，不在这里退\nexport function refundAmount(lines: Line[]) {\n  return openOnly(lines).length;\n}\n",
  "lines.ts": "export function openOnly(lines: Line[]) {\n  return lines.filter((l) => !l.shipped);\n}\n",
}, "只退未发货的行\n\n客服反馈整单退款会多退已经发出的货。");
git("checkout", "-q", "main");
await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });

/** A branch review as it stands once its reviewers are done: checked out, nothing running. */
async function reviewed(extra: { tour?: "off" | "manual" | "auto" } = {}) {
  const r = await createBranchReview(app, { repos: ["shop-api"], branch: "feature/refund", task: "退款只按未发货的行计算", fetch: false, ...extra }, undefined, "owner");
  const wt = await checkoutBranch(app, await getSpace(app, "shop-api"), r.id, { branch: "feature/refund" }, join(app.runsDir, r.id, "shop-api"), false, () => {});
  await setRunOutput(app, r.id, { worktrees: [wt], coderSummary: "分支的提交" });
  await sql(app.db, "update runs set status = 'done' where id = ?", r.id);
  return r;
}
/** Run a queued run's handler the way the worker does, and mark it finished. */
async function work(id: string) {
  await sql(app.db, "update runs set status = 'running' where id = ?", id);
  const r = await getRun(app, id);
  const out = await __testHandlers.get(r.kind)!({
    app, run: r, signal: new AbortController().signal,
    event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)),
    output: (data) => setRunOutput(app, id, data),
  }) as Record<string, unknown>;
  await setRunOutput(app, id, out ?? {});
  await sql(app.db, "update runs set status = 'done' where id = ?", id);
}
/** The number the host gave a piece of evidence, read off the task as the role reads it. */
const numbered = (task: string, label: string) => new RegExp(`### (E\\d+) ${label}`).exec(task)![1];

describe("the code tour of a colleague's branch", () => {
  it("is written when asked for, checks every quotation and every changed line, and keeps the change it explains", async () => {
    const r = await reviewed();
    expect(await readTour(app, r.id, mine)).toMatchObject({ mode: "manual", why: null, running: null, tour: null, patches: [] });
    const t = await requestTour(app, r.id, { userId: "owner" });
    expect(t).toMatchObject({ kind: "coding-tour", parentId: r.id });
    // Asked again while one waits: the same one.
    expect((await requestTour(app, r.id, { userId: "owner" })).id).toBe(t.id);

    const answers: string[] = [];
    write = async ({ task, cwd }, hand) => {
      expect(readFileSync(join(cwd!, "refund.ts"), "utf8")).toContain("openOnly(lines)");
      answers.push(await hand({
        background: { problem: "整单退款会把已经发出的货也退掉。", why: [{ source: "record", text: "客服反馈多退了", quote: "客服反馈整单退款会多退已经发出的货", ref: numbered(task, "提交") }], compare: [{ what: "整单退款", before: "全退", after: "只退没发货的行" }], watch: [{ text: "没发货怎么算", step: "S2" }] },
        steps: [{ id: "S1", title: "金额只算没发货的行", segments: [{ file: "refund.ts", start: 1, end: 4, what: "按没发货的行数算", why: [
          { source: "record", text: "发了货的走售后", quote: "已发货的走售后，不在这里退", ref: "refund.ts" },
          { source: "record", text: "要求里写了税费也退", quote: "税费一起退回", ref: "E1" },
        ] }] }],
        skim: [{ file: "lines.ts", reason: "moved" }, { file: "lines.ts", start: 90, reason: "wiring" }],
      }));
      answers.push(await hand({
        steps: [{ id: "S2", title: "哪些行算没发货", segments: [{ file: "lines.ts", what: "去掉发过货的行", why: [{ source: "guess", text: "可能是为了别处也能用" }, { source: "none", text: "部分发货的行要不要算？" }], shape: { verdict: "merge", text: "只有一处用，可以写在一起" } }] }],
        skim: [],
      }));
    };
    await work(t.id);

    expect(answers[0]).toContain("E1 里没有这句话；先记成推测");
    expect(answers[0]).toContain("不是原样搬动的");
    expect(answers[0]).toContain("lines.ts:90 没有改动");
    expect(answers[0]).toContain("S2 还没有交");
    expect(answers[0]).toMatch(/还有 3 行改动没讲到[^]*lines\.ts/);
    expect(answers[1]).toContain("导读写完了");

    const seen = await readTour(app, r.id, mine);
    expect(seen).toMatchObject({ why: null, running: null, stale: false, reviewing: false, tour: { early: false, covered: 8, lines: 8, missed: [], skim: [] } });
    expect(seen.patches[0].patch).toContain("openOnly");
    const [s1, s2] = seen.tour!.steps;
    // Found in a comment beside the code; not found anywhere: a guess, without its quotation.
    expect(s1.segments[0].why).toEqual([
      { source: "record", text: "发了货的走售后", quote: "已发货的走售后，不在这里退", label: expect.any(String), ref: expect.stringContaining("refund.ts") },
      { source: "guess", text: "要求里写了税费也退" },
    ]);
    expect(s2.segments[0]).toMatchObject({ space: "shop-api", file: "lines.ts", shape: { verdict: "merge" }, why: [{ source: "guess" }, { source: "none" }] });
    expect(seen.tour!.background.why[0]).toMatchObject({ source: "record", label: expect.stringContaining("提交") });
    expect((await getRun(app, r.id)).output.tour).toMatchObject({ runId: t.id, steps: 2 });
    // Someone who may not read the repository gets none of its code.
    expect(await readTour(app, r.id, { ...mine, spaces: ["personal"] })).toMatchObject({ patches: [], tour: { steps: [], missed: [] } });
  });

  it("is not kept when it ends without a background or steps, and the one before stays", async () => {
    const r = await reviewed();
    const t = await requestTour(app, r.id, { userId: "owner" });
    write = async () => {};
    await expect(work(t.id)).rejects.toThrow(/导读没有写完/);
    await sql(app.db, "update runs set status = 'failed' where id = ?", t.id);
    expect(await readTour(app, r.id, mine)).toMatchObject({ tour: null, running: null, why: null });
  });

  it("is off where the instance, the repository or the delegation says so", async () => {
    const r = await reviewed();
    await updateSpace(app, "shop-api", { settings: { tour: "off" } });
    expect(await tourMode(app, r)).toBe("off");
    await expect(requestTour(app, r.id, { userId: "owner" })).rejects.toThrow(/代码导读关着/);
    // Said for this one: that decides.
    expect(await tourMode(app, await reviewed({ tour: "manual" }))).toBe("manual");
    await updateSpace(app, "shop-api", { settings: { tour: null } });
    expect(await tourMode(app, r)).toBe("manual");
    app.config.agents.tour.mode = "off";
    try {
      expect(await tourMode(app, r)).toBe("off");
      await updateSpace(app, "shop-api", { settings: { tour: "manual" } });
      expect(await tourMode(app, r)).toBe("manual");
    } finally {
      app.config.agents.tour.mode = "manual";
      await updateSpace(app, "shop-api", { settings: { tour: null } });
    }
  });
});

describe("what a reader makes of a tour", () => {
  const shipped = { file: "refund.ts", what: "按没发货的行数算", why: [{ source: "guess", text: "可能是按行退" }], ask: ["部分发货怎么算？"] };
  const which = { file: "lines.ts", what: "去掉发过货的行", why: [{ source: "none", text: "部分发货的行要不要算？" }] };
  const tourOf = async (id: string, steps: object[]) => {
    const t = await requestTour(app, id, { userId: "owner" });
    write = async (_role, hand) => void await hand({ background: { problem: "整单退款会多退。" }, steps, skim: [] });
    await work(t.id);
  };

  it("is theirs alone, and is found again by the code when the tour is written anew", async () => {
    const r = await reviewed();
    await tourOf(r.id, [{ id: "S1", title: "金额", segments: [shipped] }, { id: "S2", title: "哪些行", segments: [which] }]);
    const first = (await readTour(app, r.id, mine));
    expect(first).toMatchObject({ branchReview: true, tour: { steps: [{ segments: [{ ask: ["部分发货怎么算？"] }] }, {}] } });
    const [a, b] = first.notes!.pieces;
    // Nothing says why: raised for the author without anyone writing it down.
    expect(first.notes!.items).toMatchObject([{ kind: "ask", text: "部分发货的行要不要算？", key: b.key }]);

    await changeTourNotes(app, r.id, mine, { do: "read", key: a.key, on: true });
    await changeTourNotes(app, r.id, mine, { do: "add", kind: "fix", key: b.key, text: "写在一起" });
    await changeTourNotes(app, r.id, mine, { do: "edit", id: first.notes!.items[0].id, text: "部分发货的行按比例算吗？" });
    const now = await changeTourNotes(app, r.id, mine, { do: "step", step: "S2" });
    expect(now).toMatchObject({ step: "S2", pieces: [{ read: true }, { read: false }], items: [{ kind: "fix", text: "写在一起" }, { kind: "ask", text: "部分发货的行按比例算吗？" }] });
    expect(await readNotes(app, r.id, { userId: "someone", spaces: null })).toMatchObject({ step: null, pieces: [{ read: false }, { read: false }], items: [{ kind: "ask" }] });

    // Cut up differently, in another order: what was understood still is, and the note stays with its code.
    await tourOf(r.id, [{ id: "S1", title: "哪些行", segments: [which] }, { id: "S2", title: "金额", segments: [{ ...shipped, start: 1, end: 2 }, { ...shipped, start: 3, end: 3 }] }]);
    const again = await readNotes(app, r.id, mine);
    expect(again.pieces.map((p) => p.read)).toEqual([false, true, true]);
    expect(again.items[0]).toMatchObject({ text: "写在一起", key: again.pieces[0].key });
    // Taken back for one half only.
    expect((await changeTourNotes(app, r.id, mine, { do: "read", key: again.pieces[2].key, on: false })).pieces.map((p) => p.read)).toEqual([false, true, false]);
    await expect(changeTourNotes(app, r.id, mine, { do: "read", key: "gone", on: true })).rejects.toThrow(/导读已经重写/);

    const sent = await changeTourNotes(app, r.id, mine, { do: "sent", ids: again.items.map((i) => i.id), run: "r_next" });
    expect(sent.items.every((i) => i.sent === "r_next")).toBe(true);
  });

  it("asks in one conversation with the code and the reasons at hand, and keeps the answers beside it", async () => {
    const r = await reviewed();
    await tourOf(r.id, [{ id: "S1", title: "金额", segments: [shipped] }, { id: "S2", title: "哪些行", segments: [which] }]);
    const [a] = (await readNotes(app, r.id, mine)).pieces;
    const one = await questionTour(app, r.id, mine, { text: "部分发货怎么算？", key: a.key });
    const two = await questionTour(app, r.id, mine, { text: "/new 那整单取消呢？" });
    expect(two.questions).toMatchObject([{ key: a.key, answer: { state: "waiting" } }, { key: null, where: null, answer: { state: "waiting" } }]);
    expect(two.questions[1].conversationId).toBe(one.questions[0].conversationId);
    const messages = await all<{ id: string; text: string; meta: string }>(app.db, "select id, text, meta from messages where conversation_id = ? order by created_at, id", one.conversationId!);
    expect(messages[0].text).toMatch(/^部分发货怎么算？[^]*refund\.ts[^]*只回答，不改代码/);
    const context = JSON.parse(messages[0].meta).context as string;
    for (const part of ["整单退款会多退。", "+  return openOnly(lines).length;", "推测：可能是按行退"]) expect(context).toContain(part);

    const { addMessage } = await import("../../../../src/kernel/agent/session/threads.ts");
    await addMessage(app, one.conversationId!, "assistant", "按行算，发了一部分也算没发完。", null, { replyTo: [messages[0].id] });
    const kept = await changeTourNotes(app, r.id, mine, { do: "keep", id: two.questions[0].id, on: true });
    expect(kept.questions[0]).toMatchObject({ kept: true, answer: { state: "answered", text: "按行算，发了一部分也算没发完。" } });
    // A new tour is told what the reader had to ask, so it says it itself.
    await tourOf(r.id, [{ id: "S1", title: "金额", segments: [shipped] }]);
    expect(asked.at(-1)!.task).toMatch(/留在讲解里的[^]*部分发货怎么算？[^]*按行算，发了一部分也算没发完/);
    expect(asked.at(-1)!.task).not.toContain("整单取消");
  });
});

describe("the code tour of a delegation", () => {
  /** A delegation in the middle of its coding round, with one task being coded. */
  async function coding(name: string, tour?: "off" | "auto") {
    const path = join(app.runsDir, `tree-${name}`);
    git("worktree", "add", "-q", "-b", `work/${name}`, path, "main");
    const base = git("rev-parse", "main").trim();
    const root = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop-api", title: "退款金额", input: { taskMode: true, task: "退款只算没发货的行", repos: ["shop-api"], ...(tour ? { tour } : {}) } });
    await sql(app.db, "update runs set status = 'running' where id = ?", root.id);
    await setRunOutput(app, root.id, { worktrees: [{ path, space: "shop-api", base, start: base, branch: `work/${name}`, commits: true }] });
    const task = await addTask(app, root.id, { title: "金额按行算", kind: "build" }, "coder");
    await updateTask(app, root.id, task.seq, { state: "coding", coderRun: root.id });
    const inTree = (...args: string[]) => execFileSync("git", args, { cwd: path, encoding: "utf8", env });
    const change = (text: string, message: string) => { writeFileSync(join(path, "refund.ts"), text); inTree("add", "-A"); inTree("commit", "-q", "-m", message); };
    change("export function refundAmount(lines: Line[]) {\n  return lines.filter((l) => !l.shipped).length;\n}\n", "金额按行算\n\nOmem-Task: T1");
    const finished = await callTool({ app, userId: "owner", runId: root.id, spaceId: "shop-api", spaces: ["shop-api"], tools: new Set(["finish_task"]), actor: "agent", role: "coder" },
      "finish_task", { task: "T1", summary: "改了金额", reasons: ["没有新建函数，只有这一处用"] });
    expect(finished.isError, finished.text).toBeFalsy();
    return { root: await getRun(app, root.id), change };
  }

  it("quotes what the coder recorded as it finished each item, and says when the code went on", async () => {
    const { root, change } = await coding("reasons");
    expect(await reasonsBrief(app, root)).toContain("reasons");
    expect((await listTasks(app, root.id))[0].notes).toContainEqual(expect.objectContaining({ kind: "reason", text: "没有新建函数，只有这一处用" }));
    await expect(requestTour(app, root.id, { userId: "owner" })).rejects.toThrow(/还在编码/);

    await setRunOutput(app, root.id, { coderSummary: "改完了" });
    const t = await requestTour(app, root.id, { userId: "owner" });
    write = async ({ task }, hand) => {
      const ref = numbered(task, "T1 编码时记下的原因");
      // Called a record by the writer; it is the coder's own account, and is shown as that.
      await hand({ background: { problem: "已经发出的货也退了。" }, steps: [{ id: "S1", title: "金额按行算", segments: [{ file: "refund.ts", what: "只数没发货的行", why: [{ source: "record", text: "只有一处用，没有抽函数", quote: "只有这一处用", ref }] }] }] });
    };
    await work(t.id);
    const seen = await readTour(app, root.id, mine);
    expect(seen.tour!.steps[0].segments[0].why).toMatchObject([{ source: "self", label: "T1 编码时记下的原因" }]);
    // Written while the round was still under review, and says so.
    expect(seen).toMatchObject({ stale: false, reviewing: true, tour: { early: true } });
    // An editor opens the files where they are checked out, beside what they were.
    const head = git("rev-parse", "work/reasons").trim();
    expect(seen.patches[0]).toMatchObject({ space: "shop-api", from: git("rev-parse", "main").trim(), to: head, at: expect.stringMatching(/reasons$/) });

    change("export const refundAmount = () => 1;\n", "评审后再改");
    const gone = await readTour(app, root.id, mine);
    expect(gone.stale).toBe(true);
    // The code it was written for is checked out nowhere now.
    expect(gone.patches[0]).toMatchObject({ to: head, at: undefined });
  });

  it("is written by itself once reviews and fixes are over and the change is large enough, once for every round", async () => {
    const due = (min = 5) => writeDueTours(app, Date.now() + min * 60_000);
    const { root, change } = await coding("auto");
    const end = (verdict: string) => sql(app.db, "update runs set status = 'done', finished_at = ?, output = json_set(output, '$.verdict', ?) where id = ?", new Date().toISOString(), verdict, root.id);
    app.config.agents.tour = { mode: "auto", minLines: 300, minFiles: 10 };
    try {
      await setRunOutput(app, root.id, { coderSummary: "改完了" });
      await due();
      await end("awaiting-owner");
      expect(await due()).toEqual([]);
      // Nothing looked at yet: what it waits for may still be settled.
      expect((await getRun(app, root.id)).output.tourAuto).toBeUndefined();
      await end("approved");
      expect(await due(1)).toEqual([]);
      expect(await due()).toEqual([]);
      expect((await getRun(app, root.id)).output.tourAuto).toEqual({ lines: 4, files: 1 });
      expect(await readTour(app, root.id, mine)).toMatchObject({ mode: "auto", auto: { minLines: 300, minFiles: 10, always: false, lines: 4, files: 1 }, tour: null, running: null });

      app.config.agents.tour.minLines = 1;
      // Looked at already; the round after it is looked at again.
      expect(await due()).toEqual([]);
      await setRunOutput(app, root.id, { tourAuto: null });
      const [run] = await due();
      expect(await getRun(app, run)).toMatchObject({ kind: "coding-tour", parentId: root.id });
      write = async (_role, hand) => void await hand({ background: { problem: "已经发出的货也退了。" }, steps: [{ id: "S1", title: "金额按行算", segments: [{ file: "refund.ts", start: 1, end: 2, what: "只数没发货的行", why: [{ source: "guess", text: "可能是按行退" }] }] }] });
      await work(run);
      await setRunOutput(app, root.id, { tourAuto: null });
      expect(await due()).toEqual([]);

      // The code went on: what it said about code that stayed is kept, and only the rest is written.
      change("export function refundAmount(lines: Line[]) {\n  return lines.filter((l) => !l.shipped).length;\n}\n\nexport const currency = \"CNY\";\n", "再加一处");
      await setRunOutput(app, root.id, { tourAuto: null });
      const [second] = await due();
      const told: string[] = [];
      write = async ({ task }, hand) => {
        told.push(task, await hand({ steps: [{ id: "S2", title: "币种", segments: [{ keep: "K9" }, { file: "refund.ts", start: 5, end: 5, what: "写死人民币", why: [{ source: "none", text: "以后要支持别的币种吗？" }] }] }] }));
      };
      await work(second);
      expect(told[1]).toContain("没有能照旧的 K9");
      expect(told[0]).toMatch(/K1 refund\.ts:1-2 只数没发货的行[^]*只写这些：\n\n- refund\.ts:5\n/);
      expect((await readTour(app, root.id, mine)).tour).toMatchObject({ missed: [], background: { problem: "已经发出的货也退了。" }, steps: [{ id: "S1", segments: [{ what: "只数没发货的行" }] }, { id: "S2", segments: [{ what: "写死人民币" }] }] });
    } finally {
      app.config.agents.tour = { mode: "manual", minLines: 300, minFiles: 10 };
    }
  });

  it("writes one whatever its size when that was asked for with the work", async () => {
    const r = await reviewed({ tour: "auto" });
    expect(await tourMode(app, r)).toBe("auto");
    await sql(app.db, "update runs set finished_at = ?, output = json_set(output, '$.verdict', 'changes-requested') where id = ?", new Date().toISOString(), r.id);
    expect(await writeDueTours(app, Date.now() + 5 * 60_000)).toHaveLength(1);
  });

  it("neither asks for reasons nor keeps them when it is off", async () => {
    const { root } = await coding("off", "off");
    expect(await reasonsBrief(app, root)).toBe("");
    expect((await listTasks(app, root.id))[0].notes.filter((n) => n.kind === "reason")).toEqual([]);
  });
});
