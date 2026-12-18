import { rmSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { toolList } from "../../../src/agents/tools.ts";
import { roleNames, upkeepRoles } from "../../../src/kernel/agent/role-catalog.ts";
import { cancelRun, createRun, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { retryRun } from "../../../src/kernel/agent/run/retry.ts";
import { one } from "../../../src/core/db.ts";
import { createAsk, answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { consumerActive, contextActive } from "../../../src/kernel/modules/context-state.ts";
import { handlers, disabledRunModule } from "../../../src/kernel/runs/handlers.ts";
import { tickCiWatches, watchPush, fixWatch } from "../../../src/loops/coding/checks/code-ci.ts";
import { advanceWork, reconcileWaiting } from "../../../src/loops/coding/loop/advance.ts";
import { applyCodeRun } from "../../../src/loops/coding/run/apply.ts";
import { peerWorkspace } from "../../../src/loops/coding/peer-code.ts";
import { startReqSplit } from "../../../src/loops/coding/tasks/req-split.ts";
import { testApp } from "../../helpers.ts";

afterEach(() => syncModules({}));

it("关闭编码阻止排队运行、旧卡、CI、工作区和续轮，保留历史、材料和需求读取", async () => {
  const app = testApp();
  const tools = () => toolList().map(t => t.name);
  try {
    expect(upkeepRoles.has("req-splitter")).toBe(true);
    expect(consumerActive("coding.results")).toBe(true);
    expect(tools()).toContain("delegate_code");
    const run = createRun(app, { kind: "code", title: "修复示例", userId: "owner" });
    const ask = createAsk(app, { userId: "owner", runId: run.id, question: "再改一轮？",
      options: [{ label: "继续" }], context: { handler: "review-retry", codeRunId: run.id, notificationOnly: true } });

    syncModules({ modules: { disabled: ["coding"] } });
    expect(consumerActive("coding.results")).toBe(false);
    expect(contextActive("requirements")).toBe(true);
    expect(roleNames).not.toContain("coder");
    expect(upkeepRoles.has("req-splitter")).toBe(false);
    for (const kind of ["code", "review", "req-split"]) {
      expect(handlers.has(kind)).toBe(false);
      expect(disabledRunModule({ kind, input: "{}" }, () => undefined)).toBe("coding");
    }
    expect(disabledRunModule({ kind: "item-follow", input: "{}" }, () => undefined)).toBeUndefined();
    expect(tools()).not.toContain("delegate_code");
    for (const tool of ["code_workspace", "continue_code_run", "split_requirements", "code_ci", "apply_code_run"])
      expect(tools()).not.toContain(tool);
    expect(tools()).toEqual(expect.arrayContaining(["read_source", "req_tree", "find_symbol", "wait_answer", "create_space"]));
    expect(getRun(app, run.id).title).toBe(run.title);
    await expect(answerAsk(app, ask.id, { choice: 0, by: "owner" })).rejects.toThrow("模块 coding 已关闭");
    expect(getAsk(app, ask.id).lapsedAs).toBe("模块已关闭");
    expect(advanceWork(app, run.id)).toBeNull();
    expect(reconcileWaiting(app)).toEqual({ closed: 0, woken: 0, moved: 0 });
    await expect(peerWorkspace(app, run.id, "owner", { action: "brief" })).rejects.toThrow("模块 coding 已关闭");
    await expect(applyCodeRun(app, run.id)).rejects.toThrow("模块 coding 已关闭");
    expect(() => startReqSplit(app, { itemId: "missing", userId: "owner" })).toThrow("模块 coding 已关闭");
    await expect(tickCiWatches(app)).resolves.toBeUndefined();
    await expect(watchPush(app, { userId: "owner", pushed: [] })).resolves.toEqual([]);
    await expect(fixWatch(app, "missing", { by: "owner" })).rejects.toThrow("模块 coding 已关闭");

    syncModules({});
    expect(roleNames).toContain("coder");
    expect(handlers.has("code")).toBe(true);
    expect(tools()).toContain("delegate_code");
    await expect(answerAsk(app, ask.id, { choice: 0, by: "owner" })).rejects.toThrow();
  } finally {
    app.events.emit("close");
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});

it("关闭后重试不能提前唤醒额度等待，也不能复制评审或需求拆分；原排队仍可取消", async () => {
  const app = testApp();
  try {
    const until = new Date(Date.now() + 60_000).toISOString();
    const code = createRun(app, { kind: "code", title: "等待额度", userId: "owner", notBefore: until });
    setRunOutput(app, code.id, { quotaWait: { until } });
    const review = createRun(app, { kind: "review", title: "评审", userId: "owner" });
    const split = createRun(app, { kind: "req-split", title: "拆分", userId: "owner" });
    cancelRun(app, review.id);
    cancelRun(app, split.id);
    const count = () => one<{ n: number }>(app.db, "select count(*) n from runs")!.n;
    const before = count();
    syncModules({ modules: { disabled: ["coding"] } });
    for (const r of [code, review, split]) await expect(retryRun(app, r.id)).rejects.toThrow("模块 coding 已关闭");
    expect(one<{ at: string }>(app.db, "select not_before as at from runs where id=?", code.id)?.at).toBe(until);
    expect(getRun(app, code.id).output.quotaWait).toEqual({ until });
    expect(count()).toBe(before);
    expect(cancelRun(app, code.id).status).toBe("cancelled");
  } finally {
    app.events.emit("close");
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});
