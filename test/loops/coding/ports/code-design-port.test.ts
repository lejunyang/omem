import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { git } from "../../../../src/core/git.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { addLocalMaterials } from "../../../../src/context/items/work/materials.ts";
import { saveReqs } from "../../../../src/context/items/work/requirements.ts";
import { createRun, getRun, setRunOutput, type RunContext } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { extend, extensions } from "../../../../src/kernel/modules/extension-points.ts";
import { setDisabledModules } from "../../../../src/kernel/modules/switch.ts";
import { modules, setKnownModules } from "../../../../src/kernel/modules/sync.ts";
import { codeDesigns } from "../../../../src/loops/coding/extension-points.ts";
import { runCodeTask } from "../../../../src/loops/coding/code.ts";
import { codeWork } from "../../../../src/loops/coding/tasks/code-works.ts";
import { runReqSplit, startReqSplit } from "../../../../src/loops/coding/tasks/req-split.ts";
import { designDigestOf, reviewContext, splitChangePoints, SPLIT_BRIEF } from "../../../../src/loops/coding/review/context.ts";
import { createDesign, decideDesign, designCounts, designForWork, getDesign, submitRevision } from "../../../../src/loops/designs/store.ts";
import { designCoderText, designDigest, designReviewText } from "../../../../src/loops/designs/work.ts";
import "../../../../src/loops/designs/hooks/coding.ts";

const known = modules();
afterEach(() => {
  vi.restoreAllMocks();
  setKnownModules(known);
  setDisabledModules(["test-code-designs"]);
});
afterEach(() => new Promise<void>(r => setImmediate(r)));

const reply = { text: "检查完成", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
async function setup(branchReview = false, withItem = false) {
  const app = await testApp();
  app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: {}, idleTimeoutMs: 60_000 });
  app.config.agents.default = "fake";
  const dir = join(app.home, "repo");
  mkdirSync(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "app.ts"), "export const value = 1;\n");
  git(dir, ["add", "."]);
  git(dir, ["-c", "user.name=Example", "-c", "user.email=example@example.com", "commit", "-qm", "初始代码"]);
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "repo", rootPath: dir });
  const item = withItem ? await upsertItem(app, undefined, { spaceId: "project-a", title: "调整订单" }) : null;
  if (item) {
    const { keys } = await saveReqs(app, [
      { op: "add", key: "order", title: "核对订单金额" },
      { op: "add", key: "note", space: "personal", title: "个人对账清单" },
      { op: "link", id: "$order", to: "$note", note: "单独记账" },
    ], { by: "user" }, { defaultSpace: item.spaceId, canRead() {}, canWrite() {} });
    await addLocalMaterials(app, item.id, [{ kind: "req", ref: keys.order }], "owner");
  }
  const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "project-a", title: "调整功能", input: {
    task: "调整功能", repos: ["project-a"], taskMode: false, preCheck: false, design: "always",
    ...(item ? { itemId: item.id } : {}),
    ...(branchReview ? { branches: { "project-a": "main" } } : {}),
  } });
  const base = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
  if (branchReview) await setRunOutput(app, r.id, { worktrees: [{ space: "project-a", path: dir, branch: "main", base, start: base, commits: true }], repos: [{ space: "project-a", diffBytes: 0, check: null }] });
  const events: unknown[] = [];
  const context: RunContext = { app, run: r, signal: new AbortController().signal, event: (_type, data) => { events.push(data); }, output: data => setRunOutput(app, r.id, data) };
  return { app, r, context, events };
}

const change = { decisions: [{ kind: "change", title: "金额在订单行上算", reqs: [], fields: {
  behavior: { brief: "页面合计 → 订单行计算", table: { head: ["情况", "结果"], rows: [["部分发货", "按行计算"]] } },
  where: { brief: "app.ts" }, callers: { brief: "页面" }, migration: { brief: "不涉及" },
} }] };

