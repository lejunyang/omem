import { owner, appFor, yaml, stage, setup } from "./flow-fixture.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { saveRole } from "../../../src/kernel/identity/permissions.ts";
import { decide, decisionReady } from "../../../src/kernel/asks/decision.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { ensureLibraryRepo } from "../../../src/core/git.ts";
import { answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { createRun, getRun, setRunOutput, __testHandlers } from "../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { addLocalMaterials } from "../../../src/context/items/work/materials.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { createDesign, decideDesign, setDesignStatus } from "../../../src/loops/designs/store.ts";
import { listFlows, readFlow, saveFlow } from "../../../src/loops/flows/definitions.ts";
import { advance, flowStageCards, flowView, ownerAction, proposeFlow, reopenStage, reportStage, startFlow } from "../../../src/loops/flows/engine.ts";
import { getStage } from "../../../src/loops/flows/store.ts";
import { artifactInbox, collectInbox } from "../../../src/kernel/agent/run/artifacts.ts";
import { askRetry } from "../../../src/loops/coding/review/decisions.ts";
import { recordTests } from "../../../src/context/items/work/req-tests.ts";
import { findObject } from "../../../src/loops/flows/objects.ts";
import { addTask, updateTask } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { addCodeNote, markNotesDelivered } from "../../../src/loops/coding/code-steer.ts";

describe("对象与工具", () => {
  it("发起阶段已经完成时，跟着交办的阶段直接展示原来的补审选项，重试不重开阶段或仓库检查", async () => {
    const { app, item, s } = await setup([stage("review", { by: { object: "code-work" } }), stage("comment", { by: "wait" })]);
    const code = await createRun(app, { userId: item.userId, kind: "code", spaceId: item.spaceId, title: "项目甲检查", input: { itemId: item.id, repos: [item.spaceId] } });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: code.id }], item.userId);
    await advance(app, item.id);
    expect((await s("review")).by).toBe(`code-work:${code.id}`);
    const ask = await askRetry(app, code, null, [{ name: "reviewer", check: "功能", error: "后端暂不可用" }], { all: true, partial: false });
    await setRunOutput(app, code.id, { reviewAskId: ask.id, reviewRetryAskId: ask.id, reviewStage: "checks" });
    await run(app.db, "update runs set status='failed' where id=?", code.id);
    const card = (await flowStageCards(app, item.id, item.userId)).get("review");
    expect(card).toMatchObject({ askId: ask.id, linked: true });
    expect(card?.options.map(x => x.label)).toEqual(["重试评审", "不用了"]);
    expect(card?.textAction).toBe("补充要求并重试");
    expect((await flowStageCards(app, item.id, "someone-else")).size).toBe(0);
    await answerAsk(app, ask.id, { choice: 0, by: item.userId });
    await advance(app, item.id);
    expect(await s("review")).toMatchObject({ state: "doing", by: `code-work:${code.id}` });
    expect((await s("comment")).state).toBe("pending");
    expect((await flowStageCards(app, item.id, item.userId)).get("review")).toBeUndefined();
    expect(await all(app.db, "select kind from runs where parent_id=?", code.id)).toEqual([{ kind: "review" }]);
  });
  it("运行交 done 不越过对象状态规则；对象完成需要本人确认时另问本人", async () => {
    const { app, item, s } = await setup([stage("a", { done: { object: "code-work", status: "done" } }), stage("b", { by: { object: "code-work" }, done: "confirm" })]);
    const carrier = (await s("a")).by!;
    const code = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "退款", input: { itemId: item.id } });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: code.id }], "owner");
    await reportStage(app, item.id, "a", { state: "done", note: "材料已交", evidence: [carrier] }, { actor: "assistant", runId: carrier });
    expect((await s("a")).state).toBe("doing");
    await setRunOutput(app, code.id, { verdict: "approved" }); await run(app.db, "update runs set status='done' where id=?", code.id);
    await advance(app, item.id); expect((await s("a")).state).toBe("done");
    expect(await s("b")).toMatchObject({ state: "doing", waitingOn: "owner" });
    const confirmation = (await s("b")).askId!;
    expect((await getAsk(app, confirmation)).question).toContain(`[交办运行](#/runs/${code.id})`);
    await reportStage(app, item.id, "b", { state: "done", note: "退款修改已核对", evidence: [carrier] }, { actor: "assistant" });
    expect(await s("b")).toMatchObject({ askId: confirmation, evidence: [`code-work:${code.id}`, carrier] });
    expect((await getAsk(app, confirmation)).question).toContain("退款修改已核对");
    expect(await all(app.db, "select id from asks where json_extract(context,'$.stageId')='b'")).toEqual([{ id: confirmation }]);
    await answerAsk(app, (await s("b")).askId!, { choice: 1, text: "还需要补充测试", by: "owner" });
    expect(await s("b")).toMatchObject({ state: "doing", attempt: 2 }); expect((await s("b")).by).not.toBe(`code-work:${code.id}`);
    expect((await getRun(app, (await s("b")).by!)).input.task).toContain("还需要补充测试");
  });
  it("承担者先报完成、随后交办完成时，原确认卡补上交办依据", async () => {
    const { app, item, s } = await setup([stage("fix", { by: { object: "code-work" }, done: "confirm" })]);
    const code = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "退款", input: { itemId: item.id } });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: code.id }], "owner");
    const carrier = (await s("fix")).control.runId!;
    await reportStage(app, item.id, "fix", { state: "done", note: "已核对退款改动", evidence: [carrier] }, { actor: "assistant", runId: carrier });
    const confirmation = (await s("fix")).askId!;
    await setRunOutput(app, code.id, { verdict: "approved" });
    await run(app.db, "update runs set status='done' where id=?", code.id);
    await advance(app, item.id);
    expect(await s("fix")).toMatchObject({ askId: confirmation, evidence: [carrier, `code-work:${code.id}`] });
    expect((await getAsk(app, confirmation)).question).toContain("已核对退款改动");
    expect((await getAsk(app, confirmation)).stageCard?.sections.find(section => section.label === "依据")?.text).toContain(code.id);
  });
  it("编码对象从 run 材料找交办，评审 approved 后完成（无需应用）；事件能找到关联事项", async () => {
    const { app, item, s } = await setup([stage("a", { by: { object: "code-work" } }), stage("b", { by: "wait" })]);
    const r = await createRun(app, { kind: "code", spaceId: "personal", title: "实现退款", input: { itemId: item.id, repos: ["personal"] }, userId: "owner" });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: r.id }], "owner");
    await advance(app, item.id); expect((await s("a")).by).toBe(`code-work:${r.id}`);
    await setRunOutput(app, r.id, { verdict: "approved" }); await run(app.db, "update runs set status='done' where id=?", r.id);
    await app.emit({ type: "changed", entity: "code-task", id: r.id }); await advance(app, item.id);
    expect((await s("a")).state).toBe("done"); expect((await s("b")).state).toBe("doing");
    await reopenStage(app, item.id, "b", "重新核验", [], owner);
    await reopenStage(app, item.id, "a", "回看", [], owner);
    expect((await s("a")).state).toBe("doing");
    expect((await s("a")).by).not.toBe(`code-work:${r.id}`);
    await setRunOutput(app, r.id, { discardedAt: "2026-11-15" }); expect(await findObject(app, item, "code-work")).toBeNull();
  });
  it("跟着交办的段被自己的运行报成等交办，交办评审通过后照样完成；等本人的不跟", async () => {
    const { app, item, s } = await setup([stage("a", { by: { object: "code-work" } }), stage("b", { by: "wait" })]);
    const r = await createRun(app, { kind: "code", spaceId: "personal", title: "同一分支上别的事项的交办", input: { itemId: item.id, repos: ["personal"] }, userId: "owner" });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: r.id }], "owner");
    await run(app.db, "update item_stages set state='blocked', waiting_on='同分支的交办编码与评审' where item_id=? and stage_id='a'", item.id);
    await setRunOutput(app, r.id, { verdict: "approved" }); await run(app.db, "update runs set status='done' where id=?", r.id);
    await advance(app, item.id);
    expect((await s("a")).state).toBe("done"); expect((await s("b")).state).toBe("doing");
    const other = await setup([stage("a", { by: { object: "code-work" } })]);
    const r2 = await createRun(other.app, { kind: "code", spaceId: "personal", title: "交办", input: { itemId: other.item.id, repos: ["personal"] }, userId: "owner" });
    await addLocalMaterials(other.app, other.item.id, [{ kind: "run", ref: r2.id }], "owner");
    await run(other.app.db, "update item_stages set state='blocked', waiting_on='owner' where item_id=? and stage_id='a'", other.item.id);
    await advance(other.app, other.item.id);
    expect((await other.s("a")).state).toBe("blocked");
  });
  it("跟着交办的段按本人意见重做：运行发起交办后结束，段跟着新交办走，不报卡住", async () => {
    const { app, item, s } = await setup([stage("a", { by: { object: "code-work" } }), stage("b", { by: "wait" })]);
    const old = await createRun(app, { kind: "code", spaceId: "personal", title: "第一次交办", input: { itemId: item.id, repos: ["personal"] }, userId: "owner" });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: old.id }], "owner");
    await setRunOutput(app, old.id, { verdict: "approved" }); await run(app.db, "update runs set status='done', created_at='2026-01-01T00:00:00.000Z' where id=?", old.id);
    await advance(app, item.id); expect((await s("a")).state).toBe("done");
    await reopenStage(app, item.id, "a", "设计稿换了图标，按新稿改", [], owner, { feedback: true });
    const stageRun = (await s("a")).by!;
    expect((await getRun(app, stageRun)).kind).toBe("flow-stage");
    const next = await createRun(app, { kind: "code", spaceId: "personal", title: "换图标", input: { itemId: item.id, repos: ["personal"] }, userId: "owner" });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: next.id }], "owner");
    await setRunOutput(app, stageRun, { text: "已交办换图标" }); await run(app.db, "update runs set status='done' where id=?", stageRun);
    await advance(app, item.id);
    expect(await s("a")).toMatchObject({ state: "doing", by: `code-work:${next.id}` });
    expect((await s("a")).control.feedback).toBeUndefined();
    await setRunOutput(app, next.id, { verdict: "approved" }); await run(app.db, "update runs set status='done' where id=?", next.id);
    await advance(app, item.id); expect((await s("a")).state).toBe("done");
  });
  it("重开前的交办不算返工结果；重开后继续交办才推进", async () => {
    const { app, item, s } = await setup([stage("a", { by: { object: "code-work" } }), stage("b", { by: "wait" })]);
    const old = await createRun(app, { kind: "code", spaceId: "personal", title: "第一次交办", input: { itemId: item.id, repos: ["personal"] }, userId: "owner" });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: old.id }], "owner");
    await setRunOutput(app, old.id, { verdict: "approved" }); await run(app.db, "update runs set status='done', created_at='2026-01-01T00:00:00.000Z' where id=?", old.id);
    await advance(app, item.id); expect((await s("a")).state).toBe("done");
    const direct = await createRun(app, { kind: "code", spaceId: "personal", title: "退款单加运费说明", input: { itemId: item.id, repos: ["personal"] }, userId: "owner" });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: direct.id }], "owner");
    await setRunOutput(app, direct.id, { verdict: "approved" }); await run(app.db, "update runs set status='done',created_at=? where id=?", new Date(Date.now() - 1000).toISOString(), direct.id);
    await advance(app, item.id); expect((await s("a")).state).toBe("done");
    await reopenStage(app, item.id, "a", "本人要求退款单加运费说明", [], owner, { feedback: true });
    const stageRun = (await s("a")).by!;
    await setRunOutput(app, stageRun, { text: "运费说明已在现有交办里" }); await run(app.db, "update runs set status='done' where id=?", stageRun);
    await advance(app, item.id);
    expect(await s("a")).toMatchObject({ state: "blocked", note: expect.stringContaining("旧交办不能作为这一次的结果") });
    const next = await createRun(app, { kind: "code", spaceId: "personal", title: "继续改退款单", input: { itemId: item.id, repos: ["personal"], continueFrom: direct.id }, userId: "owner" });
    await setRunOutput(app, next.id, { verdict: "approved" }); await run(app.db, "update runs set status='done' where id=?", next.id);
    await advance(app, item.id);
    expect(await s("a")).toMatchObject({ state: "done", by: `code-work:${direct.id}` });
  });
  it.each(["done", "wontdo", "unfinished", "review-failed", "handoff"])("返工跟随已在运行的第九轮，按新修改项和评审结果推进：%s", async (outcome) => {
    const { app, item, s } = await setup([stage("code", { by: { object: "code-work" } }), stage("later", { by: "wait" })]);
    const work = await createRun(app, { kind: "code", spaceId: "personal", title: "改退款单", input: { itemId: item.id, repos: ["personal"], round: 9 }, userId: "owner" });
    await run(app.db, "update runs set status='running',created_at=? where id=?", new Date(Date.now() - 60000).toISOString(), work.id);
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: work.id }], "owner");
    await advance(app, item.id);
    await reopenStage(app, item.id, "code", "补充退款原因", [], owner, { feedback: true });
    const stageRun = (await s("code")).control.runId!;
    expect((await getRun(app, stageRun)).input.task).toContain("不报 blocked，也不要再起一轮");
    const after = (await s("code")).control.objectAfter!;
    if (outcome === "handoff") {
      const { note } = await addCodeNote(app, work.id, "补充退款原因", "owner");
      await markNotesDelivered(app, work.id, [note]);
    } else {
      const task = await addTask(app, work.id, { title: "补充退款原因", kind: "owner" }, "owner");
      await run(app.db, "update code_tasks set created_at=? where id=?", new Date(Date.parse(after) + 1).toISOString(), task.id);
      await updateTask(app, work.id, task.seq, { coderRun: work.id, state: outcome === "unfinished" ? "owner" : outcome === "wontdo" ? "wontdo" : "done", ...(outcome === "wontdo" ? { answer: "字段已经由通用表单提供" } : {}) });
    }
    await run(app.db, "insert into item_stage_log (item_id, stage_id, at, from_state, to_state, actor, note) values (?,?,?,?,?,?,?)", item.id, "code", new Date().toISOString(), "doing", "blocked", "assistant", "原交办第 9 轮结束后才能启动新一轮");
    await reportStage(app, item.id, "code", { state: "blocked", waitingOn: "下一轮", note: "等下一轮" }, { actor: "assistant", runId: stageRun });
    expect(await s("code")).toMatchObject({ state: "doing", by: `code-work:${work.id}`, note: expect.stringContaining("第 9 轮") });
    await run(app.db, "update runs set status='done' where id=?", stageRun);
    await setRunOutput(app, work.id, { verdict: outcome === "review-failed" ? "changes" : "approved" });
    await run(app.db, "update runs set status='done',finished_at=? where id=?", new Date(Date.parse(after) + 5000).toISOString(), work.id);
    await advance(app, item.id);
    const blocked = outcome === "unfinished" ? "补充退款原因" : outcome === "review-failed" ? "评审没有通过" : null;
    expect((await s("code")).state).toBe(blocked ? "blocked" : "done");
    if (blocked) expect((await s("code")).note).toContain(blocked);
    // What the stage run wrote while the round was still going is not shown over the host's newer reason.
    if (blocked) expect((await flowView(app, item.id)).stages.find((x) => x.id === "code")).toMatchObject({ note: expect.stringContaining(blocked), result: "" });
    expect((await one<{ n: number }>(app.db, "select count(*) n from runs where kind='code'"))?.n).toBe(1);
    if (!blocked) return;
    // The owner pushes the branch themselves: the work has ended, so the unpassed review no longer holds
    // the stage; a change the owner asked for and nobody did still does.
    await setRunOutput(app, work.id, { appliedAt: new Date().toISOString(), settled: "pushed-outside" });
    await advance(app, item.id);
    expect((await s("code")).state).toBe(outcome === "review-failed" ? "done" : "blocked");
  });
  it("跟着分支评审的段按本人意见重做：任务是带 rereview_of 复审，不发起编码交办", async () => {
    const { app, item, s } = await setup([stage("a", { by: { object: "code-work" }, done: { object: "code-work", status: ["findings", "review-ok"] } })]);
    const review = await createRun(app, { kind: "code", spaceId: "personal", title: "同事分支的评审", input: { itemId: item.id, repos: ["personal"], branches: { personal: "feature/refund" } }, userId: "owner" });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: review.id }], "owner");
    await advance(app, item.id); expect((await s("a")).by).toBe(`code-work:${review.id}`);
    await reopenStage(app, item.id, "a", "群里说图标要换成耳麦", [], owner, { feedback: true });
    const task = String((await getRun(app, (await s("a")).by!)).input.task);
    expect(task).toContain(`rereview_of=${review.id}`);
    expect(task).toContain("不要发起 delegate_code");
    expect(task).not.toContain("按这件事的需求点发起交办");
  });
  it("评审段重开后卡住：只跟新复审的结论，本人自己的卡住不动", async () => {
    const { app, item, s } = await setup([stage("a", { by: { object: "code-work" }, done: { object: "code-work", status: ["findings", "review-ok"] } }), stage("b", { by: "wait" })]);
    const review = await createRun(app, { kind: "code", spaceId: "personal", title: "同事分支的评审", input: { itemId: item.id, repos: ["personal"], branches: { personal: "feature/refund" } }, userId: "owner" });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: review.id }], "owner");
    await advance(app, item.id);
    await reopenStage(app, item.id, "a", "群里说图标要换成耳麦", [], owner, { feedback: true });
    const stageRun = (await s("a")).by!;
    await run(app.db, "update runs set status='done' where id=?", stageRun);
    await advance(app, item.id); expect((await s("a")).state).toBe("blocked");
    const later = new Date(Date.now() + 60_000).toISOString();
    await setRunOutput(app, review.id, { verdict: "changes-requested" }); await run(app.db, "update runs set status='done', finished_at=? where id=?", later, review.id);
    await advance(app, item.id);
    expect((await s("a")).state).toBe("blocked");
    const fresh = await createRun(app, { kind: "code", spaceId: "personal", title: "重新评审同事分支", input: { itemId: item.id, repos: ["personal"], branches: { personal: "feature/refund" }, rereviewOf: review.id }, userId: "owner" });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: fresh.id }], "owner");
    await setRunOutput(app, fresh.id, { verdict: "changes-requested" }); await run(app.db, "update runs set status='done', finished_at=? where id=?", later, fresh.id);
    await advance(app, item.id);
    expect(await s("a")).toMatchObject({ state: "done", by: `code-work:${fresh.id}` });
    expect((await s("a")).note).toContain("有了结果");
    expect((await s("b")).state).toBe("doing");
    const other = await setup([stage("a", { by: { object: "code-work" }, done: { object: "code-work", status: ["findings", "review-ok"] } })]);
    const r2 = await createRun(other.app, { kind: "code", spaceId: "personal", title: "评审", input: { itemId: other.item.id, repos: ["personal"], branches: { personal: "feature/x" } }, userId: "owner" });
    await addLocalMaterials(other.app, other.item.id, [{ kind: "run", ref: r2.id }], "owner");
    await run(other.app.db, "update item_stages set state='blocked', waiting_on='owner', since='2026-01-01T00:00:00.000Z' where item_id=? and stage_id='a'", other.item.id);
    await run(other.app.db, "insert into item_stage_log(item_id,stage_id,at,from_state,to_state,actor,run_id,refs,note,round) values(?,?,?,?,?,?,?,?,?,?)", other.item.id, "a", "2026-01-01T00:00:00.000Z", "doing", "blocked", "owner", null, "[]", "三次仍未确认", 1);
    await setRunOutput(other.app, r2.id, { verdict: "changes-requested" }); await run(other.app.db, "update runs set status='done', finished_at=? where id=?", later, r2.id);
    await advance(other.app, other.item.id);
    expect((await other.s("a")).state).toBe("blocked");
  });
  it("本人完成上一段时写的话已经定了下一段：下一段任务带上原话；拿不准就等新依据", async () => {
    const flow = [stage("a", { by: "wait" }), stage("pick", { by: "owner", note: "在评审概览里定每个问题", done: "定好了要发的问题" }), stage("send", { note: "把定为改的问题发到合并请求" })];
    const { app, item, s } = await setup(flow, { autoAdvance: 20 });
    vi.mocked(decisionReady).mockResolvedValue(true);
    vi.mocked(decide).mockResolvedValue({ choice: "yes", probabilities: { yes: 0.9, no: 0.1 }, confidence: 0.9, by: "test" });
    await ownerAction(app, item.id, "a", "done", "问题都认可，发到 MR 吧", "owner");
    expect(vi.mocked(decide).mock.calls[0][2]).toMatchObject({ type: "yesno" });
    expect(JSON.stringify(vi.mocked(decide).mock.calls[0][1])).toContain("问题都认可，发到 MR 吧");
    expect(await s("pick")).toMatchObject({ state: "done", askId: null });
    expect((await s("pick")).note).toContain("你在「a」时已经说了：问题都认可，发到 MR 吧");
    expect((await s("send")).state).toBe("doing");
    expect(String((await getRun(app, (await s("send")).by!)).input.task)).toContain("「a」：问题都认可，发到 MR 吧");

    const unsure = await setup(flow, { autoAdvance: 20 });
    vi.mocked(decide).mockResolvedValue({ choice: "yes", probabilities: { yes: 0.55, no: 0.45 }, confidence: 0.55, by: "test" });
    await ownerAction(unsure.app, unsure.item.id, "a", "done", "先看看", "owner");
    expect(await unsure.s("pick")).toMatchObject({ state: "doing", by: "owner", waitingOn: "owner" });
    expect((await unsure.s("pick")).note).toBe("等你：在评审概览里定每个问题");
    expect((await unsure.s("pick")).askId).toBeNull();
    // The owner's own step is done without having to write why.
    await ownerAction(unsure.app, unsure.item.id, "pick", "done", "", "owner");
    expect(await unsure.s("pick")).toMatchObject({ state: "done", note: "本人做完了" });
  });
  it("运行没交结果：卡片分段写，内部编号连同代码引号一起去掉", async () => {
    const { app, item, s } = await setup([stage("a")]);
    const stageRun = (await s("a")).by!;
    await setRunOutput(app, stageRun, { text: "查过了。\n\n已交办：`r0mabcdefghijk12`" }); await run(app.db, "update runs set status='done' where id=?", stageRun);
    await advance(app, item.id);
    expect((await s("a")).state).toBe("blocked");
    const ask = await getAsk(app, (await s("a")).askId!);
    const card = ask.question;
    expect(card).toContain("**「a」卡住了**");
    expect(card).toContain("这一段的运行结束了，没有交代结果。\n\n**运行最后说的**\n查过了。");
    expect(card).not.toContain("``");
    expect(ask.stageCard?.textAction).toBe("按这句话处理");
  });
  it("方案对象只接受本人的本版确认；助手确认不算", async () => {
    const app = await appFor(); const item = await upsertItem(app, undefined, { title: "方案事项", spaceId: "personal" }, "user");
    const d = await createDesign(app, { title: "退款方案", spaceId: "personal", itemId: item.id, origin: "own", userId: "owner" });
    await saveFlow(app, yaml([stage("a", { by: { object: "design" } })]), "user");
    await startFlow(app, item.id, "demo", owner);
    await setDesignStatus(app, d.id, "review"); await decideDesign(app, d.id, { action: "approve", by: "assistant" });
    await advance(app, item.id); expect((await getStage(app, item.id, "a")).state).toBe("doing");
    await setDesignStatus(app, d.id, "review"); await decideDesign(app, d.id, { action: "approve", by: "owner" });
    await advance(app, item.id); expect((await getStage(app, item.id, "a")).state).toBe("done");
  });
  it("对象下游待复核时直接重读对象，仍完成就恢复 done", async () => {
    const { app, item, s } = await setup([stage("a", { by: "wait" }), stage("b", { by: { object: "code-work" } }), stage("c", { by: "wait" })], { autoAdvance: 20 });
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "退款", input: { itemId: item.id } });
    await addLocalMaterials(app, item.id, [{ kind: "run", ref: r.id }], "owner");
    await setRunOutput(app, r.id, { verdict: "approved" }); await run(app.db, "update runs set status='done' where id=?", r.id);
    await ownerAction(app, item.id, "a", "done", "需求已确认", "owner"); expect((await s("b")).state).toBe("done");
    await reopenStage(app, item.id, "a", "补充需求", [], owner); expect((await s("b")).state).toBe("stale");
    await ownerAction(app, item.id, "a", "done", "仍成立", "owner"); expect(await s("b")).toMatchObject({ state: "done", attempt: 1 });
  });
  it("工具同时限制事项主人、用户空间和运行可写空间；read_item 带流程", async () => {
    const { app, item } = await setup([stage("a", { by: "wait" })]);
    await createUser(app, { id: "member-a", name: "成员甲" }); await createSpace(app, { id: "other", name: "项目 A" });
    const ctx: ToolContext = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" };
    for (const denied of [{ ...ctx, userId: "member-a" }, { ...ctx, spaces: ["other"] }, { ...ctx, spaces: ["personal"], writable: [] }]) {
      const r = await callTool(denied, "stage_report", { item: item.id, stage: "a", state: "blocked", note: "待权限" }); expect(r.isError).toBe(true);
    }
    expect((await callTool(ctx, "stage_report", { item: item.id, stage: "a", state: "blocked", note: "待权限", waiting_on: "owner" })).isError).toBe(false);
    const read = await callTool(ctx, "read_item", { item_id: item.id }); expect(JSON.parse(read.text).flow.stages[0]).toMatchObject({ state: "blocked", waitingOn: "owner" });
    expect((await callTool(ctx, "list_flows", { item: item.id })).isError).toBe(false);
  });
  it("阶段可访问材料挂的仓库及业务空间，不能访问本人无权读取的仓库", async () => {
    const app = await appFor();
    const role = await saveRole(app, { id: "delegator", name: "编码交办", scope: "global", permissions: ["code.delegate"] });
    const userId = (await createUser(app, { id: "member-a", name: "小王", role: role.id })).id;
    await createSpace(app, { id: "business", name: "项目 A" });
    for (const id of ["repo-b", "repo-private"]) {
      const rootPath = join(app.home, id);
      mkdirSync(rootPath);
      ensureLibraryRepo(rootPath);
      await createSpace(app, { id, name: id, rootPath, ...(id === "repo-b" ? { parentId: "business" } : {}) });
    }
    await addMember(app, "business", userId, "editor");
    const item = await upsertItem(app, undefined, { title: "核对退款", userId, spaceId: "personal-member-a" }, "user");
    await addLocalMaterials(app, item.id, [{ kind: "repo", ref: "repo-b", branch: "main" }, { kind: "repo", ref: "repo-private", branch: "main" }], "owner");
    await startFlow(app, item.id, { stages: [{ id: "work", name: "修改", by: { run: {} }, fixed: false }] }, { actor: "owner", userId });
    await ownerAction(app, item.id, "work", "confirm", "", userId);
    const stageRun = (await getStage(app, item.id, "work")).control.runId!;
    vi.spyOn(runner, "runRole").mockImplementationOnce(async (_app, request) => {
      expect(request.spaces).toEqual([item.spaceId, "repo-b", "business"]);
      const ctx: ToolContext = { app, userId, actor: "agent", role: "assistant", runId: stageRun, spaceId: item.spaceId, spaces: request.spaces!, writable: request.spaces!, tools: null };
      const delegate = (repo: string) => callTool(ctx, "delegate_code", { repo_spaces: [repo], space: "repo-b", item_id: item.id, task: "修复退款说明", conditions: [] });
      const denied = await delegate("repo-private");
      expect(denied.isError).toBe(true);
      expect(denied.text).toContain("空间 repo-private");
      const work = await delegate("repo-b");
      expect(work.isError, work.text).not.toBe(true);
      const code = (await one<{ id: string }>(app.db, "select id from runs where kind='code' and parent_id=?", stageRun))!;
      expect((await getRun(app, code.id)).input.repos).toEqual(["repo-b"]);
      expect((await callTool(ctx, "read_run", { run_id: code.id })).isError).not.toBe(true);
      return { text: "已交办", agent: "fake", stopReason: "end_turn", profileId: "fake", ai: { profile: "fake" } };
    });
    await __testHandlers.get("flow-stage")!({ app, run: await getRun(app, stageRun), signal: new AbortController().signal, event: () => {}, output: () => {} });
    expect(runner.runRole).toHaveBeenCalledOnce();
  });
  it("save_flow 是待确认草稿，非指定确认人的回答不落盘，启用才保存", async () => {
    const app = await appFor(), raw = yaml([stage("a", { by: "owner" })]);
    const a = await proposeFlow(app, raw, { actor: "assistant", userId: "owner" });
    expect(a.question).toContain("你来做"); expect(existsSync(join(app.libraryDir, "_flows", "demo.yaml"))).toBe(false);
    await expect(answerAsk(app, a.id, { choice: 0, by: "another" })).rejects.toMatchObject({ status: 403 }); expect(listFlows(app)).toEqual([]);
    const b = await proposeFlow(app, raw, { actor: "assistant", userId: "owner" });
    await answerAsk(app, b.id, { choice: 0, by: "owner" }); expect((await readFlow(app, "demo")).name).toBe("示例交付");
  });
  it("验证阶段：这一段的运行交的用例带着截图进流程视图，同一条只留最新的，没通过和没做的排前面", async () => {
    const { app, item, s } = await setup([stage("verify", { name: "验证", done: "confirm" }), stage("after", { by: "owner" })]);
    const runId = (await s("verify")).control.runId!;
    const inbox = artifactInbox(app, runId);
    mkdirSync(inbox, { recursive: true });
    // A 1×1 PNG stands in for a screenshot.
    writeFileSync(join(inbox, "refund-step.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
    const shots = (await collectInbox(app, runId, { source: "agent", by: "assistant" })).made;
    expect(shots).toHaveLength(1);
    await recordTests(app, { runId, workId: null, spaceId: "personal", round: 1, by: "assistant", tests: [
      { name: "整单退款到账", status: "failed", mode: "预发 · 测试账号", note: "金额对不上" },
      { name: "部分退款不退运费", status: "passed", mode: "预发 · 测试账号", note: "下单、申请部分退款、看到运费没退", artifacts: shots },
    ] });
    await new Promise((r) => setTimeout(r, 5));
    await recordTests(app, { runId, workId: null, spaceId: "personal", round: 1, by: "assistant", tests: [{ name: "整单退款到账", status: "passed", mode: "预发 · 测试账号", note: "重做后金额一致" }, { name: "退款后再下单", status: "skipped", note: "没有可用的账号" }] });
    const view = (await flowView(app, item.id)).stages;
    const tests = view.find((x) => x.id === "verify")!.tests;
    expect(tests.map((t) => [t.name, t.status])).toEqual([["退款后再下单", "skipped"], ["整单退款到账", "passed"], ["部分退款不退运费", "passed"]]);
    expect(tests.find((t) => t.name === "部分退款不退运费")!.artifacts).toEqual([expect.objectContaining({ kind: "image", name: "refund-step.png" })]);
    expect(tests.find((t) => t.name === "整单退款到账")).toMatchObject({ note: "重做后金额一致", mode: "预发 · 测试账号", req: null, runId });
    expect(view.find((x) => x.id === "after")!.tests).toEqual([]);
  });
});
