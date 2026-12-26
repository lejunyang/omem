import { afterEach, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { sha256 } from "../../../src/core/util.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { queueMissLeads, knowledgeGaps } from "../../../src/context/wiki/miss-leads.ts";
import { learningDigest } from "../../../src/loops/insights/learning-digest.ts";
import { listEvolution, evolutionDetail } from "../../../src/loops/improve/evolution.ts";

const apps: App[] = [];
const YESTERDAY = "2026-12-04T02:00:00.000Z";
const TODAY = "2026-12-05T02:00:00.000Z";
async function setup() { const app = await testApp(); app.config.timezone = "Asia/Shanghai"; apps.push(app); return app; }
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
async function seed(app: App, queries: string[]) {
  for (const [i, query] of queries.entries()) {
    const r = await createRun(app, { kind: "ask", spaceId: "personal", userId: "owner", title: "服务协议" });
    await run(app.db, "update runs set status='done' where id=?", r.id);
    await run(app.db, "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash) values(?,?,?,'owner','answer',?,?)", `${r.id}-${i}`, YESTERDAY, r.id, query, sha256(query));
  }
  await queueMissLeads(app, { at: TODAY });
  const leads = await all<{ id: string; ref_id: string }>(app.db, "select id,ref_id from distill_leads order by object");
  const job = await createRun(app, { kind: "miss-scout", spaceId: "personal", userId: "owner", title: "核查问题", input: { leads: leads.map(l => l.id) } });
  await run(app.db, "update distill_leads set run_id=?", job.id);
  return { job, leads };
}
const ctx = (app: App, id: string): ToolContext => ({ app, spaceId: "personal", spaces: ["personal"], userId: "owner", actor: "agent", runId: id,
  tools: new Set(["add_asks", "settle_leads", "nominate_distill"]), role: "miss-scout" });

describe("miss-scout learning outputs", () => {
  it("counts yesterday's actual ask additions, nominations and gaps, with no duplicated scout summary", async () => {
    const app = await setup(); const { job, leads } = await seed(app, ["一服务协议续期", "二退款处理流程", "三发票抬头变更", "四客户端报错", "五其他查询主题", "六没给结论问题"]);
    const mem = await remember(app, { spaceId: "personal", kind: "fact", content: "服务续期前核对服务范围", sourceRefs: ["msg:test"] });
    const target = `mem:${mem.id}`;
    for (let i = 0; i < 2; i++) expect((await callTool(ctx(app, job.id), "add_asks", { target, lead: leads[0].id, asks: ["服务怎么续期"] })).isError).toBe(false);
    expect((await one<{ miss: string }>(app.db, "select miss from distill_leads where id=?", leads[0].id))?.miss).toContain('"asksAdded":1');
    expect((await callTool(ctx(app, job.id), "nominate_distill", { kind: "knowledge", leads: [leads[1].id],
      conclusion: "退款处理前先确认订单状态", detail: "退款处理须先确认订单状态和支付回调。问法：退款失败如何处理？", refs: [`run:${leads[1].ref_id}`] })).isError).toBe(false);
    expect((await callTool(ctx(app, job.id), "settle_leads", { leads: [
      { id: leads[0].id, outcome: "covered", note: `已补到 ${target}` },
      { id: leads[2].id, outcome: "nothing", note: "缺少发票变更流程" },
      { id: leads[3].id, outcome: "not_knowledge", note: "一次性编号查询" },
      { id: leads[4].id, outcome: "unclear", note: "缺少报错原文" },
    ] })).isError).toBe(false);
    await run(app.db, "update distill_leads set outcome='skipped' where id=?", leads[5].id);
    await run(app.db, "update distill_leads set settled_at=?", YESTERDAY);
    // The summary uses yesterday in the configured zone, independent of the previous digest time.
    const digest = (await learningDigest(app, "2026-12-05T01:00:00.000Z", TODAY))!;
    expect(digest.counts).toMatchObject({ missChecked: 5, missAsksAdded: 1, missNominated: 1, knowledgeGaps: 1 });
    expect(digest.body).toContain("昨天（2026-12-04）核查没搜到的线索 5 条，补问法 1 条、提名 1 条、确认缺 1 条");
    expect(digest.body).not.toContain("核查线索 6 条");
  });

  it("counts only actual page changes, including aliases and rejected short asks", async () => {
    const app = await setup(); const { job, leads } = await seed(app, ["服务协议如何续期"]);
    await writePage(app, "personal", "guide", { meta: { title: "服务续期", aliases: ["old-guide"] }, body: "先确认范围。" }, { commit: false });
    const tool = ctx(app, job.id);
    expect((await callTool(tool, "add_asks", { lead: leads[0].id, target: "page:personal/old-guide", asks: ["续期"] })).isError).toBe(false);
    expect(JSON.parse((await one<{ miss: string }>(app.db, "select miss from distill_leads where id=?", leads[0].id))!.miss).asksAdded).toBeUndefined();
    for (let i = 0; i < 2; i++) expect((await callTool(tool, "add_asks", { lead: leads[0].id, target: "page:personal/old-guide", asks: ["如何给服务续期"] })).isError).toBe(false);
    const data = JSON.parse((await one<{ miss: string }>(app.db, "select miss from distill_leads where id=?", leads[0].id))!.miss);
    expect(data).toMatchObject({ asksAdded: 1, askTarget: "page:personal/guide" });
  });

  it("exposes productive conclusions and queries without marking unchecked leads pending", async () => {
    const app = await setup(); const { leads, job } = await seed(app, ["一退款失败怎么办", "二服务合同怎么续期"]);
    await run(app.db, "update distill_leads set outcome='nothing',note='缺少退款说明',settled_at=? where id=?", YESTERDAY, leads[0].id);
    const rows = (await listEvolution(app)).entries.filter(e => e.object.type === "search-miss");
    expect(rows).toHaveLength(1);
    const gap = rows.find(e => e.learning?.leadId === leads[0].id)!;
    expect(gap).toMatchObject({ effect: "确认库里缺资料", reason: "缺少退款说明", actions: [], revise: false, runs: [leads[0].ref_id, job.id], learning: { outcome: "nothing", spaceId: "personal" } });
    expect(gap.learning?.queries[0].query).toBe("一退款失败怎么办");
    expect(rows.some(e => e.learning?.leadId === leads[1].id)).toBe(false);
    expect((await listEvolution(app)).summary).toEqual({ applied: 1, undone: 0, pending: 0 });
    expect((await evolutionDetail(app, gap.id)).entry.learning).toEqual(gap.learning);
    expect((await listEvolution(app, { profile: "other" })).entries.filter(e => e.learning)).toEqual([]);
  });

  it("counts only actual asks, nominations and confirmed gaps as applied learning", async () => {
    const app = await setup(); const { leads, job } = await seed(app, ["一补写服务问法", "二提名退款流程", "三确认发票缺口", "四没有核查结果", "五跳过技术查询", "六不是知识内容", "七查不清的问题", "八已有但未补问法"]);
    const mem = await remember(app, { spaceId: "personal", kind: "fact", content: "服务续期前核对服务范围", sourceRefs: ["msg:test"] });
    expect((await callTool(ctx(app, job.id), "add_asks", { lead: leads[0].id, target: `mem:${mem.id}`, asks: ["服务怎么续期"] })).isError).toBe(false);
    expect((await callTool(ctx(app, job.id), "nominate_distill", { kind: "knowledge", leads: [leads[1].id], conclusion: "退款前核对订单状态", detail: "退款处理前应核对订单状态、支付结果和回调记录，再确认适用的退款步骤。", refs: [`run:${leads[1].ref_id}`] })).isError).toBe(false);
    for (const [index, outcome] of [[0, "covered"], [2, "nothing"], [4, "skipped"], [5, "not_knowledge"], [6, "unclear"], [7, "covered"]] as const)
      await run(app.db, "update distill_leads set outcome=?,settled_at=? where id=?", outcome, YESTERDAY, leads[index].id);
    const feed = await listEvolution(app);
    expect(feed.entries.map(e => e.learning?.leadId).sort()).toEqual(leads.slice(0, 3).map(l => l.id).sort());
    expect(feed.summary).toEqual({ applied: 3, undone: 0, pending: 0 });
    for (const lead of leads.slice(3)) await expect(() => evolutionDetail(app, `search-miss:${lead.id}`)).rejects.toThrow();
  });

  it("groups gap hashes by distinct lead and uses the most recent note and time", async () => {
    const app = await setup(); const { leads } = await seed(app, ["服务合同如何续期", "服务合同如何续期"]);
    await run(app.db, "update distill_leads set outcome='nothing',note='缺少旧续期条款',settled_at=?", YESTERDAY);
    await run(app.db, "update distill_leads set note='缺少当前续期条件',settled_at='2026-12-04T03:00:00.000Z' where id=?", leads[1].id);
    const result = await knowledgeGaps(app, { from: "2026-12-01", to: "2026-12-05" });
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0]).toMatchObject({ occurrences: 2, note: "缺少当前续期条件", latestAt: "2026-12-04T03:00:00.000Z" });
    const context = JSON.parse((await one<{ miss: string }>(app.db, "select miss from distill_leads where id=?", leads[0].id))!.miss);
    context.queries.push(context.queries[0]);
    await run(app.db, "update distill_leads set miss=? where id=?", JSON.stringify(context), leads[0].id);
    expect((await knowledgeGaps(app, { from: "2026-12-01", to: "2026-12-05" })).gaps[0].occurrences).toBe(2);
  });

  it("reads outcomes swept after queuing and subsequent corrections in gaps and evolution", async () => {
    const app = await setup(); const { leads } = await seed(app, ["服务合同如何续期"]);
    const lead = leads[0];
    expect(JSON.parse((await one<{ miss: string }>(app.db, "select miss from distill_leads where id=?", lead.id))!.miss).tasks).toEqual([]);
    await run(app.db, "update distill_leads set outcome='nothing',note='缺少续期条件',settled_at=? where id=?", YESTERDAY, lead.id);
    await run(app.db, `insert into reply_tasks(id,place,first_at,last_at,title,outcome,created_at,updated_at)
      values('late-task','conversation',?,?,'服务续期','unfinished',?,?)`, TODAY, TODAY, TODAY, TODAY);
    await run(app.db, "insert into reply_outcomes(run_id,at,due_at,task_id) values(?,?,?,'late-task')", lead.ref_id, YESTERDAY, TODAY);
    const gap = async () => (await knowledgeGaps(app, { from: "2026-12-01", to: "2026-12-06" })).gaps[0];
    const entry = async () => (await evolutionDetail(app, `search-miss:${lead.id}`)).entry.learning!;
    expect((await gap()).tasks).toEqual([{ id: "late-task", title: "服务续期", outcome: "unfinished", corrections: 0, supplements: 0 }]);
    expect((await entry()).tasks).toEqual((await gap()).tasks);
    await run(app.db, "update reply_tasks set outcome='resolved',corrections=1,supplements=2 where id='late-task'");
    expect((await gap()).tasks[0]).toMatchObject({ outcome: "resolved", corrections: 1, supplements: 2 });
    expect((await entry()).tasks).toEqual((await gap()).tasks);
  });

  it("omits the missed-search summary without yesterday's conclusions, including skipped leads", async () => {
    const app = await setup(); await seed(app, ["服务续期怎么处理"]);
    await run(app.db, "update distill_leads set outcome='covered',settled_at=?", TODAY);
    expect((await learningDigest(app, YESTERDAY, TODAY))?.body ?? "").not.toContain("核查没搜到的线索");
    await run(app.db, "update distill_leads set outcome='skipped',settled_at=?", YESTERDAY);
    expect((await learningDigest(app, YESTERDAY, TODAY))?.body ?? "").not.toContain("核查没搜到的线索");
  });
});
