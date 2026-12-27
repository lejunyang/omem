import { expect, it, vi } from "vitest";
import * as db from "../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { runAudience } from "../../../src/kernel/identity/permissions.ts";
import { listReplays, replayCoachText, replayDigest, replayStatus, touchedBy } from "../../../src/loops/improve/replay.ts";
import { at, oldSource, pastAsk, testApp } from "./eval-fixture.ts";
import { caseQuestions } from "../../../src/loops/improve/evals/turns.ts";

it("复盘清单和早报只展示查看者能读的原问答和重答，先核对范围再取最近几题", async () => {
  const app = await testApp();
  const member = await createUser(app, { name: "小王" });
  const hidden = personalSpaceId(member.id);
  for (const [id, scope] of [["open", ["personal"]], ["mixed", ["personal", hidden]]] as const) {
    await db.run(app.db, "insert into runs(id,user_id,kind,status,space_id,scope,created_at) values(?,'owner','ask','done','personal',?,?)", id, JSON.stringify(scope), at(-15));
  }
  for (const [id, source, arm, time] of [["visible", "open", null, -10], ["question", "mixed", null, -5], ["answer", "open", "mixed", -3]] as const) {
    await db.run(app.db, "insert into replays(id,signal,axis,variant,as_of,base_run_id,arm_run_id,verdict,status,at,finished_at) values(?,'normal','R1',?,?,?,?,'win','done',?,?)",
      id, JSON.stringify({ question: "示例 " + id }), at(-15), source, arm, at(time), at(time));
  }
  for (const id of ["visible", "answer"]) {
    await db.run(app.db, "insert into replay_effects(id,replay_id,target_kind,effect,note,status,at) values(?,?,'item','import',?,'pending',?)", id, id, id, at(-2));
  }
  const queried = vi.spyOn(db, "all");
  try {
    const rows = await listReplays(app);
    expect(rows.map(r => [r.id, r.effects.map(e => e.id)])).toEqual([["answer", ["answer"]], ["question", []], ["visible", ["visible"]]]);
    expect(queried.mock.calls.filter(([, sql]) => sql.includes("from replay_effects"))).toHaveLength(1);
  } finally { queried.mockRestore(); }
  expect((await replayStatus(app)).pendingEffects).toBe(2);
  app.config.members.ownerSeesPersonal = false;
  expect((await replayStatus(app)).pendingEffects).toBe(1);
  expect((await listReplays(app, { limit: 1 })).map(r => r.id)).toEqual(["visible"]);
  const digest = await replayDigest(app, at(-20));
  expect(digest?.effects.map(e => e.id)).toEqual(["visible"]);
  expect(digest?.text).toContain("示例 visible");
  expect(digest?.text).not.toMatch(/示例 (question|answer)/);
  expect(await replayDigest(app, at(-8))).toBeNull();
  const coach = await replayCoachText(app, "assistant", await runAudience(app, "owner"));
  expect(coach).toContain("示例 visible");
  expect(coach).not.toMatch(/示例 (question|answer)/);
});

it("复盘把同一材料的新旧编号合在一起，一批引用只解析一次", async () => {
  const app = await testApp();
  const id = await oldSource(app, "project", "项目 A", "项目 A 的退款申请需要附上订单号。");
  await db.run(app.db, "insert into source_aliases(alias_id,source_id,reason,created_at) values('old',?,'merged',?)", id, at(-5));
  const queried = vi.spyOn(db, "all");
  try {
    const touched = await touchedBy(app, "example", `src:old#L1 src:${id}#L1 src:missing`);
    expect(touched.sources).toEqual([id]);
    expect(queried.mock.calls.filter(([, sql]) => sql.includes("source_aliases"))).toHaveLength(1);
  } finally { queried.mockRestore(); }
});

it("混合范围的旧问答不能再收为评测题，也不应被相邻的公开问答带入", async () => {
  const app = await testApp();
  const member = await createUser(app, { name: "小林" });
  const a = await pastAsk(app, "第一问", "第一条答复", { minutesAgo: 65 });
  const b = await pastAsk(app, "第二问", "第二条答复", { conv: a.conv, minutesAgo: 60 });
  await db.run(app.db, "update runs set scope=? where id=?", JSON.stringify(["personal", personalSpaceId(member.id)]), a.runId);
  await db.run(app.db, "update runs set scope=? where id=?", JSON.stringify(["personal"]), b.runId);
  expect((await caseQuestions(app, b.runId, {}, "owner")).questions).toHaveLength(2);
  app.config.members.ownerSeesPersonal = false;
  const next = await caseQuestions(app, b.runId, {}, "owner");
  expect(next.questions.map(x => x.run.id)).toEqual([b.runId]);
  expect(next.anchor.context).not.toContain("第一条答复");
  await expect(caseQuestions(app, a.runId, {}, "owner")).rejects.toMatchObject({ status: 404 });
});
