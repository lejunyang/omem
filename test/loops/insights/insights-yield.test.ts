import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import { callTool } from "../../../src/agents/tools.ts";
import { readsOf } from "../../../src/context/sources/findings.ts";
import { ingestKept } from "../../../src/context/sources/intake/ingest-result.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember } from "../../../src/core/users.ts";
import { visibleRunEvent } from "../../../src/kernel/agent/run/run-writes.ts";
import { recordSourceBatch, runEvents } from "../../../src/kernel/agent/runs/events.ts";
import { insertProposal } from "../../../src/kernel/proposals/repository.ts";
import { noteHandling, noteVerdict, noteYield } from "../../../src/kernel/runs/handling.ts";
import { insightBreakdown, insights, insightsOverview } from "../../../src/loops/insights/insights.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

let app: ReturnType<typeof testApp>;
beforeEach(() => {
  app = testApp();
  app.config.timezone = "Asia/Tokyo";
});
afterEach(() => {
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

const at = "2026-12-10T01:00:00.000Z";
const period = { from: "2026-12-10", to: "2026-12-10" };
const onlyYield = { sections: ["yield"] };
function task(id: string, kind: string, user: string, space: string, via = "schedule") {
  run(app.db, "insert into runs(id,kind,status,created_at,started_at,finished_at,user_id,space_id,trigger) values(?,?,'done',?,?,?,?,?,?)",
    id, kind, at, at, at, user, space, JSON.stringify({ via }));
}
function event(id: string, seq: number, type: string, data: object) {
  run(app.db, "insert into run_events(run_id,seq,at,type,data) values(?,?,?,?,?)", id, seq, at, type, JSON.stringify(data));
}
function chat(id: string, title: string, space: string) {
  run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values(?,?,'chat',?,?,?,?,?,?)",
    id, space, id, title, id, Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行`).join("\n"), at, at);
}

it("最近七天按入口统计五种结论和未归类，成员只看可见运行", () => {
  const user = createUser(app, { id: "reader", name: "小王" });
  task("batch", "ask", user.id, personalSpaceId(user.id));
  task("private", "mention", "owner", "personal");
  run(app.db, "update runs set created_at=? where id in ('batch','private')", new Date(Date.now() - 10 * 86400_000).toISOString());
  // Runs record the spaces they could read; an unscoped legacy row stays hidden from an owner who cannot see personal spaces.
  run(app.db, "update runs set scope=json_array(space_id) where id in ('batch','private')");
  noteVerdict(app, { event: "m", actor: "rule", stage: "notify", verdict: "notify" });
  noteVerdict(app, { event: "m", actor: "rule", stage: "agent", verdict: "escalate" });
  noteVerdict(app, { event: "m", actor: "watch", stage: "stay_quiet", verdict: "quiet", runId: "batch" });
  noteHandling(app, { event: "m", actor: "situation", decision: "drafted", verdict: "owner" });
  noteHandling(app, { event: "m", actor: "mention", decision: "drafted", verdict: "answered", runId: "private" });
  noteHandling(app, { event: "old", actor: "watch", decision: "handed" });
  noteHandling(app, { event: "other", actor: "follow", decision: "noted" });
  noteYield(app, { event: "m", actor: "rule", to: "关注", reason: "已处理" });
  noteVerdict(app, { event: "expired", actor: "mention", stage: "triage", verdict: "notify" });
  run(app.db, "update handled_messages set at=? where message_id='expired'", new Date(Date.now() - 8 * 86400_000).toISOString());
  const zero = { quiet: 0, notify: 0, answered: 0, owner: 0, escalate: 0, unclassified: 0 };
  expect(insights(app, "owner", {}, onlyYield).sections[0].verdicts7d).toEqual({
    rule: { ...zero, notify: 1, escalate: 1 }, watch: { ...zero, quiet: 1, unclassified: 1 },
    situation: { ...zero, owner: 1 }, mention: { ...zero, answered: 1 },
  });
  expect(insights(app, user.id, period, onlyYield).sections[0].verdicts7d).toEqual({
    rule: zero, watch: { ...zero, quiet: 1 }, situation: zero, mention: zero,
  });
  app.config.members.ownerSeesPersonal = false;
  expect(insights(app, "owner", period, onlyYield).sections[0].verdicts7d).toEqual({
    rule: zero, watch: zero, situation: zero, mention: { ...zero, answered: 1 },
  });
});

it("按三类后台运行数产出和安静占比，输入取每次最后一条分项用量", () => {
  for (const kind of ["ingest", "heartbeat", "item-follow"]) {
    for (const n of [1, 2, 3]) task(`${kind}-${n}`, kind, "owner", "personal");
  }
  task("asked", "ask", "owner", "personal", "chat");
  run(app.db, "update runs set quiet=1 where id='ingest-1'");
  event("ingest-1", 1, "usage", { input: 20, output: 5 });
  event("ingest-1", 2, "usage", { input: 100, output: 9, cached: 50 });
  event("ingest-2", 1, "usage", { used: 300, size: 1000 });
  event("ingest-3", 1, "usage", { input: 200, output: 10 });
  event("ingest-3", 2, "tool-write", { name: "annotate_source" });
  chat("a", "项目 A", "personal");
  for (const id of ["f1", "f2"]) {
    run(app.db, "insert into source_findings(id,source_id,kind,summary,run_id,by,created_at,updated_at) values(?,'a','info','背景','ingest-1','owner',?,?)", id, at, at);
  }
  run(app.db, "insert into memories(id,space_id,kind,content,run_id,created_at,updated_at,supersedes) values('m1','personal','fact','第一版','ingest-1',?,?,null),('m2','personal','fact','第二版','ingest-1',?,?,'m1')", at, at, at, at);
  run(app.db, "insert into page_writes(space_id,slug,at,actor,run_id) values('personal','project-a',?,'agent','ingest-1')", at);
  run(app.db, "insert into distill_nominations(id,kind,conclusion,space_id,run_id,created_at,updated_at) values('n1','knowledge','结论','personal','ingest-1',?,?)", at, at);
  run(app.db, "insert into notifications(id,at,title,user_id,context) values('notice',?,'提醒','owner',?)", at, JSON.stringify({ runId: "heartbeat-1" }));
  run(app.db, "insert into asks(id,run_id,user_id,kind,created_at) values('question','heartbeat-2','owner','question',?)", at);
  run(app.db, "insert into items(id,space_id,kind,title,created_at,updated_at) values('i1','personal','todo','项目 A',?,?)", at, at);
  for (const kind of ["updated", "note"]) {
    run(app.db, "insert into item_events(item_id,at,kind,text,run_id) values('i1',?,?,'进展','item-follow-1')", at, kind);
  }

  const index = insightsOverview(app, "owner", period).index.map(s => s.id);
  expect(index[index.indexOf("sends") + 1]).toBe("yield");
  const [s] = insights(app, "owner", period, onlyYield).sections;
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
  expect(insightBreakdown(app, "owner", period, "yield:ingest:quiet").records).toMatchObject([{ id: "ingest-2", link: "#/runs/ingest-2" }]);
  expect(insightBreakdown(app, "owner", period, "yield:item-follow:ratio").records.map(r => r.id).sort()).toEqual(["item-follow-2", "item-follow-3"]);
});

it("各类后台任务按主模型实际使用的账号计数，明细只列可见运行", () => {
  const { id } = createUser(app, { id: "reader", name: "小王" });
  const space = personalSpaceId(id);
  for (const [name, kind, user, payer, account] of [
    ["key", "ingest", id, "owner", { key: true }],
    ["shared", "ingest", id, "owner", { shared: true }],
    ["member", "ingest", id, id, {}],
    ["borrow", "ingest", id, "owner", { borrowed: true }],
    ["space", "ingest", "owner", id, { borrowed: true }],
    ["archive", "archive", "owner", "owner", {}],
  ] as const) {
    task(name, kind, user, space);
    run(app.db, "update runs set payer_id=?, ai=? where id=?", payer, JSON.stringify({ account: { holder: payer, ...account } }), name);
  }
  task("no-model", "ingest", id, space);
  const values = (viewer: string) => Object.fromEntries(insights(app, viewer, period, onlyYield).sections[0].metrics.map(m => [m.key, m.value]));
  expect(values("owner")).toMatchObject({
    "yield:ingest:runs": 6, "yield:ingest:quiet": 6, "yield:ingest:shared": 2, "yield:ingest:own": 2, "yield:ingest:owner": 1,
    "yield:archive:shared": 0, "yield:archive:own": 0, "yield:archive:owner": 1,
  });
  expect(values(id)).toMatchObject({ "yield:ingest:runs": 5, "yield:ingest:own": 1 });
  expect(insightBreakdown(app, id, period, "yield:ingest:own").records).toMatchObject([{ id: "member" }]);
  expect(insightBreakdown(app, id, period, "yield:ingest:owner").records).toMatchObject([{ id: "borrow" }]);
  expect(insightBreakdown(app, id, period, "yield:ingest:shared").records.map(r => r.id).sort()).toEqual(["key", "shared"]);
});

it("精读按事项去重、按变化逐条计数，合掉的跟进含预判跳过的批次，明细回到精读运行", () => {
  const member = createUser(app, { id: "member-f", name: "小林" });
  createSpace(app, { id: "shared", name: "项目 A" });
  addMember(app, "shared", member.id);
  for (const id of ["read", "skipped", "failed", "other"]) {
    task(id, "ingest", id === "other" ? "owner" : member.id, "shared");
    run(app.db, "update runs set output=? where id=?", JSON.stringify({
      followRuns: id === "read" ? 2 : 1, ...(id === "skipped" ? { ingestOutcome: "skipped" } : {}),
    }), id);
  }
  run(app.db, "update runs set status='failed' where id='failed'");
  run(app.db, "insert into items(id,user_id,space_id,kind,title,created_at,updated_at) values('i1',?,'shared','todo','项目 A',?,?)", member.id, at, at);
  for (const [type, origin] of [["deadline", "follow"], ["blocker", "follow"], ["info", "context"]]) {
    run(app.db, "insert into item_changes(id,item_id,at,type,summary,refs,run_id,updated_at,origin) values(?,'i1',?,?,'进展','[]','read',?,?)",
      type, at, type, at, origin);
  }
  run(app.db, "insert into item_events(item_id,at,kind,text,run_id) values('i1',?,'updated','改期','read')", at);
  run(app.db, "insert into item_update_proposals(id,item_id,user_id,from_space,run_id,note,source_refs,status,created_at) values('p1','i1',?,'shared','read','进展','[]','apply',?)", member.id, at);
  const [s] = insights(app, member.id, period, onlyYield).sections;
  expect(Object.fromEntries(s.metrics.map(m => [m.key, m.value]))).toMatchObject({
    "yield:ingest:items": 1, "yield:ingest:itemChanges": 2, "yield:ingest:followRuns": 3, "yield:ingest:quiet": 1,
  });
  const detail = insightBreakdown(app, member.id, period, "yield:ingest:followRuns");
  expect(detail).toMatchObject({ label: "精读顺手做掉的事项跟进", total: 2, value: 3 });
  expect(detail.records).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: "read", link: "#/runs/read", value: 2 }),
    expect.objectContaining({ id: "skipped", link: "#/runs/skipped", value: 1 }),
  ]));
  expect(insightBreakdown(app, member.id, period, "yield:ingest:itemChanges").records).toMatchObject([{ id: "read", value: 2 }]);
});

it("新材料按巡检轮次和实际精读批次计数，提醒只数同一批带上的关注和等待事项", () => {
  for (const id of ["agent", "handed", "mixed", "idle"]) task(id, "heartbeat", "owner", "personal");
  run(app.db, "update runs set output=? where id in ('handed','mixed')", JSON.stringify({ materialIngest: true }));
  event("agent", 1, "prompt", {});
  event("agent", 2, "prompt", {});
  event("mixed", 1, "prompt", {});
  const member = createUser(app, { id: "member-w", name: "小林" });
  createSpace(app, { id: "shared", name: "项目 A" });
  addMember(app, "shared", member.id);
  const parts = [{ sourceId: "a", from: 1, to: 3, version: at }];
  for (const id of ["read", "skipped", "other"]) {
    task(id, "ingest", id === "other" ? "owner" : member.id, "shared");
    run(app.db, "update runs set input=? where id=?", JSON.stringify({
      watchItems: [{ itemId: "watch", parts }, { itemId: "wait", parts }],
    }), id);
    if (id !== "skipped") event(id, 1, "prompt", {});
  }
  event("read", 2, "prompt", {});
  for (const [id, context] of Object.entries({
    watch: { entityId: "watch" }, wait: { entityId: "wait" }, unrelated: { entityId: "other" },
    silent: { entityId: "watch", urgency: "silent" }, old: { entityId: "wait", replacedBy: "wait" },
  })) {
    run(app.db, "insert into notifications(id,at,title,user_id,context) values(?,?,'提醒',?,?)", id, at, member.id, JSON.stringify({ runId: "read", ...context }));
  }
  const [s] = insights(app, "owner", period, onlyYield).sections;
  expect(Object.fromEntries(s.metrics.map(m => [m.key, m.value]))).toMatchObject({
    "yield:heartbeat:materialAgent": 2, "yield:heartbeat:materialIngest": 2, "yield:heartbeat:quiet": 4,
    "yield:ingest:watchBatches": 2, "yield:ingest:watchNotices": 2, "yield:ingest:notifications": 3, "yield:ingest:quiet": 2,
  });
  expect(insightBreakdown(app, "owner", period, "yield:heartbeat:materialAgent").records.map(r => r.id).sort()).toEqual(["agent", "mixed"]);
  expect(insightBreakdown(app, "owner", period, "yield:heartbeat:materialIngest").records.map(r => r.id).sort()).toEqual(["handed", "mixed"]);
  expect(insightBreakdown(app, member.id, period, "yield:ingest:watchBatches").records).toMatchObject([{ id: "read", link: "#/runs/read" }]);
  expect(insightBreakdown(app, member.id, period, "yield:ingest:watchNotices").records).toMatchObject([{ id: "read", value: 2 }]);
});

it("精读计入提醒的标准和数据页相同，工作线变化和普通工具写入不算精读产出", () => {
  for (const runId of ["quiet", "notice", "line", "item"]) task(runId, "ingest", "owner", "personal");
  for (const [id, context] of Object.entries({
    silent: { runId: "quiet", urgency: "silent" }, old: { runId: "quiet", replacedBy: "n" },
    bundle: { runId: "quiet", bundle: ["n"] }, bundled: { runId: "quiet" }, n: { runId: "notice" },
  })) {
    run(app.db, "insert into notifications(id,at,title,user_id,context,outcome) values(?,?,'提醒','owner',?,?)",
      id, at, JSON.stringify(context), id === "bundled" ? "bundled" : null);
  }
  event("quiet", 1, "tool-write", { name: "set_reading_pace" });
  for (const [id, kind] of [["line", "line"], ["item", "todo"]]) {
    run(app.db, "insert into items(id,space_id,kind,title,created_at,updated_at) values(?,'personal',?,'项目 A',?,?)", id, kind, at, at);
    run(app.db, "insert into item_events(item_id,at,kind,text,run_id) values(?,?,'note','进展',?)", id, at, id);
  }
  expect(ingestKept(app, "quiet")).toBe(false);
  expect(ingestKept(app, "notice")).toBe(true);
  expect(ingestKept(app, "line")).toBe(false);
  expect(ingestKept(app, "item")).toBe(true);
  expect(insightBreakdown(app, "owner", period, "yield:ingest:notifications").records).toMatchObject([{ id: "notice", value: 1 }]);
});

it("按当前档位数自动降档和临时设置，排除过期、取消、手动固定和查看者看不到的会话", () => {
  const member = createUser(app, { id: "member-f", name: "小林" });
  createSpace(app, { id: "shared", name: "项目 A" });
  addMember(app, "shared", member.id);
  for (const id of ["project", "temporary", "fixed", "expired", "cancelled", "hidden", "private"]) {
    chat(id, `材料 ${id}`, id === "private" ? "personal" : "shared");
  }
  run(app.db, "update sources set uri='lark:oc_project', reading_empty=3 where id='project'");
  run(app.db, `insert into profile_facts(id,subject,aspect,text,kind_code,refs,by,created_at,updated_at)
    values('p','chat:oc_project','kind','项目群','project','["src:project#L1"]','owner',?,?)`, at, at);
  run(app.db, "update sources set visibility='restricted' where id='hidden'");
  run(app.db, "update sources set reading_tier='normal',reading_tier_by='owner' where id='fixed'");
  const future = new Date(Date.now() + 3600_000).toISOString();
  const past = new Date(Date.now() - 3600_000).toISOString();
  for (const id of ["temporary", "fixed", "expired", "cancelled", "hidden", "private"]) {
    run(app.db, `insert into source_reading_pace(source_id,user_id,tier,reason,expires_at,cancelled_at)
      values(?,'owner','follow','临近发布',?,?)`, id, id === "expired" ? past : future, id === "cancelled" ? past : null);
  }
  const view = { ...period, compare: true };
  const [s] = insights(app, member.id, view, onlyYield).sections;
  const pace = s.metrics.filter(m => m.key.startsWith("yield:pace:"));
  expect(pace).toMatchObject([{ key: "yield:pace:demoted", value: 1 }, { key: "yield:pace:temporary", value: 1 }]);
  expect(pace.some(m => m.previous !== undefined)).toBe(false);
  expect(insightBreakdown(app, member.id, view, "yield:pace:demoted").records).toMatchObject([{ id: "project", link: "#/sources/project" }]);
  expect(insightBreakdown(app, member.id, view, "yield:pace:temporary").records).toMatchObject([{ id: "temporary" }]);
  expect(insightBreakdown(app, "owner", { ...period, space: "shared" }, "yield:pace:temporary").value).toBe(2);
  expect(insightBreakdown(app, "owner", period, "yield:pace:temporary").value).toBe(3);
  removeMember(app, "shared", member.id);
  expect(insights(app, member.id, view, onlyYield).sections).toEqual([]);
});

it("精读只统计可见会话，列出固定为只入库的总数、其中采纳提议的数量和仍待决定的数量", () => {
  const member = createUser(app, { id: "member-store", name: "小林" });
  createSpace(app, { id: "shared", name: "项目 A" });
  addMember(app, "shared", member.id);
  for (const id of ["manual", "adopted", "hidden", "other", "doc", "reference", "a", "b", "restricted", "declined"]) {
    chat(id, `材料 ${id}`, "shared");
  }
  run(app.db, "update sources set reading_tier='store',reading_tier_by='proposal' where id in ('adopted','hidden','other','doc')");
  run(app.db, "update sources set reading_tier='store',reading_tier_by='member' where id='manual'");
  run(app.db, "update sources set visibility='restricted' where id in ('hidden','restricted')");
  run(app.db, "update sources set uri='work/数据/口径/项目 A' where id='other'");
  run(app.db, "update sources set kind='doc' where id='doc'");
  run(app.db, "update sources set attention='reference' where id='reference'");
  const personal = personalSpaceId(member.id);
  chat("private", "个人资料", personal);
  const add = (id: string, spaceId: string, ids: string[], state: "pending" | "rejected") => {
    const level = { level: "personal", spaceId, userId: member.id } as const;
    insertProposal(app.db, {
      ref: { kind: "reading-store", id }, from: level, to: level, title: "改为只入库",
      origin: { type: "host", userId: member.id, runId: null }, change: { chats: ids.map(sourceId => ({ sourceId })) },
      evidence: { refs: [] }, state, nativeState: state, version: "v1", decision: { action: "resource.decide", ownerId: member.id },
      decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt: at,
    });
  };
  add("group", "shared", ["a", "b", "restricted"], "pending");
  add("closed", "shared", ["declined"], "rejected");
  add("mine", personal, ["private"], "pending");
  task("read", "ingest", member.id, "shared");
  const view = { ...period, space: "shared", compare: true };
  const [s] = insights(app, member.id, view, onlyYield).sections;
  const row = s.metrics.find(m => m.key === "yield:ingest:runs")!.cell!.row;
  const fixed = "yield:pace:storeFixed", pending = "yield:pace:storePending";
  const counts = s.metrics.filter(m => m.key === fixed || m.key === pending);
  expect(counts).toMatchObject([
    { key: fixed, value: 2, note: "其中 1 个会话来自已采纳的提议。", cell: { table: "按运行种类", row } },
    { key: pending, value: 2, cell: { table: "按运行种类", row } },
  ]);
  expect(counts.some(m => m.previous !== undefined)).toBe(false);
  const detail = insightBreakdown(app, member.id, view, fixed);
  expect(detail.previous).toBeUndefined();
  expect(detail.records).toContainEqual(expect.objectContaining({ id: "adopted", value: "提议采纳", link: "#/sources/adopted" }));
  expect(detail.records).toContainEqual(expect.objectContaining({ id: "manual", value: "手动固定" }));
  expect(insightBreakdown(app, member.id, view, pending).records).toMatchObject([
    { id: "a", link: "#/evolution?proposal=reading-store%3Agroup" }, { id: "b", link: "#/evolution?proposal=reading-store%3Agroup" },
  ]);
  expect(insightBreakdown(app, "owner", period, pending).value).toBe(0);
  const noRuns = { from: "2026-12-11", to: "2026-12-11" };
  expect(insightBreakdown(app, member.id, noRuns, pending).value).toBe(3);
  expect(insightBreakdown(app, member.id, { ...noRuns, space: personal }, fixed).value).toBe(0);
  expect(insights(app, member.id, { ...noRuns, origin: "background" }, onlyYield).sections).toEqual([]);
});

it("按档位数可见材料和实际精读的批次，同档去重，轻判跳过只算材料", () => {
  const member = createUser(app, { id: "member-d", name: "小林" });
  createSpace(app, { id: "shared", name: "项目 A" });
  addMember(app, "shared", member.id);
  for (const id of ["a", "b", "c", "d", "stored", "hidden"]) chat(id, `材料 ${id}`, "shared");
  run(app.db, "update sources set attention='reference' where id='stored'");
  run(app.db, "insert into kv(key,value) values('ingest_to:stored','30')");
  run(app.db, "update sources set visibility='restricted' where id='hidden'");
  const follow = { tier: "follow", reason: "有未结事项" };
  const digest = { tier: "digest", reason: "近期未参与" };
  const batch = (id: string, readingTiers: Record<string, typeof follow>) => {
    task(id, "ingest", member.id, "shared");
    run(app.db, "update runs set input=? where id=?", JSON.stringify({ sourceIds: Object.keys(readingTiers), readingTiers }), id);
  };
  batch("mixed", { a: follow, b: follow, c: digest });
  event("mixed", 1, "prompt", {});
  event("mixed", 2, "prompt", {});
  batch("again", { a: follow });
  event("again", 1, "prompt", {});
  batch("skipped", { d: { tier: "normal", reason: "近期参与" } });
  run(app.db, "update runs set output=? where id='skipped'", JSON.stringify({ ingestOutcome: "skipped" }));
  batch("restricted", { hidden: digest });
  event("restricted", 1, "prompt", {});
  const [s] = insights(app, member.id, period, onlyYield).sections;
  const values = Object.fromEntries(s.metrics.filter(m => m.key.startsWith("yield:tier:")).map(m => [m.key, m.value]));
  expect(values).toEqual({
    "yield:tier:follow:sources": 2, "yield:tier:follow:runs": 2,
    "yield:tier:normal:sources": 1,
    "yield:tier:store:sources": 1,
    "yield:tier:digest:sources": 1, "yield:tier:digest:runs": 1,
  });
  expect(insightBreakdown(app, member.id, period, "yield:tier:digest:sources").records).toMatchObject([{ id: "c", link: "#/sources/c" }]);
  expect(insightBreakdown(app, member.id, period, "yield:tier:digest:runs").records).toMatchObject([{ id: "mixed", link: "#/runs/mixed" }]);
  expect(insightBreakdown(app, "owner", period, "yield:tier:digest:runs").value).toBe(2);
});

it("所选日期只有只入库的追加材料，概览和明细仍显示可见的材料份数", () => {
  const member = createUser(app, { id: "member-e", name: "小林" });
  createSpace(app, { id: "shared", name: "项目 A" });
  addMember(app, "shared", member.id);
  for (const id of ["stored", "hidden"]) {
    chat(id, `材料 ${id}`, "shared");
    run(app.db, "update sources set reading_tier='store' where id=?", id);
    run(app.db, "insert into kv(key,value) values(?,'30')", `ingest_to:${id}`);
  }
  run(app.db, "update sources set visibility='restricted' where id='hidden'");
  expect(insightsOverview(app, member.id, period).index.map(s => s.id)).toContain("yield");
  const [s] = insights(app, member.id, period, onlyYield).sections;
  expect(s.metrics).toMatchObject([
    { key: "yield:tier:store:sources", value: 1 },
    { key: "yield:pace:demoted", value: 0 },
    { key: "yield:pace:temporary", value: 0 },
  ]);
  expect(insightBreakdown(app, member.id, period, "yield:tier:store:sources").records).toMatchObject([{ id: "stored", link: "#/sources/stored" }]);
  expect(insights(app, member.id, { ...period, origin: "background" }, onlyYield).sections).toEqual([]);
  expect(insights(app, "owner", { ...period, space: "personal" }, onlyYield).sections).toEqual([]);
});

it("两类任务读到同一行算一批，同类多次、相邻但不重叠、对话读过都不增加份数", () => {
  task("r1", "ingest", "owner", "personal");
  task("r2", "ingest", "owner", "personal");
  task("r3", "heartbeat", "owner", "personal");
  task("r4", "ask", "owner", "personal", "chat");
  chat("a", "项目 A", "personal");
  chat("b", "项目 B", "personal");
  event("r1", 1, "source-read", { source: "a", from: 3, to: 8 });
  event("r2", 1, "source-read", { source: "a", from: 6, to: 8 });
  event("r3", 1, "source-read", { source: "a", from: 8, to: 12 });
  event("r1", 2, "source-read", { source: "a", from: 20, to: 22 });
  event("r3", 2, "source-read", { source: "a", from: 23, to: 26 });
  for (const id of ["r1", "r2", "r4"]) event(id, 3, "source-read", { source: "b", from: 2, to: 10 });
  const detail = insightBreakdown(app, "owner", period, "yield:repeated");
  expect(detail).toMatchObject({ label: "同一批新内容被几类任务读过", value: 1, total: 1 });
  expect(detail.records[0].label).toContain("项目 A");
  expect(detail.records[0].value).toMatch(/新增材料精读\D*2/);
  expect(detail.records[0].value).toMatch(/巡检\D*1/);
});

it("实际调用 read_source 保留读取时的文档版本，随任务附上的正文另记一批，不授予修订权限", async () => {
  const member = createUser(app, { id: "member-c", name: "小林" });
  for (const [id, kind] of [["first", "ingest"], ["second", "heartbeat"], ["batch", "digest"]]) task(id, kind, "owner", "personal");
  chat("doc-a", "项目 A", "personal");
  run(app.db, "update sources set kind='doc' where id='doc-a'");
  const read = async (runId: string, from: number) => {
    const r = await callTool({ app, runId, actor: "agent", userId: "owner", spaceId: "personal", spaces: null, tools: null },
      "read_source", { source: "doc-a", from, to: from });
    expect(r.isError, r.text).toBe(false);
  };
  await read("first", 1);
  const entry = runEvents(app, "first").find(e => e.type === "source-read")!;
  expect(entry.data).toEqual({ source: "doc-a", from: 1, to: 1, version: at });
  expect(visibleRunEvent(app, member.id, entry, true).data).toEqual({ source: "doc-a", from: 1, to: 1 });
  const version = "2026-12-10T02:00:00.000Z";
  run(app.db, "update sources set text = '第二版', updated_at = ? where id='doc-a'", version);
  await read("second", 1);
  recordSourceBatch(app, "batch", [2, 3].map(n => ({ source: "doc-a", from: n, to: n, version: at })));
  const batch = runEvents(app, "batch");
  expect(batch).toMatchObject([{ type: "source-batch", data: { reads: [{ source: "doc-a", from: 2, to: 3, version: at }] } }]);
  expect(visibleRunEvent(app, member.id, batch[0], true).data).toEqual({});
  expect(readsOf(app, "batch", "owner")).toEqual([]);
  const detail = insightBreakdown(app, "owner", period, "yield:repeated");
  expect(detail.total).toBe(1);
  expect(detail.records[0].label).toContain(at);
  expect(detail.records[0].value).toContain("存量材料精读");
  expect(detail.records[0].value).not.toContain("巡检");
});

it("失败和进行中的运行只计启动，保存摘要算有写入，静默通知不计入提醒", () => {
  for (const id of ["failed", "running", "saved", "silent"]) task(id, "thread-summary", "owner", "personal");
  run(app.db, "update runs set status=id where id in ('failed','running')");
  event("saved", 1, "summary-written", {});
  run(app.db, "insert into notifications(id,at,title,user_id,context) values('silent',?,'已读','owner',?)", at, JSON.stringify({ runId: "silent", urgency: "silent" }));
  const detail = insightBreakdown(app, "owner", period, "yield:thread-summary:ratio");
  expect(detail.value).toBe(25);
  expect(detail.records.map(r => r.id)).toEqual(["silent"]);
});

it("成员只数自己可见空间里的运行，明细还要过滤不可见的材料，撤权后重查", () => {
  const member = createUser(app, { id: "member-a", name: "小王" });
  createSpace(app, { id: "shared", name: "项目 A" });
  addMember(app, "shared", member.id);
  task("mine", "ingest", member.id, "shared");
  task("patrol", "heartbeat", member.id, "shared");
  task("other", "ingest", "owner", "shared");
  task("hidden", "ingest", member.id, "personal");
  chat("a", "项目 A", "shared");
  chat("b", "项目 B", "personal");
  chat("c", "受限材料", "shared");
  run(app.db, "update sources set visibility='restricted' where id='c'");
  for (const id of ["mine", "patrol", "other", "hidden"]) {
    event(id, 1, "source-read", { source: "a", from: 1, to: 5 });
    event(id, 2, "source-read", { source: "b", from: 1, to: 5 });
    event(id, 3, "source-read", { source: "c", from: 1, to: 5 });
  }
  const mine = insightBreakdown(app, member.id, period, "yield:ingest:quiet");
  expect(mine.records.map(r => r.id)).toEqual(["mine"]);
  const reads = insightBreakdown(app, member.id, period, "yield:repeated");
  expect(reads.value).toBe(1);
  expect(reads.records[0].label).toContain("项目 A");
  expect(reads.records[0].value).toMatch(/新增材料精读\D*1/);
  const filtered = insightBreakdown(app, "owner", { ...period, space: "shared" }, "yield:repeated");
  expect(filtered.value).toBe(2);
  expect(filtered.records[0].value).toMatch(/新增材料精读\D*2/);
  removeMember(app, "shared", member.id);
  expect(insights(app, member.id, period, onlyYield).sections).toEqual([]);
  expect(() => insightBreakdown(app, member.id, period, "yield:repeated")).toThrow("没有这项统计的明细");
});

it.each([
  ["旧做法下概览和明细都不列后台任务", "legacy"],
  ["共用阶梯下概览和明细保留今日额度", "shared"],
] as const)("只有本人或成员发起的对话、排队和启动前取消的任务时，%s", (_, ladder) => {
  // 认领统计也会单独显示这一节，这里只比较阶梯开关。
  testLarkConfig(app).replyClaim = "legacy";
  app.config.firstLook.ladder = ladder;
  const member = createUser(app, { id: "member-b", name: "小林" });
  task("chat", "ask", "owner", "personal", "chat");
  task("member", "ask", member.id, "personal-member-b", "member");
  for (const status of ["queued", "cancelled"]) {
    run(app.db, "insert into runs(id,kind,status,created_at,user_id,space_id) values(?,'ingest',?,?,'owner','personal')", status, status, at);
  }
  const ids = insightsOverview(app, "owner", period).index.map(s => s.id);
  const { sections } = insights(app, "owner", period, onlyYield);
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
