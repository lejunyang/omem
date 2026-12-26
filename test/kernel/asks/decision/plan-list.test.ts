import { afterEach, expect, it } from "vitest";
import { createUser } from "../../../../src/core/users.ts";
import { DECISION_SCENES } from "../../../../src/kernel/asks/decision-scenes.ts";
import { combineAnswers } from "../../../../src/kernel/asks/decision-plan.ts";
import { listDecisionPlans, saveDecisionPlan } from "../../../../src/kernel/asks/plans/manage.ts";
import { extensions } from "../../../../src/kernel/modules/extension-points.ts";
import { ingestPlan } from "../../../../src/context/sources/ingest-plan.ts";
import { PLAN_TASKS } from "../../../../web/src/modules/agent/lib/decision-plan.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const open = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

it("每一份判断都说清判什么、答了会怎样，页面上的说法和服务端一致", async () => {
  const app = await open(), listed = await listDecisionPlans({ app, userId: "owner" });
  expect(new Set(listed.map(p => p.task))).toEqual(new Set(["ingest-precheck", "ingest-kind", "heartbeat-precheck", "triage", "notify-known", "doc-homing", "item", "follow", "step-ask", "meeting-outcomes"]));
  for (const p of listed) {
    const page = PLAN_TASKS.find(t => t.value === p.task)!;
    expect({ label: page.label, about: page.about, outcomes: page.outcomes ?? null, globalOnly: !!page.globalOnly, spaceLayer: !!page.spaces, perChat: !!page.perChat })
      .toEqual({ label: p.label, about: p.about, outcomes: p.outcomes, globalOnly: p.globalOnly, spaceLayer: p.spaceLayer, perChat: p.perChat });
    const { scene, combine } = await extensions("decisionPlan").find(s => s.task === p.task)!.plan(app);
    // 结论的叫法、主问题的先后和场景的门槛说的是同一组选项。
    if (combine.mode === "choice") {
      expect([...combine.order]).toEqual(Object.keys(p.outcomes!));
      expect(combine.order).toEqual(expect.arrayContaining([DECISION_SCENES[scene!.name].risky, DECISION_SCENES[scene!.name].cautious]));
    }
  }
  await createUser(app, { id: "lin", name: "小林" });
  expect((await listDecisionPlans({ app, userId: "lin" })).map(p => p.task)).not.toContain("notify-known");
});

it("几道题合起来算的方案也能加“答是就不做”的题", async () => {
  const app = await open(), answer = (choice: string, p = 0.9) => ({ choice, probabilities: { yes: choice === "yes" ? p : 1 - p, no: choice === "no" ? p : 1 - p }, by: "", confidence: null });
  const veto = { id: "bots", type: "yesno", instructions: "是不是只有机器人的构建通知？", pick: "no" } as const;
  const plan = { ...ingestPlan, questions: [ingestPlan.questions[0], veto] };
  expect(combineAnswers(plan, { mine: answer("yes"), bots: answer("yes") })!.match).toBe(false);
  expect(combineAnswers(plan, { mine: answer("yes"), bots: answer("yes", 0.6) })!.match).toBe(true);
  expect(combineAnswers(plan, { mine: answer("yes"), bots: answer("no") })!.match).toBe(true);
  const all = { ...plan, combine: { mode: "all", threshold: 0.7 } } as const;
  expect(combineAnswers(all, { mine: answer("yes"), bots: answer("no") })!.match).toBe(true);
  const save = (task: string, pick?: string) => saveDecisionPlan({ app, userId: "owner", spaces: null }, { task, scope: "global", reason: "测试", add: [{ id: veto.id, instructions: veto.instructions, pick }] }, "user");
  await expect(save("ingest-precheck", "yes")).rejects.toMatchObject({ status: 400 });
  await expect(save("doc-homing", "no")).rejects.toMatchObject({ status: 400 });
  await expect(save("step-ask")).rejects.toMatchObject({ status: 400 });
  expect((await save("ingest-precheck", "no")).plan.questions.at(-1)).toMatchObject({ id: "bots", pick: "no" });
});