describe("编码方案扩展点", () => {
  it.each(["src/loops/coding/extension-points.ts", "src/loops/designs/hooks/coding.ts"])("%s 能单独原生加载", file => {
    execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify("./" + file)})`], { timeout: 120_000, windowsHide: true, stdio: "pipe" });
  }, 120_000);

  it("没有处理者：要求先写方案的交办直接进入编码，并可交变更说明", async () => {
    const { app, r, context, events } = await setup(false, true);
    setDisabledModules(["designs", "test-code-designs"]);
    expect(extensions("codeDesigns")).toEqual([]);
    const coder = vi.spyOn(runner, "runRole").mockResolvedValue(reply);
    try {
      const result = await runCodeTask(context);
      expect(result.verdict).toBe("no-changes");
      expect(coder).toHaveBeenCalledTimes(1);
      expect(coder.mock.calls[0][1].role).toBe("coder");
      expect(coder.mock.calls[0][1].addTools).toContain("submit_design");
      expect(coder.mock.calls[0][1].task).not.toContain("## 方案");
      const split = await startReqSplit(app, { itemId: String(r.input.itemId), userId: "owner" });
      await runReqSplit({ ...context, run: split, output: data => setRunOutput(app, split.id, data) });
      expect(coder.mock.calls[1][1]).toMatchObject({ role: "req-splitter", alsoRead: ["project-a"] });
      // The owner can read both spaces, but only the attached requirement belongs to this round.
      for (const task of [coder.mock.calls[0][1].task, (await reviewContext(app, r.id)).brief, coder.mock.calls[1][1].task]) {
        expect(task).toContain("核对订单金额");
        expect(task).not.toMatch(/个人对账清单|单独记账/);
      }
      expect(events).not.toContainEqual(expect.objectContaining({ phase: "design" }));
      expect((await codeWork(app, r.id))!.design).toBeNull();
      expect(await designForWork(app, r.id)).toBeNull();
      expect(await designDigestOf(app, r)).toBe("");
    } finally { app.db.close(); }
  }, 120_000);

  it("没有处理者：分支即使关联方案也按需求改动点拆分", async () => {
    const { app, r, context } = await setup(true);
    setDisabledModules(["designs", "test-code-designs"]);
    const d = await createDesign(app, { userId: "owner", spaceId: r.spaceId!, title: r.title, origin: "external", workId: r.id });
    await submitRevision(app, d.id, change);
    const split = vi.spyOn(runner, "runRole").mockImplementation(async (a, input) => {
      await setRunOutput(a, r.id, { changePoints: { round: 1, points: [] } });
      return reply;
    });
    try {
      await splitChangePoints(app, r.id, { ...context, runId: r.id });
      expect(split.mock.calls[0][1].task).toContain(SPLIT_BRIEF);
      expect(split.mock.calls[0][1].task).not.toContain("## 方案");
      expect((await codeWork(app, r.id))!.design).toBeNull();
      expect(await designDigestOf(app, r)).toBe("");
    } finally { app.db.close(); }
  }, 120_000);

  it("登记后：首轮等确认，通过后编码文字与旧函数一致", async () => {
    setDisabledModules(["test-code-designs"]);
    const { app, r, context, events } = await setup();
    const d = await createDesign(app, { userId: "owner", spaceId: r.spaceId!, title: r.title, origin: "own", workId: r.id });
    await submitRevision(app, d.id, change);
    const coder = vi.spyOn(runner, "runRole").mockResolvedValue(reply);
    try {
      expect((await runCodeTask(context)).verdict).toBe("awaiting-design");
      expect(coder).not.toHaveBeenCalled();
      expect(events).toContainEqual(expect.objectContaining({ phase: "design", text: "方案已交，等确认后再编码（这一轮先结束，不占并发）" }));
      await decideDesign(app, d.id, { action: "approve", by: "owner" });
      expect((await runCodeTask({ ...context, run: await getRun(app, r.id) })).verdict).toBe("no-changes");
      expect(coder.mock.calls[0][1].task).toContain(await designCoderText(app, await getDesign(app, d.id)));
      expect(coder.mock.calls[0][1].addTools).not.toContain("submit_design");
      expect((await codeWork(app, r.id))!.design).toEqual({ id: d.id, origin: "own", status: "approved", revision: 1, counts: designCounts((await getDesign(app, d.id)).body) });
    } finally { app.db.close(); }
  }, 120_000);

  it("登记后：外来方案的摘要、评审文字和拆分逐字沿用", async () => {
    setDisabledModules(["test-code-designs"]);
    const { app, r, context } = await setup(true);
    const d = await createDesign(app, { userId: "owner", spaceId: r.spaceId!, title: r.title, origin: "external", workId: r.id });
    const submitted = await submitRevision(app, d.id, change);
    const splitText = [
      "## 你这次只做拆分：把改动归到方案的决定上",
      "这条分支照上面“方案”一节的方案做（那是方案作者的，不要改写它）。不评问题，只看 diff 里每个改到的文件是在实现哪个决定：",
      "- 一个文件可以归到几个决定；只是顺带改动（格式化、生成的文件、锁文件）且说不上属于哪个决定的不归；",
      "- 归不上任何决定的文件不用列，宿主把它们算作“方案之外的改动”；",
      "- 路径照 diff 里的写（几个仓库时写成 仓库空间id/路径）。",
      "读完方案和 diff 后调用一次 `submit_change_points`，只传 `decisions`（每项 decision 和 files），再用一两句话说明：哪些决定没有对应的改动、方案之外的改动是什么。",
    ].join("\n");
    const split = vi.spyOn(runner, "runRole").mockImplementation(async a => {
      await setRunOutput(a, r.id, { designSplit: { round: 1, decisions: [] } });
      return reply;
    });
    try {
      const handler = codeDesigns();
      const going = (await handler.goesBy(app, r.id))!;
      expect(going.id).toBe(d.id);
      expect(await handler.designCoderText(app, going)).toBe(await designCoderText(app, submitted));
      expect(await designDigestOf(app, r)).toBe(await designDigest(app, r.id));
      expect(await handler.designReviewText(app, r.id)).toBe(await designReviewText(app, r.id));
      const before = await reviewContext(app, r.id);
      await splitChangePoints(app, r.id, { ...context, runId: r.id }, { note: "检查金额" });
      expect(split.mock.calls[0][1].task).toBe([before.reviewTask, splitText, "## 本人这次的要求\n\n检查金额"].join("\n\n"));
      expect((await codeWork(app, r.id))!.design).toEqual({ id: d.id, origin: "external", status: "assessed", revision: 1, counts: designCounts(submitted.body) });
    } finally { app.db.close(); }
  }, 120_000);

  it("登记后没有方案：只创建一份变更说明，交之前详情为空", async () => {
    setDisabledModules(["test-code-designs"]);
    const { app, r } = await setup();
    try {
      const handler = codeDesigns();
      expect((await handler.ensureDerived(app, r)).origin).toBe("derived");
      const d = (await designForWork(app, r.id))!;
      expect(await handler.ensureDerived(app, r)).toMatchObject({ id: d.id });
      expect((await codeWork(app, r.id))!.design).toBeNull();
      expect(await handler.splitText(app, r.id)).toBeNull();
      await submitRevision(app, d.id, change);
      expect((await codeWork(app, r.id))!.design).toMatchObject({ id: d.id, origin: "derived", revision: 1 });
      expect(await handler.goesBy(app, r.id)).toBeNull();
      expect(await handler.splitText(app, r.id)).toBeNull();
    } finally { app.db.close(); }
  }, 120_000);

  it("重复登记报错，关闭重复的提供方后恢复", () => {
    setDisabledModules([]);
    const first = codeDesigns();
    extend("test-code-designs", "codeDesigns", { ...first });
    expect(() => codeDesigns()).toThrow("codeDesigns 重复登记");
    setDisabledModules(["test-code-designs"]);
    expect(codeDesigns()).toBe(first);
    setKnownModules([...known, { id: "test-code-designs", label: "测试方案", extends: { codeDesigns: [first] } }]);
    setDisabledModules([]);
    expect(() => codeDesigns()).toThrow("codeDesigns 重复登记");
    setDisabledModules(["test-code-designs"]);
    expect(codeDesigns()).toBe(first);
  });
});
