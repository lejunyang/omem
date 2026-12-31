import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { all, run } from "../../../src/core/db.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { listAsks } from "../../../src/kernel/asks/asks.ts";
import { decideProposal, listVisibleProposals, readProposalDetail } from "../../../src/kernel/proposals/service.ts";
import { coachTask, submitPlaybook, type Scene } from "../../../src/loops/intake/listen-coach.ts";
import { workBase } from "../../../src/context/sources/work.ts";
import { playbookPath, playbookOf } from "../../../src/loops/intake/listen-cases.ts";
import { getContext, saveContext, type ListenContext } from "../../../src/loops/intake/listen.ts";

let app: App, watch: ListenContext, n = 0;
const me = { userId: "owner", runId: null };
const brief = { handle: ["接口报错"], skip: [] as string[], valid: "给出原因和依据" };
beforeEach(async () => {
  app = await testApp(); n = 0;
  watch = await saveContext(app, { userId: "owner", kind: "place", name: "项目 A 值班", chats: ["oc_demo"], brief: { ...brief, at: new Date().toISOString(), confirmedAt: new Date().toISOString() } });
});
afterEach(async () => { await new Promise<void>((r) => setImmediate(r)); await app.events.emit("close"); app.db.close(); rmSync(app.home, { recursive: true, force: true }); });

const sample = (verdict: string, ask: string) => run(app.db, `insert into reply_samples(id,channel,chat_id,chat_kind,chat_name,asker_name,ask,last_ms,created_at,context_id,verdict)
  values(?,'lark','oc_demo','group','项目 A 值班','小王',?,0,?,?,?)`, `rs_${++n}`, ask, new Date().toISOString(), watch.id, verdict);
const coach = async (scenes: Scene[], next?: typeof brief) => {
  const r = await createRun(app, { kind: "listen-coach", userId: "owner", spaceId: "personal", title: "整理经验", input: { contextId: watch.id, playbookBase: await workBase(app, "personal", playbookPath(watch)) } });
  await run(app.db, "update runs set status='running' where id=?", r.id);
  return submitPlaybook(app, r.id, { scenes, ...(next ? { brief: next } : {}), change_reason: "最近几次本人都没回" });
};
const waiting = async () => (await listVisibleProposals(app, me, { state: "pending", kind: "watch-standard", limit: 10 })).entries;
const book = async () => playbookOf(app, (await getContext(app, watch.id))!, 9000, { demos: false });
const error: Scene = { name: "接口报错", when: "贴了报错截图", reply: "yes", check: "先查网关日志" }, thanks: Scene = { name: "道谢", when: "只说谢谢", reply: "yes" };

it("补充怎么查的经验直接写；改说明和让提醒变少的放在提议页，带差异和两边的例子，不发卡也不通知；采纳后生效，能撤销", async () => {
  await coach([error, thanks]);
  await sample("should-not", "谢谢，已经好了"); await sample("should-reply", "网关又超时了");
  const told = (await all(app.db, "select id from notifications where title like '%提醒标准%'")).length, asks = (await listAsks(app)).length;
  const next = { handle: ["接口报错", "超时"], skip: ["只是道谢"], valid: "给出原因和依据" };
  expect(await coach([{ ...error, check: "先查网关日志，再看发布记录" }, { ...thanks, reply: "no" }, { name: "闲聊", when: "和工作无关", reply: "no" }], next)).toContain("提议页");
  expect(await book()).toContain("再看发布记录");
  expect(await book()).toContain("## 道谢\n\n- 什么时候：只说谢谢\n- 要不要回：要回");
  expect(await book()).not.toContain("闲聊");
  expect((await getContext(app, watch.id))!.brief).toMatchObject(brief);

  const [p] = await waiting(), { diff } = await readProposalDetail(app, me, p.ref);
  expect(diff.map((d) => d.label)).toEqual(["关注说明", "经验里的「道谢」", "经验里的「闲聊」", "为什么", "你觉得不该提醒的例子", "你觉得该提醒的例子（采纳后这类还要提醒）"]);
  expect(diff[0].before).toContain("不处理：（没写）");
  expect(diff[0].after).toContain("不处理：只是道谢");
  expect(diff[4].after).toContain("谢谢，已经好了");
  expect(diff[5].after).toContain("网关又超时了");
  // 经验那条“改了什么”的通知照旧，提议本身不另外说。
  expect(await all(app.db, "select id from notifications where title like '%提醒标准%'")).toHaveLength(told);
  expect((await listAsks(app)).slice(asks).filter((a) => a.handler === "watch-brief")).toEqual([]);

  const adopted = await decideProposal(app, me, p.ref, { action: "adopt", version: p.version });
  expect((await getContext(app, watch.id))!.brief).toMatchObject(next);
  expect(await book()).toContain("## 道谢\n\n- 什么时候：只说谢谢\n- 要不要回：不回");
  expect(await book()).toContain("闲聊");
  await decideProposal(app, me, p.ref, { action: "undo", version: adopted.version });
  expect((await getContext(app, watch.id))!.brief).toMatchObject(brief);
  expect(await book()).toContain("## 道谢\n\n- 什么时候：只说谢谢\n- 要不要回：要回");
  expect(await book()).not.toContain("闲聊");
});

it("只有不该提醒的例子时不提议收紧；本人没采纳过的同样改法不再提，下次整理也看得到", async () => {
  await coach([error, thanks]);
  await sample("should-not", "谢谢");
  const quieter = [error, { ...thanks, reply: "no" as const }];
  expect(await coach(quieter)).toContain("没有一条是本人觉得该提醒的");
  expect(await waiting()).toEqual([]);
  expect(await book()).toContain("只说谢谢\n- 要不要回：要回");

  await sample("should-reply", "网关又超时了");
  await coach(quieter);
  const [p] = await waiting();
  await decideProposal(app, me, p.ref, { action: "reject", version: p.version, note: "道谢也想知道" });
  expect(await coach(quieter)).toContain("没有采纳过");
  expect(await waiting()).toEqual([]);
  expect(await coachTask(app, (await getContext(app, watch.id))!)).toContain("「道谢」改成不回或看情况");
});
