import { afterEach, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { sha256 } from "../../../src/core/util.ts";
import { knowledgeQuery, knowledgeGaps, missCandidates, queueMissLeads } from "../../../src/context/wiki/miss-leads.ts";
import { createUser, createApiToken } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { askAsGuest } from "../../../src/adapters/channels/lark/bot/lark-guest.ts";

const AT = "2026-12-05T02:00:00.000Z";
const RECENT = "2026-12-04T02:00:00.000Z";
const apps: App[] = [];
async function setup() { const app = await testApp(); apps.push(app); return app; }
afterEach(async () => {
  for (const app of apps.splice(0)) app.db.close();
  // Yield between synchronous migration fixtures so Vitest can acknowledge progress RPCs.
  await new Promise<void>(resolve => setImmediate(resolve));
});
async function turn(app: App, queries: { query: string; opened?: boolean; at?: string }[], bad?: Partial<{ outcome: string; corrections: number; supplements: number }>) {
  const job = await createRun(app, { kind: "ask", spaceId: "personal", title: "查服务协议", userId: "owner" });
  await run(app.db, "update runs set status='done' where id=?", job.id);
  for (const [i, q] of queries.entries()) await run(app.db, `insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,opened)
    values(?,?,?,'owner','answer',?,?,?)`, `${job.id}-${i}`, q.at ?? RECENT, job.id, q.query, sha256(q.query), q.opened ? '["src:test"]' : '[]');
  if (bad) {
    await run(app.db, `insert into reply_tasks(id,place,first_at,last_at,title,outcome,corrections,supplements,created_at,updated_at)
      values(?,'conversation',?,?,'服务协议',?,?,?,?,?)`, job.id, RECENT, RECENT, bad.outcome ?? "resolved", bad.corrections ?? 0, bad.supplements ?? 0, RECENT, RECENT);
    await run(app.db, "insert into reply_outcomes(run_id,at,due_at,task_id) values(?,?,?,?)", job.id, RECENT, RECENT, job.id);
  }
  return job.id;
}

describe("miss lead selection", () => {
  it("selects whole runs, bad outcomes and repeated unopened queries, merging each run", async () => {
    const app = await setup();
    const whole = await turn(app, [{ query: "服务协议怎么续期" }, { query: "合同如何自动续期" }]);
    const bad = await turn(app, [{ query: "退款失败原因" }, { query: "退款处理流程", opened: true }], { outcome: "unfinished" });
    await turn(app, [{ query: "超时重试怎么设置", at: "2026-11-30T00:00:00.000Z" }, { query: "历史配置说明", opened: true }]);
    const repeated = await turn(app, [{ query: "超时重试怎么设置" }, { query: "现在配置说明", opened: true }]);
    const good = await turn(app, [{ query: "发票丢失怎么办" }, { query: "发票补开流程", opened: true }]);
    const cs = await missCandidates(app, { at: AT });
    expect(cs.map(c => c.runId)).toEqual([bad, repeated, whole]);
    expect(cs.find(c => c.runId === whole)?.context.queries).toHaveLength(2);
    expect(cs.find(c => c.runId === repeated)?.context).toMatchObject({ repeated: 2, wholeRun: false });
    expect(cs.find(c => c.runId === bad)?.context.tasks[0]).toMatchObject({ outcome: "unfinished" });
    expect(cs.some(c => c.runId === good)).toBe(false);
    expect(await queueMissLeads(app, { at: AT })).toHaveLength(3);
    expect(await queueMissLeads(app, { at: AT })).toEqual([]);
  });

  it.each([{ corrections: 1 }, { supplements: 1 }])("selects a bad task even when other queries were opened: %j", async bad => {
    const app = await setup();
    await turn(app, [{ query: "如何修改发票抬头" }, { query: "修改指南说明", opened: true }], bad);
    expect((await missCandidates(app, { at: AT }))[0].context.bad).toBe(true);
  });

  it.each(["退款", "12345678", "ID: abc12345", "AB-1234-5678", "20261205115902010123045067AB12CD", "d58a9a5b7", "4bf92f3577b34da6a3ce929d0e0e4736", "ORDER20261205001", "BUG123456", "src:abcdef", "找那条退款消息", "搜索具体文件", "退款说明.md", "docs/guide.ts", "打开 docs/guide.ts", "找 退款说明.md", "消息ID: om_12345", "文件编号 987654", "message id om_12345", "file name contract", "12345678-abcd-4321-abcd-123456789012"])("excludes noise %s", async query => {
    expect(knowledgeQuery(query)).toBe(false);
    const app = await setup(); await turn(app, [{ query }]);
    expect(await missCandidates(app, { at: AT })).toEqual([]);
  });

  it.each(["Node.js 版本升级步骤", "vue.js 路由守卫怎么写", "config.json 超时怎么配", "message idempotency 怎么保证", "消息id 去重规则是什么", "上传文件ID的生成规则", "filename 编码乱码", "查具体的文件上传限制", "utf8mb4", "oauth2", "k8s", "es2022", "deadbeef", "12345 如何生成"])("keeps knowledge queries %s", async query => {
    expect(knowledgeQuery(query)).toBe(true);
    const app = await setup(); await turn(app, [{ query }]);
    expect(await missCandidates(app, { at: AT })).toHaveLength(1);
  });

  it("leaves an empty-scope guest answer out of the lead queue", async () => {
    const app = await setup();
    const job = (await askAsGuest(app, { chatId: "demo-chat", chatType: "p2p", messageId: "demo-message",
      senderId: "demo-guest", senderName: "访客", fromApp: false, text: "服务协议怎么续期" }))!;
    expect(await one(app.db, "select scope from runs where id=?", job.id)).toEqual({ scope: "[]" });
    await run(app.db, "update runs set status='done' where id=?", job.id);
    await run(app.db, `insert into search_log(id,at,run_id,user_id,purpose,query,query_hash)
      values(?,?,?,'owner','answer',?,?)`, job.id, RECENT, job.id, "服务协议怎么续期", sha256("服务协议怎么续期"));
    expect(await queueMissLeads(app, { at: AT })).toEqual([]);
    expect(await all(app.db, "select id from distill_leads")).toEqual([]);
  });

  it("counts opened_other, all seven-day repeats, and unfinished runs", async () => {
    const app = await setup();
    const id = await turn(app, [{ query: "服务协议内容" }]);
    await run(app.db, "update search_log set opened_other=1 where run_id=?", id);
    await turn(app, [{ query: "网络错误怎么处理", opened: true, at: "2026-11-30T00:00:00.000Z" }]);
    await turn(app, [{ query: "网络错误怎么处理" }, { query: "网络指南说明", opened: true }]);
    const active = await turn(app, [{ query: "客户端登录失败" }]);
    await run(app.db, "update runs set status='running' where id=?", active);
    expect(await missCandidates(app, { at: AT })).toEqual([]);
  });

  it.each(["covered", "nothing"])("suppresses concluded hashes for 30 days: %s", async outcome => {
    const app = await setup();
    await turn(app, [{ query: "退款超时怎么处理" }]);
    await queueMissLeads(app, { at: AT });
    await run(app.db, "update distill_leads set outcome=?,settled_at=?", outcome, "2026-11-06T03:00:00.000Z");
    await turn(app, [{ query: "退款超时怎么处理" }]);
    expect(await missCandidates(app, { at: AT })).toEqual([]);
    await run(app.db, "update distill_leads set settled_at='2026-11-04T00:00:00.000Z'");
    expect(await missCandidates(app, { at: AT })).toHaveLength(1);
  });

  it("limits new leads per local day to 60, prioritizing bad tasks then frequency", async () => {
    const app = await setup(); app.config.timezone = "Asia/Shanghai";
    for (let i = 0; i < 61; i++) await turn(app, [{ query: `普通查询主题${i}` }]);
    await turn(app, [{ query: "反复被问的主题", at: "2026-11-30T00:00:00.000Z" }]);
    const repeat = await turn(app, [{ query: "反复被问的主题" }]);
    const bad = await turn(app, [{ query: "较早失败的主题", at: "2026-12-03T00:00:00.000Z" }], { corrections: 1 });
    const preview = await missCandidates(app, { at: AT });
    expect(preview).toHaveLength(60);
    expect(preview.slice(0, 2).map(c => c.runId)).toEqual([bad, repeat]);
    expect(await queueMissLeads(app, { at: AT })).toEqual(preview);
    expect(await queueMissLeads(app, { at: AT })).toEqual([]);
    expect(await queueMissLeads(app, { at: "2026-12-05T16:00:00.000Z" })).toHaveLength(3);
  });

  it("retains up to eight queries and hydrates result titles without keeping answers", async () => {
    const app = await setup();
    await turn(app, Array.from({ length: 12 }, (_, i) => ({ query: `服务协议查询${i}` })));
    const c = (await queueMissLeads(app, { at: AT }))[0];
    expect(c.context.queries).toHaveLength(8);
    expect(c.context).not.toHaveProperty("answer");
    expect(await all(app.db, "select kind,ref_id from distill_leads")).toEqual([{ kind: "miss", ref_id: c.runId }]);
  });

  it("returns only nothing gaps with latest notes, counts and task outcomes", async () => {
    const app = await setup();
    await turn(app, [{ query: "服务协议怎么续期" }], { outcome: "unfinished" }); await queueMissLeads(app, { at: AT });
    await run(app.db, "update distill_leads set outcome='nothing',note='缺少续期条件',settled_at=?", AT);
    await turn(app, [{ query: "客户端怎么登录" }]); await queueMissLeads(app, { at: AT });
    await run(app.db, "update distill_leads set outcome='covered',settled_at=? where outcome is null", AT);
    const result = await knowledgeGaps(app, { from: "2026-12-01", to: "2026-12-06" });
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps[0]).toMatchObject({ query: "服务协议怎么续期", note: "缺少续期条件", occurrences: 1, latestAt: AT, tasks: [{ outcome: "unfinished" }] });
    expect((await knowledgeGaps(app, { from: "2026-12-01", to: "2026-12-06", spaceId: "team" })).gaps).toEqual([]);
  });

  it("registers an owner-only HTTP gap endpoint", async () => {
    const app = await setup();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const member = await createUser(app, { name: "测试成员" });
      const token = await createApiToken(app, member.id, "test");
      const url = "/api/insights/knowledge-gaps?from=2026-12-01&to=2026-12-05";
      expect((await server.inject({ url })).statusCode).toBe(200);
      expect((await server.inject({ url, headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(403);
    } finally { await server.close(); }
  });
});
