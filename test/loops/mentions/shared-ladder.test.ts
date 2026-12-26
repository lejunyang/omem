import { afterEach, describe, expect, it, vi } from "vitest";
import * as decisionModel from "../../../src/kernel/asks/decision.ts";
import * as general from "../../../src/kernel/agent/backends/oneshot.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { all } from "../../../src/core/db.ts";
import { modelSendStats } from "../../../src/kernel/agent/ai/model-sends.ts";
import { waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { ladderToday } from "../../../src/kernel/runs/ladder.ts";
import { mentionUsage } from "../../../src/loops/mentions/handling.ts";
import { queueMention } from "../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { saveProbe } from "../../../src/loops/rules/probes/probes.ts";
import { mentionFixture } from "./mention-fixture.ts";

describe("有人找你按消息数模型请求", async () => {
  const { app, msg, store, group, useDecision, notifiedBy, reminded } = await mentionFixture();
  let seq = 0;
  async function ask(action: string, quick: typeof app.config.mentions.firstLook, outcome = "answered") {
    useDecision(true);
    const judge = {
      async fetch(_url: Parameters<typeof fetch>[0], init?: RequestInit) {
        type Question = { name: string; type: string; choices: { value: string }[] };
        const questions: Question[] = JSON.parse(String(init!.body)).questions;
        return Response.json({ answers: questions.map(q => {
          if (q.type === "predicate") return { name: q.name, type: q.type, probability: 0.95 };
          const choice = q.choices.some(c => c.value === "ignore") ? action : "assistant";
          return { name: q.name, type: q.type, choice, probabilities: q.choices.map(({ value }) => ({
            value, probability: value === choice ? 0.9 : 0.1 / (q.choices.length - 1),
          })) };
        }) });
      },
    };
    const sent = vi.spyOn(judge, "fetch");
    decisionModel.setDecisionFetchForTests(judge.fetch);
    app.config.mentions.firstLook = quick;
    app.config.agents.default = "look-decide";
    const point = vi.spyOn(general, "askModel").mockResolvedValue("模型写的要点");
    const run = vi.spyOn(runner, "runRole");
    const message = msg(`项目 A 周五验收吗 [${outcome}]`, { thread_id: `omt_ladder_${++seq}` });
    await store([message]);
    const triage = await waitForRun(app, (await queueMention(app, group, [message], "ou_owner"))!.id);
    expect(triage.output.triage).toMatchObject({ action });
    const look = triage.output.lookRun ? await waitForRun(app, String(triage.output.lookRun)) : null;
    const deepId = triage.output.handleRun ?? (look?.output.deep as { runId: string } | undefined)?.runId;
    if (deepId) expect((await waitForRun(app, String(deepId))).status).toBe("done");
    const calls = [
      ...sent.mock.calls.map(([, init]) => {
        const q = JSON.parse(String(init!.body)).questions[0];
        if (q.type === "predicate") return "firstlook";
        return q.choices.some((c: { value: string }) => c.value === "ignore") ? "triage" : "handler";
      }),
      ...point.mock.calls.map(c => c[2].task),
      ...run.mock.calls.map(c => c[1].role === "first-look" ? "quick" : "deep"),
    ].sort();
    const verdict = look && await all(app.db, "select verdict from handled_messages where actor = 'mention' and message_id=? and run_id=?", message.message_id, look.id);
    return { triage, look, verdict, calls };
  }
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    ["ignore", false, ["triage"], ["triage"]],
    ["ignore", true, ["triage"], ["triage"]],
    ["notify", false, ["triage", "reminder-point"], ["triage"]],
    ["notify", true, ["triage", "reminder-point"], ["triage", "quick"]],
    ["handle", false, ["triage", "handler", "deep"], ["triage", "deep"]],
    ["handle", true, ["triage", "handler", "quick", "firstlook"], ["triage", "quick"]],
  ] as const)("%s，帮你回复 %s，原来 %j，现在 %j", async (action, quick, oldCalls, newCalls) => {
    app.config.firstLook.ladder = "legacy";
    const old = await ask(action, quick);
    expect(old.calls).toEqual([...oldCalls].sort());
    if (action === "notify") expect((await reminded(old.triage.id))?.title).toContain("模型写的要点");
    vi.restoreAllMocks();
    app.config.firstLook.ladder = "shared";
    const current = await ask(action, quick);
    expect(current.calls).toEqual([...newCalls].sort());
    if (action === "notify" && !quick) expect((await reminded(current.triage.id))?.title).toContain("项目 A 周五验收吗");
    if (current.look) {
      expect(current.verdict).toEqual([{ verdict: "answered" }]);
      expect(current.look.output.delivered).toMatchObject({ to: "ephemeral" });
      expect((await notifiedBy(current.look.id))?.title).toContain("周三上线要你点头");
    }
  }, 90_000);

  it("原来只提醒时会再问要点，现在快看给 quiet 就不再发卡", async () => {
    app.config.firstLook.ladder = "shared";
    const { calls, look, verdict, triage } = await ask("notify", true, "quiet");
    expect(calls).toEqual(["quick", "triage"]);
    expect(verdict).toEqual([{ verdict: "quiet" }]);
    expect(await notifiedBy(look!.id)).toBeUndefined();
    expect(triage.output.nudgeRun).toBeUndefined();
  }, 60_000);

  it("原来份额内就能快看，现在总数先到，只提醒，处理份额和深查总数都留着", async () => {
    app.config.firstLook.ladder = "shared";
    const before = await ladderToday(app, "owner");
    const share = (await mentionUsage(app, "owner")).handle;
    app.config.firstLook.perDay.quick = before.quick.used;
    const { calls, triage, verdict } = await ask("handle", true);
    expect(calls).toEqual(["triage"]);
    expect(verdict).toEqual([{ verdict: "notify" }]);
    expect((await notifiedBy(triage.id))?.body).toContain("快看次数已到上限");
    expect((await mentionUsage(app, "owner")).handle).toBe(share);
    expect((await ladderToday(app, "owner")).deep).toEqual(before.deep);
    expect((await modelSendStats(app, 1)).daily).toContainEqual(expect.objectContaining({ task: "first-look:first-look", outcome: "held" }));
  }, 60_000);

  it("原来快看要求深查就交接，现在深查总数先到，只发一条简短提醒", async () => {
    app.config.firstLook.ladder = "shared";
    const before = await ladderToday(app, "owner");
    app.config.firstLook.perDay = { quick: null, deep: before.deep.used };
    const { calls, look, triage, verdict } = await ask("handle", true, "escalate");
    expect(calls).toEqual(["quick", "triage"]);
    expect(verdict).toEqual([{ verdict: "notify" }]);
    expect(look!.output.outcome).toBe("notify");
    expect((await notifiedBy(triage.id))?.body).toContain("深查次数已到上限");
    expect((await ladderToday(app, "owner")).quick.used).toBe(before.quick.used + 1);
    expect((await ladderToday(app, "owner")).deep.used).toBe(before.deep.used);
  }, 60_000);
  it("原来预查直接答也占处理份额，共用后仍占这份次数，快看总数留着", async () => {
    app.config.firstLook.ladder = "shared";
    app.config.firstLook.perDay.quick = 0;
    const before = await ladderToday(app, "owner");
    const share = (await mentionUsage(app, "owner")).handle;
    app.config.mentions.perDay.handle = share + 1;
    await saveProbe(app, { name: "查验收", description: "核对验收日期", runtime: "node", direct: true,
      code: "console.log('周五验收')" }, "owner");
    const quick = { probes: ["查验收"], canContinue: true };
    const first = await ask("handle", quick);
    expect(first.calls).toEqual(["triage"]);
    expect(first.verdict).toEqual([{ verdict: "answered" }]);
    vi.restoreAllMocks();
    const next = await ask("handle", quick);
    expect(next.calls).toEqual(["triage"]);
    expect(next.verdict).toEqual([{ verdict: "notify" }]);
    expect(await notifiedBy(next.triage.id)).toBeDefined();
    expect((await mentionUsage(app, "owner")).handle).toBe(share + 1);
    expect(await ladderToday(app, "owner")).toEqual(before);
  }, 60_000);
});
