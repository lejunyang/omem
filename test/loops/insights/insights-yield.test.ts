import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callTool } from "../../../src/agents/tools.ts";
import { readsOf } from "../../../src/context/sources/findings.ts";
import { ingestKept } from "../../../src/context/sources/intake/ingest-result.ts";
import { run } from "../../../src/core/db.ts";
import { sha256 } from "../../../src/core/util.ts";
import * as db from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember } from "../../../src/core/users.ts";
import { visibleRunEvent } from "../../../src/kernel/agent/run/run-writes.ts";
import { recordSourceBatch, runEvents } from "../../../src/kernel/agent/runs/events.ts";
import { insertProposal } from "../../../src/kernel/proposals/repository.ts";
import { noteHandling, noteVerdict, noteYield } from "../../../src/kernel/runs/handling.ts";
import { insightBreakdown, insights, insightsOverview } from "../../../src/loops/insights/insights.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { queryPlan } from "../../db-backends.ts";
import beforeOptimization from "./fixtures/insights-compare.json" with { type: "json" };

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp();
  app.config.timezone = "Asia/Tokyo";
});
afterEach(() => {
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

const at = "2026-12-10T01:00:00.000Z";
const period = { from: "2026-12-10", to: "2026-12-10" };
const onlyYield = { sections: ["yield"] };
async function task(id: string, kind: string, user: string, space: string, via = "schedule") {
  await run(app.db, "insert into runs(id,kind,status,created_at,started_at,finished_at,user_id,space_id,trigger) values(?,?,'done',?,?,?,?,?,?)",
    id, kind, at, at, at, user, space, JSON.stringify({ via }));
}
async function event(id: string, seq: number, type: string, data: object) {
  await run(app.db, "insert into run_events(run_id,seq,at,type,data) values(?,?,?,?,?)", id, seq, at, type, JSON.stringify(data));
}
async function chat(id: string, title: string, space: string) {
  await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values(?,?,'chat',?,?,?,?,?,?)",
    id, space, id, title, id, Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行`).join("\n"), at, at);
}

it("比较两段时，整份报告和优化前逐字段一致", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(at) });
  try {
    const previous = "2026-12-09T01:00:00.000Z";
    for (const id of ["first", "second", "third"]) {
      await task(id, "ingest", "owner", "personal");
      await chat(id, "项目 A", "personal");
      await run(app.db, "update sources set reading_tier='store', reading_tier_by='owner', updated_at=? where id=?", id === "third" ? at : previous, id);
      await run(app.db, "insert into kv(key,value) values(?,'30')", `ingest_to:${id}`);
    }
    await run(app.db, "update runs set created_at=? where id='first'", previous);
    await event("second", 1, "tool-write", {});
    await run(app.db, "insert into memories(id,space_id,kind,content,created_at,updated_at) values('m','personal','fact','项目 A',?,?)", at, at);
    for (let i = 0; i < 20; i++) await run(app.db, "insert into memory_recalls(memory_id,via,at) values('m','passive',?)", at);
    const report = await insights(app, "owner", { ...period, compare: true });
    expect(report.sections.filter(s => s.error)).toEqual([]);
    expect(JSON.parse(JSON.stringify(report))).toEqual(beforeOptimization);
  } finally { vi.useRealTimers(); }
});

it("两段各查一次产出事件，都走部分索引，只入库清单和当前档位各读一次", async () => {
  await task("new", "ingest", "owner", "personal");
  await task("old", "ingest", "owner", "personal");
  await run(app.db, "update runs set created_at='2026-12-09T01:00:00.000Z' where id='old'");
  const iterated = vi.spyOn(db, "iterate"), queried = vi.spyOn(db, "all");
  try {
    const report = await insights(app, "owner", { ...period, compare: true }, onlyYield);
    expect(report.sections[0].error).toBeUndefined();
    const events = iterated.mock.calls.filter(([, sql]) => sql.includes("'source-batch'"));
    expect(events).toHaveLength(2);
    expect(iterated.mock.calls.filter(([, sql]) => sql.includes("ingest_to:"))).toHaveLength(1);
    expect(queried.mock.calls.filter(([, sql]) => sql.includes("as pinned"))).toHaveLength(1);
    for (const [conn, sql, ...args] of events) {
      const plan = await queryPlan(conn, sql, args, ["run_yield_events"]);
      if (plan.sqlite !== null) expect(plan.sqlite).toMatch(/SEARCH run_events USING INDEX run_yield_events/);
    }
  } finally { iterated.mockRestore(); queried.mockRestore(); }
});

it("最近七天按入口统计五种结论和未归类，成员只看可见运行", async () => {
  const user = await createUser(app, { id: "reader", name: "小王" });
  await task("batch", "ask", user.id, personalSpaceId(user.id));
  await task("private", "mention", "owner", "personal");
  await run(app.db, "update runs set created_at=? where id in ('batch','private')", new Date(Date.now() - 10 * 86400_000).toISOString());
  // Runs record the spaces they could read; an unscoped legacy row stays hidden from an owner who cannot see personal spaces.
  await run(app.db, "update runs set scope=json_array(space_id) where id in ('batch','private')");
  await noteVerdict(app, { event: "m", actor: "rule", stage: "notify", verdict: "notify" });
  await noteVerdict(app, { event: "m", actor: "rule", stage: "agent", verdict: "escalate" });
  await noteVerdict(app, { event: "m", actor: "watch", stage: "stay_quiet", verdict: "quiet", runId: "batch" });
  await noteHandling(app, { event: "m", actor: "situation", decision: "drafted", verdict: "owner" });
  await noteHandling(app, { event: "m", actor: "mention", decision: "drafted", verdict: "answered", runId: "private" });
  await noteHandling(app, { event: "old", actor: "watch", decision: "handed" });
  await noteHandling(app, { event: "other", actor: "follow", decision: "noted" });
  await noteYield(app, { event: "m", actor: "rule", to: "关注", reason: "已处理" });
  await noteVerdict(app, { event: "expired", actor: "mention", stage: "triage", verdict: "notify" });
  await run(app.db, "update handled_messages set at=? where message_id='expired'", new Date(Date.now() - 8 * 86400_000).toISOString());
  const zero = { quiet: 0, notify: 0, answered: 0, owner: 0, escalate: 0, unclassified: 0 };
  expect((await insights(app, "owner", {}, onlyYield)).sections[0].verdicts7d).toEqual({
    rule: { ...zero, notify: 1, escalate: 1 }, watch: { ...zero, quiet: 1, unclassified: 1 },
    situation: { ...zero, owner: 1 }, mention: { ...zero, answered: 1 },
  });
  expect((await insights(app, user.id, period, onlyYield)).sections[0].verdicts7d).toEqual({
    rule: zero, watch: { ...zero, quiet: 1 }, situation: zero, mention: zero,
  });
  app.config.members.ownerSeesPersonal = false;
  expect((await insights(app, "owner", period, onlyYield)).sections[0].verdicts7d).toEqual({
    rule: zero, watch: zero, situation: zero, mention: { ...zero, answered: 1 },
  });
});

it("按三类后台运行数产出和安静占比，输入取每次最后一条分项用量", async () => {
  for (const kind of ["ingest", "heartbeat", "item-follow"]) {
    for (const n of [1, 2, 3]) await task(`${kind}-${n}`, kind, "owner", "personal");
  }
  await task("asked", "ask", "owner", "personal", "chat");
  await run(app.db, "update runs set quiet=1 where id='ingest-1'");
  await event("ingest-1", 1, "usage", { input: 20, output: 5 });
  await event("ingest-1", 2, "usage", { input: 100, output: 9, cached: 50 });
  await event("ingest-2", 1, "usage", { used: 300, size: 1000 });
  await event("ingest-3", 1, "usage", { input: 200, output: 10 });
  await event("ingest-3", 2, "tool-write", { name: "annotate_source" });
  await chat("a", "项目 A", "personal");
  for (const id of ["f1", "f2"]) {
    await run(app.db, "insert into source_findings(id,source_id,kind,summary,run_id,by,created_at,updated_at) values(?,'a','info','背景','ingest-1','owner',?,?)", id, at, at);
  }
  await run(app.db, "insert into memories(id,space_id,kind,content,run_id,created_at,updated_at,supersedes) values('m1','personal','fact','第一版','ingest-1',?,?,null),('m2','personal','fact','第二版','ingest-1',?,?,'m1')", at, at, at, at);
  await run(app.db, "insert into page_writes(space_id,slug,at,actor,run_id) values('personal','project-a',?,'agent','ingest-1')", at);
  await run(app.db, "insert into distill_nominations(id,kind,conclusion,space_id,run_id,created_at,updated_at) values('n1','knowledge','结论','personal','ingest-1',?,?)", at, at);
  await run(app.db, "insert into notifications(id,at,title,user_id,context) values('notice',?,'提醒','owner',?)", at, JSON.stringify({ runId: "heartbeat-1" }));
  await run(app.db, "insert into asks(id,run_id,user_id,kind,created_at) values('question','heartbeat-2','owner','question',?)", at);
  await run(app.db, "insert into items(id,space_id,kind,title,created_at,updated_at) values('i1','personal','todo','项目 A',?,?)", at, at);
  for (const kind of ["updated", "note"]) {
    await run(app.db, "insert into item_events(item_id,at,kind,text,run_id) values('i1',?,?,'进展','item-follow-1')", at, kind);
  }

  const index = (await insightsOverview(app, "owner", period)).index.map(s => s.id);
  expect(index[index.indexOf("sends") + 1]).toBe("yield");
  const [s] = (await insights(app, "owner", period, onlyYield)).sections;
  expect(s.title).toBe("后台任务留下了什么");
  const values = Object.fromEntries(s.metrics.map(m => [m.key, m.value]));
  expect(values).toMatchObject({
    "yield:ingest:runs": 3, "yield:ingest:quiet": 1, "yield:ingest:ratio": 33.3, "yield:ingest:input": 300, "yield:ingest:coverage": 66.7,
    "yield:ingest:memories": 1, "yield:ingest:findings": 2, "yield:ingest:pages": 1, "yield:ingest:nominations": 1,
    "yield:heartbeat:runs": 3, "yield:heartbeat:quiet": 1, "yield:heartbeat:ratio": 33.3, "yield:heartbeat:notifications": 1, "yield:heartbeat:asks": 1,
    "yield:item-follow:runs": 3, "yield:item-follow:quiet": 2, "yield:item-follow:ratio": 66.7, "yield:item-follow:items": 1,
  });
  expect(values["yield:heartbeat:input"]).toBeNull();
  expect(values["yield:heartbeat:coverage"]).toBe(0);
  for (const key of ["yield:ask:runs", "yield:ingest:items", "yield:heartbeat:findings", "yield:item-follow:notifications"]) {
    expect(values).not.toHaveProperty(key);
  }
  expect((await insightBreakdown(app, "owner", period, "yield:ingest:quiet")).records).toMatchObject([{ id: "ingest-2", link: "#/runs/ingest-2" }]);
  expect((await insightBreakdown(app, "owner", period, "yield:item-follow:ratio")).records.map(r => r.id).sort()).toEqual(["item-follow-2", "item-follow-3"]);
});

it("各类后台任务按主模型实际使用的账号计数，明细只列可见运行", async () => {
  const { id } = await createUser(app, { id: "reader", name: "小王" });
  const space = personalSpaceId(id);
  for (const [name, kind, user, payer, account] of [
    ["key", "ingest", id, "owner", { key: true }],
    ["shared", "ingest", id, "owner", { shared: true }],
    ["member", "ingest", id, id, {}],
    ["borrow", "ingest", id, "owner", { borrowed: true }],
    ["space", "ingest", "owner", id, { borrowed: true }],
    ["archive", "archive", "owner", "owner", {}],
  ] as const) {
    await task(name, kind, user, space);
    await run(app.db, "update runs set payer_id=?, ai=? where id=?", payer, JSON.stringify({ account: { holder: payer, ...account } }), name);
  }
  await task("no-model", "ingest", id, space);
  const values = async (viewer: string) => Object.fromEntries((await insights(app, viewer, period, onlyYield)).sections[0].metrics.map(m => [m.key, m.value]));
  expect(await values("owner")).toMatchObject({
    "yield:ingest:runs": 6, "yield:ingest:quiet": 6, "yield:ingest:shared": 2, "yield:ingest:own": 2, "yield:ingest:owner": 1,
    "yield:archive:shared": 0, "yield:archive:own": 0, "yield:archive:owner": 1,
  });
  expect(await values(id)).toMatchObject({ "yield:ingest:runs": 5, "yield:ingest:own": 1 });
  expect((await insightBreakdown(app, id, period, "yield:ingest:own")).records).toMatchObject([{ id: "member" }]);
  expect((await insightBreakdown(app, id, period, "yield:ingest:owner")).records).toMatchObject([{ id: "borrow" }]);
  expect((await insightBreakdown(app, id, period, "yield:ingest:shared")).records.map(r => r.id).sort()).toEqual(["key", "shared"]);
});

it("精读按事项去重、按变化逐条计数，合掉的跟进含预判跳过的批次，明细回到精读运行", async () => {
  const member = await createUser(app, { id: "member-f", name: "小林" });
  await createSpace(app, { id: "shared", name: "项目 A" });
  await addMember(app, "shared", member.id);
  for (const id of ["read", "skipped", "failed", "other"]) {
    await task(id, "ingest", id === "other" ? "owner" : member.id, "shared");
    await run(app.db, "update runs set output=? where id=?", JSON.stringify({
      followRuns: id === "read" ? 2 : 1, ...(id === "skipped" ? { ingestOutcome: "skipped" } : {}),
    }), id);
  }
  await run(app.db, "update runs set status='failed' where id='failed'");
  await run(app.db, "insert into items(id,user_id,space_id,kind,title,created_at,updated_at) values('i1',?,'shared','todo','项目 A',?,?)", member.id, at, at);
  for (const [type, origin] of [["deadline", "follow"], ["blocker", "follow"], ["info", "context"]]) {
    await run(app.db, "insert into item_changes(id,item_id,at,type,summary,refs,run_id,updated_at,origin) values(?,'i1',?,?,'进展','[]','read',?,?)",
      type, at, type, at, origin);
  }
  await run(app.db, "insert into item_events(item_id,at,kind,text,run_id) values('i1',?,'updated','改期','read')", at);
  await run(app.db, "insert into item_update_proposals(id,item_id,user_id,from_space,run_id,note,source_refs,status,created_at) values('p1','i1',?,'shared','read','进展','[]','apply',?)", member.id, at);
  const [s] = (await insights(app, member.id, period, onlyYield)).sections;
  expect(Object.fromEntries(s.metrics.map(m => [m.key, m.value]))).toMatchObject({
    "yield:ingest:items": 1, "yield:ingest:itemChanges": 2, "yield:ingest:followRuns": 3, "yield:ingest:quiet": 1,
  });
  const detail = await insightBreakdown(app, member.id, period, "yield:ingest:followRuns");
  expect(detail).toMatchObject({ label: "精读顺手做掉的事项跟进", total: 2, value: 3 });
  expect(detail.records).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "read", link: "#/runs/read", value: 2 }),
    expect.objectContaining({ id: "skipped", link: "#/runs/skipped", value: 1 }),
  ]));
  expect((await insightBreakdown(app, member.id, period, "yield:ingest:itemChanges")).records).toMatchObject([{ id: "read", value: 2 }]);
});

it("新材料按巡检轮次和实际精读批次计数，提醒只数同一批带上的关注和等待事项", async () => {
  for (const id of ["agent", "handed", "mixed", "idle"]) await task(id, "heartbeat", "owner", "personal");
  await run(app.db, "update runs set output=? where id in ('handed','mixed')", JSON.stringify({ materialIngest: true }));
  await event("agent", 1, "prompt", {});
  await event("agent", 2, "prompt", {});
  await event("mixed", 1, "prompt", {});
  const member = await createUser(app, { id: "member-w", name: "小林" });
  await createSpace(app, { id: "shared", name: "项目 A" });
  await addMember(app, "shared", member.id);
  const parts = [{ sourceId: "a", from: 1, to: 3, version: at }];
  for (const id of ["read", "skipped", "other"]) {
    await task(id, "ingest", id === "other" ? "owner" : member.id, "shared");
    await run(app.db, "update runs set input=? where id=?", JSON.stringify({
      watchItems: [{ itemId: "watch", parts }, { itemId: "wait", parts }],
    }), id);
    if (id !== "skipped") await event(id, 1, "prompt", {});
  }
  await event("read", 2, "prompt", {});
  for (const [id, context] of Object.entries({
    watch: { entityId: "watch" }, wait: { entityId: "wait" }, unrelated: { entityId: "other" },
    silent: { entityId: "watch", urgency: "silent" }, old: { entityId: "wait", replacedBy: "wait" },
  })) {
    await run(app.db, "insert into notifications(id,at,title,user_id,context) values(?,?,'提醒',?,?)", id, at, member.id, JSON.stringify({ runId: "read", ...context }));
  }
  const [s] = (await insights(app, "owner", period, onlyYield)).sections;
  expect(Object.fromEntries(s.metrics.map(m => [m.key, m.value]))).toMatchObject({
    "yield:heartbeat:materialAgent": 2, "yield:heartbeat:materialIngest": 2, "yield:heartbeat:quiet": 4,
    "yield:ingest:watchBatches": 2, "yield:ingest:watchNotices": 2, "yield:ingest:notifications": 3, "yield:ingest:quiet": 2,
  });
  expect((await insightBreakdown(app, "owner", period, "yield:heartbeat:materialAgent")).records.map(r => r.id).sort()).toEqual(["agent", "mixed"]);
  expect((await insightBreakdown(app, "owner", period, "yield:heartbeat:materialIngest")).records.map(r => r.id).sort()).toEqual(["handed", "mixed"]);
  expect((await insightBreakdown(app, member.id, period, "yield:ingest:watchBatches")).records).toMatchObject([{ id: "read", link: "#/runs/read" }]);
  expect((await insightBreakdown(app, member.id, period, "yield:ingest:watchNotices")).records).toMatchObject([{ id: "read", value: 2 }]);
});

it("精读计入提醒的标准和数据页相同，工作线变化和普通工具写入不算精读产出", async () => {
  for (const runId of ["quiet", "notice", "line", "item"]) await task(runId, "ingest", "owner", "personal");
  for (const [id, context] of Object.entries({
    silent: { runId: "quiet", urgency: "silent" }, old: { runId: "quiet", replacedBy: "n" },
    bundle: { runId: "quiet", bundle: ["n"] }, bundled: { runId: "quiet" }, n: { runId: "notice" },
  })) {
    await run(app.db, "insert into notifications(id,at,title,user_id,context,outcome) values(?,?,'提醒','owner',?,?)",
      id, at, JSON.stringify(context), id === "bundled" ? "bundled" : null);
  }
  await event("quiet", 1, "tool-write", { name: "set_reading_pace" });
  for (const [id, kind] of [["line", "line"], ["item", "todo"]]) {
    await run(app.db, "insert into items(id,space_id,kind,title,created_at,updated_at) values(?,'personal',?,'项目 A',?,?)", id, kind, at, at);
    await run(app.db, "insert into item_events(item_id,at,kind,text,run_id) values(?,?,'note','进展',?)", id, at, id);
  }
  expect(await ingestKept(app, "quiet")).toBe(false);
  expect(await ingestKept(app, "notice")).toBe(true);
  expect(await ingestKept(app, "line")).toBe(false);
  expect(await ingestKept(app, "item")).toBe(true);
  expect((await insightBreakdown(app, "owner", period, "yield:ingest:notifications")).records).toMatchObject([{ id: "notice", value: 1 }]);
});

it("按当前档位数自动降档和临时设置，排除过期、取消、手动固定和查看者看不到的会话", async () => {
  const member = await createUser(app, { id: "member-f", name: "小林" });
  await createSpace(app, { id: "shared", name: "项目 A" });
  await addMember(app, "shared", member.id);
  for (const id of ["project", "temporary", "fixed", "expired", "cancelled", "hidden", "private"]) {
    await chat(id, `材料 ${id}`, id === "private" ? "personal" : "shared");
  }
  await run(app.db, "update sources set uri='lark:oc_project', reading_empty=3 where id='project'");
  await run(app.db, `insert into profile_facts(id,subject,aspect,text,kind_code,refs,by,created_at,updated_at)
    values('p','chat:oc_project','kind','项目群','project','["src:project#L1"]','owner',?,?)`, at, at);
  await run(app.db, "update sources set visibility='restricted' where id='hidden'");
  await run(app.db, "update sources set reading_tier='normal',reading_tier_by='owner' where id='fixed'");
  const future = new Date(Date.now() + 3600_000).toISOString();
  const past = new Date(Date.now() - 3600_000).toISOString();
  for (const id of ["temporary", "fixed", "expired", "cancelled", "hidden", "private"]) {
    await run(app.db, `insert into source_reading_pace(source_id,user_id,tier,reason,expires_at,cancelled_at)
      values(?,'owner','follow','临近发布',?,?)`, id, id === "expired" ? past : future, id === "cancelled" ? past : null);
  }
  const view = { ...period, compare: true };
  const [s] = (await insights(app, member.id, view, onlyYield)).sections;
  const pace = s.metrics.filter(m => m.key.startsWith("yield:pace:"));
  expect(pace).toMatchObject([{ key: "yield:pace:demoted", value: 1 }, { key: "yield:pace:temporary", value: 1 }]);
  expect(pace.some(m => m.previous !== undefined)).toBe(false);
  expect((await insightBreakdown(app, member.id, view, "yield:pace:demoted")).records).toMatchObject([{ id: "project", link: "#/sources/project" }]);
  expect((await insightBreakdown(app, member.id, view, "yield:pace:temporary")).records).toMatchObject([{ id: "temporary" }]);
  expect((await insightBreakdown(app, "owner", { ...period, space: "shared" }, "yield:pace:temporary")).value).toBe(2);
  expect((await insightBreakdown(app, "owner", period, "yield:pace:temporary")).value).toBe(3);
  await removeMember(app, "shared", member.id);
  expect((await insights(app, member.id, view, onlyYield)).sections).toEqual([]);
});

it("精读只统计可见会话，列出固定为只入库的总数、其中采纳提议的数量和仍待决定的数量", async () => {
  const member = await createUser(app, { id: "member-store", name: "小林" });
  await createSpace(app, { id: "shared", name: "项目 A" });
  await addMember(app, "shared", member.id);
  for (const id of ["manual", "adopted", "hidden", "other", "doc", "reference", "a", "b", "restricted", "declined"]) {
    await chat(id, `材料 ${id}`, "shared");
  }
  await run(app.db, "update sources set reading_tier='store',reading_tier_by='proposal' where id in ('adopted','hidden','other','doc')");
  await run(app.db, "update sources set reading_tier='store',reading_tier_by='member' where id='manual'");
  await run(app.db, "update sources set visibility='restricted' where id in ('hidden','restricted')");
  await run(app.db, "update sources set uri='work/数据/口径/项目 A' where id='other'");
  await run(app.db, "update sources set kind='doc' where id='doc'");
  await run(app.db, "update sources set attention='reference' where id='reference'");
  const personal = personalSpaceId(member.id);
  await chat("private", "个人资料", personal);
  const add = async (id: string, spaceId: string, ids: string[], state: "pending" | "rejected") => {
    const level = { level: "personal", spaceId, userId: member.id } as const;
    await insertProposal(app.db, {
      ref: { kind: "reading-store", id }, from: level, to: level, title: "改为只入库",
      origin: { type: "host", userId: member.id, runId: null }, change: { chats: ids.map(sourceId => ({ sourceId })) },
      evidence: { refs: [] }, state, nativeState: state, version: "v1", decision: { action: "resource.decide", ownerId: member.id },
      decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt: at,
    });
  };
  await add("group", "shared", ["a", "b", "restricted"], "pending");
  await add("closed", "shared", ["declined"], "rejected");
  await add("mine", personal, ["private"], "pending");
  await task("read", "ingest", member.id, "shared");
  const view = { ...period, space: "shared", compare: true };
  const [s] = (await insights(app, member.id, view, onlyYield)).sections;
  const row = s.metrics.find(m => m.key === "yield:ingest:runs")!.cell!.row;
  const fixed = "yield:pace:storeFixed", pending = "yield:pace:storePending";
  const counts = s.metrics.filter(m => m.key === fixed || m.key === pending);
  expect(counts).toMatchObject([
    { key: fixed, value: 2, note: "其中 1 个会话来自已采纳的提议。", cell: { table: "按运行种类", row } },
    { key: pending, value: 2, cell: { table: "按运行种类", row } },
  ]);
  expect(counts.some(m => m.previous !== undefined)).toBe(false);
  const detail = await insightBreakdown(app, member.id, view, fixed);
  expect(detail.previous).toBeUndefined();
  expect(detail.records).toContainEqual(expect.objectContaining({ id: "adopted", value: "提议采纳", link: "#/sources/adopted" }));
  expect(detail.records).toContainEqual(expect.objectContaining({ id: "manual", value: "手动固定" }));
  expect((await insightBreakdown(app, member.id, view, pending)).records).toMatchObject([
    { id: "a", link: "#/evolution?proposal=reading-store%3Agroup" }, { id: "b", link: "#/evolution?proposal=reading-store%3Agroup" },
  ]);
  expect((await insightBreakdown(app, "owner", period, pending)).value).toBe(0);
  const noRuns = { from: "2026-12-11", to: "2026-12-11" };
  expect((await insightBreakdown(app, member.id, noRuns, pending)).value).toBe(3);
  expect((await insightBreakdown(app, member.id, { ...noRuns, space: personal }, fixed)).value).toBe(0);
  expect((await insights(app, member.id, { ...noRuns, origin: "background" }, onlyYield)).sections).toEqual([]);
});

it("按档位数可见材料和实际精读的批次，同档去重，轻判跳过只算材料", async () => {
  const member = await createUser(app, { id: "member-d", name: "小林" });
  await createSpace(app, { id: "shared", name: "项目 A" });
  await addMember(app, "shared", member.id);
  for (const id of ["a", "b", "c", "d", "stored", "hidden"]) await chat(id, `材料 ${id}`, "shared");
  await run(app.db, "update sources set attention='reference' where id='stored'");
  await run(app.db, "insert into kv(key,value) values('ingest_to:stored','30')");
  await run(app.db, "update sources set visibility='restricted' where id='hidden'");
  const follow = { tier: "follow", reason: "有未结事项" };
  const digest = { tier: "digest", reason: "近期未参与" };
  const batch = async (id: string, readingTiers: Record<string, typeof follow>) => {
    await task(id, "ingest", member.id, "shared");
    await run(app.db, "update runs set input=? where id=?", JSON.stringify({ sourceIds: Object.keys(readingTiers), readingTiers }), id);
  };
  await batch("mixed", { a: follow, b: follow, c: digest });
  await event("mixed", 1, "prompt", {});
  await event("mixed", 2, "prompt", {});
  await batch("again", { a: follow });
  await event("again", 1, "prompt", {});
  await batch("skipped", { d: { tier: "normal", reason: "近期参与" } });
  await run(app.db, "update runs set output=? where id='skipped'", JSON.stringify({ ingestOutcome: "skipped" }));
  await batch("restricted", { hidden: digest });
  await event("restricted", 1, "prompt", {});
  const [s] = (await insights(app, member.id, period, onlyYield)).sections;
  const values = Object.fromEntries(s.metrics.filter(m => m.key.startsWith("yield:tier:")).map(m => [m.key, m.value]));
  expect(values).toEqual({
    "yield:tier:follow:sources": 2, "yield:tier:follow:runs": 2,
    "yield:tier:normal:sources": 1,
    "yield:tier:store:sources": 1,
    "yield:tier:digest:sources": 1, "yield:tier:digest:runs": 1,
  });
  expect((await insightBreakdown(app, member.id, period, "yield:tier:digest:sources")).records).toMatchObject([{ id: "c", link: "#/sources/c" }]);
  expect((await insightBreakdown(app, member.id, period, "yield:tier:digest:runs")).records).toMatchObject([{ id: "mixed", link: "#/runs/mixed" }]);
  expect((await insightBreakdown(app, "owner", period, "yield:tier:digest:runs")).value).toBe(2);
});

it("所选日期只有只入库的追加材料，概览和明细仍显示可见的材料份数", async () => {
  const member = await createUser(app, { id: "member-e", name: "小林" });
  await createSpace(app, { id: "shared", name: "项目 A" });
  await addMember(app, "shared", member.id);
  for (const id of ["stored", "hidden"]) {
    await chat(id, `材料 ${id}`, "shared");
    await run(app.db, "update sources set reading_tier='store' where id=?", id);
    await run(app.db, "insert into kv(key,value) values(?,'30')", `ingest_to:${id}`);
  }
  await run(app.db, "update sources set visibility='restricted' where id='hidden'");
  expect((await insightsOverview(app, member.id, period)).index.map(s => s.id)).toContain("yield");
  const [s] = (await insights(app, member.id, period, onlyYield)).sections;
  expect(s.metrics).toMatchObject([
    { key: "yield:tier:store:sources", value: 1 },
    { key: "yield:pace:demoted", value: 0 },
    { key: "yield:pace:temporary", value: 0 },
  ]);
  expect((await insightBreakdown(app, member.id, period, "yield:tier:store:sources")).records).toMatchObject([{ id: "stored", link: "#/sources/stored" }]);
  expect((await insights(app, member.id, { ...period, origin: "background" }, onlyYield)).sections).toEqual([]);
  expect((await insights(app, "owner", { ...period, space: "personal" }, onlyYield)).sections).toEqual([]);
});

it("两类任务读到同一行算一批，同类多次、相邻但不重叠、对话读过都不增加份数", async () => {
  await task("r1", "ingest", "owner", "personal");
  await task("r2", "ingest", "owner", "personal");
  await task("r3", "heartbeat", "owner", "personal");
  await task("r4", "ask", "owner", "personal", "chat");
  await chat("a", "项目 A", "personal");
  await chat("b", "项目 B", "personal");
  await event("r1", 1, "source-read", { source: "a", from: 3, to: 8 });
  await event("r2", 1, "source-read", { source: "a", from: 6, to: 8 });
  await event("r3", 1, "source-read", { source: "a", from: 8, to: 12 });
  await event("r1", 2, "source-read", { source: "a", from: 20, to: 22 });
  await event("r3", 2, "source-read", { source: "a", from: 23, to: 26 });
  for (const id of ["r1", "r2", "r4"]) await event(id, 3, "source-read", { source: "b", from: 2, to: 10 });
  const detail = await insightBreakdown(app, "owner", period, "yield:repeated");
  expect(detail).toMatchObject({ label: "同一批新内容被几类任务读过", value: 1, total: 1 });
  expect(detail.records[0].label).toContain("项目 A");
  expect(detail.records[0].value).toMatch(/新增材料精读\D*2/);
  expect(detail.records[0].value).toMatch(/巡检\D*1/);
});

it("实际调用 read_source 保留读取时的文档版本，随任务附上的正文另记一批，不授予修订权限", async () => {
  const member = await createUser(app, { id: "member-c", name: "小林" });
  for (const [id, kind] of [["first", "ingest"], ["second", "heartbeat"], ["batch", "digest"]]) await task(id, kind, "owner", "personal");
  await chat("doc-a", "项目 A", "personal");
  await run(app.db, "update sources set kind='doc' where id='doc-a'");
  const read = async (runId: string, from: number) => {
    const r = await callTool({ app, runId, actor: "agent", userId: "owner", spaceId: "personal", spaces: null, tools: null },
      "read_source", { source: "doc-a", from, to: from });
    expect(r.isError, r.text).toBe(false);
    return r.text;
  };
  const first = await read("first", 1);
  const entry = (await runEvents(app, "first")).find(e => e.type === "source-read")!;
  expect(entry.data).toEqual({ source: "doc-a", from: 1, to: 1, version: at,
    returned: { digest: sha256(first.trim()), chars: first.length, revision: sha256(JSON.stringify(["doc-a", "doc-a"])) } });
  expect((await visibleRunEvent(app, member.id, entry, true)).data).toEqual({ source: "doc-a", from: 1, to: 1 });
  const version = "2026-12-10T02:00:00.000Z";
  await run(app.db, "update sources set text = '第二版', updated_at = ? where id='doc-a'", version);
  await read("second", 1);
  await recordSourceBatch(app, "batch", [2, 3].map(n => ({ source: "doc-a", from: n, to: n, version: at })));
  const batch = await runEvents(app, "batch");
  expect(batch).toMatchObject([{ type: "source-batch", data: { reads: [{ source: "doc-a", from: 2, to: 3, version: at }] } }]);
  expect((await visibleRunEvent(app, member.id, batch[0], true)).data).toEqual({});
  expect(await readsOf(app, "batch", "owner")).toEqual([]);
  const detail = await insightBreakdown(app, "owner", period, "yield:repeated");
  expect(detail.total).toBe(1);
  expect(detail.records[0].label).toContain(at);
  expect(detail.records[0].value).toContain("存量材料精读");
  expect(detail.records[0].value).not.toContain("巡检");
});

it("失败和进行中的运行只计启动，保存摘要算有写入，静默通知不计入提醒", async () => {
  for (const id of ["failed", "running", "saved", "silent"]) await task(id, "thread-summary", "owner", "personal");
  await run(app.db, "update runs set status=id where id in ('failed','running')");
  await event("saved", 1, "summary-written", {});
  await run(app.db, "insert into notifications(id,at,title,user_id,context) values('silent',?,'已读','owner',?)", at, JSON.stringify({ runId: "silent", urgency: "silent" }));
  const detail = await insightBreakdown(app, "owner", period, "yield:thread-summary:ratio");
  expect(detail.value).toBe(25);
  expect(detail.records.map(r => r.id)).toEqual(["silent"]);
});

it("成员只数自己可见空间里的运行，明细还要过滤不可见的材料，撤权后重查", async () => {
  const member = await createUser(app, { id: "member-a", name: "小王" });
  await createSpace(app, { id: "shared", name: "项目 A" });
  await addMember(app, "shared", member.id);
  await task("mine", "ingest", member.id, "shared");
  await task("patrol", "heartbeat", member.id, "shared");
  await task("other", "ingest", "owner", "shared");
  await task("hidden", "ingest", member.id, "personal");
  await chat("a", "项目 A", "shared");
  await chat("b", "项目 B", "personal");
  await chat("c", "受限材料", "shared");
  await run(app.db, "update sources set visibility='restricted' where id='c'");
  for (const id of ["mine", "patrol", "other", "hidden"]) {
    await event(id, 1, "source-read", { source: "a", from: 1, to: 5 });
    await event(id, 2, "source-read", { source: "b", from: 1, to: 5 });
    await event(id, 3, "source-read", { source: "c", from: 1, to: 5 });
  }
  const mine = await insightBreakdown(app, member.id, period, "yield:ingest:quiet");
  expect(mine.records.map(r => r.id)).toEqual(["mine"]);
  const reads = await insightBreakdown(app, member.id, period, "yield:repeated");
  expect(reads.value).toBe(1);
  expect(reads.records[0].label).toContain("项目 A");
  expect(reads.records[0].value).toMatch(/新增材料精读\D*1/);
  const filtered = await insightBreakdown(app, "owner", { ...period, space: "shared" }, "yield:repeated");
  expect(filtered.value).toBe(2);
  expect(filtered.records[0].value).toMatch(/新增材料精读\D*2/);
  await removeMember(app, "shared", member.id);
  expect((await insights(app, member.id, period, onlyYield)).sections).toEqual([]);
  await expect(() => insightBreakdown(app, member.id, period, "yield:repeated")).rejects.toThrow("没有这项统计的明细");
});

it.each([
  ["旧做法下概览和明细都不列后台任务", "legacy"],
  ["共用阶梯下概览和明细保留今日额度", "shared"],
] as const)("只有本人或成员发起的对话、排队和启动前取消的任务时，%s", async (_, ladder) => {
  // 认领统计也会单独显示这一节，这里只比较阶梯开关。
  testLarkConfig(app).replyClaim = "legacy";
  app.config.firstLook.ladder = ladder;
  const member = await createUser(app, { id: "member-b", name: "小林" });
  await task("chat", "ask", "owner", "personal", "chat");
  await task("member", "ask", member.id, "personal-member-b", "member");
  for (const status of ["queued", "cancelled"]) {
    await run(app.db, "insert into runs(id,kind,status,created_at,user_id,space_id) values(?,'ingest',?,?,'owner','personal')", status, status, at);
  }
  const ids = (await insightsOverview(app, "owner", period)).index.map(s => s.id);
  const { sections } = await insights(app, "owner", period, onlyYield);
  if (ladder === "legacy") {
    expect(ids).not.toContain("yield");
    expect(sections).toEqual([]);
  } else {
    expect(ids).toContain("yield");
    expect(sections).toMatchObject([{
      id: "yield", ladderToday: { quick: { used: 0 }, deep: { used: 0 } },
    }]);
    expect(sections[0].metrics.map(m => m.key)).toEqual(["yield:pace:demoted", "yield:pace:temporary"]);
  }
});
