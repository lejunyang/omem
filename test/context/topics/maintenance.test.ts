import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { proposalUsers } from "../../kernel/proposals/fixtures.ts";
import { removeMember } from "../../../src/core/users.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { getItem, upsertItem } from "../../../src/context/items/store.ts";
import { itemReader } from "../../../src/context/items/object.ts";
import { decideProposal } from "../../../src/kernel/proposals/service.ts";
import { defaultSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { signedIn } from "../../../src/context/topics/access.ts";
import { current, type Head } from "../../../src/context/topics/store.ts";
import { previewTopic } from "../../../src/context/topics/preview.ts";
import { proposeTopic } from "../../../src/context/topics/proposal.ts";
import type { Change, Definition } from "../../../src/context/topics/schema.ts";
import { discover, sweep, tick } from "../../../src/context/topics/maintenance/worker.ts";
import { points, previewWatch, watchOf, type Policy } from "../../../src/context/topics/maintenance/policy.ts";
import { offerWatch } from "../../../src/context/topics/maintenance/proposal.ts";
import { watchReport } from "../../../src/context/topics/maintenance/report.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const space = "team-a", begin = Date.parse("2025-04-01T12:00:00Z");
const by = (userId = "owner") => ({ userId, runId: null });
const view = (id = "owner") => signedIn(app, space, id);
const later = (minutes = 6) => vi.setSystemTime(Date.now() + minutes * 60_000);
const inDays = (n: number) => new Date(begin + n * 86_400_000).toISOString();
const columns = ["items.title", "items.status", "items.due"].map(field => ({ field }));
const base: Definition = { root: "items", name: "交接清单", question: "接下来谁要交接？", columns };
const onlyStatus: Policy = { fields: ["items.status"] };
const due = (days = 3): Policy => ({ fields: ["items.due"], review: { field: "items.due", days, onlyOpenItem: true } });
const item = (title = "核对退货", days = 2) => upsertItem(app, undefined, { title, spaceId: space, dueAt: inDays(days) }, "user");
const decide = (p: { kind: string; id: string; version: string }, user = "owner") =>
  decideProposal(app, by(user), { kind: p.kind, id: p.id }, { action: "adopt", version: p.version });

async function save(draft: Definition, head?: Head, actor = "owner") {
  const c: Change = { space, scope: "personal", draft, topic: head?.id, base: head?.revision };
  const ctx = view(actor);
  const { plan } = await previewTopic(ctx, c);
  const saved = await decide(await proposeTopic(ctx, { ...c, seal: plan.seal }, null), actor);
  return current(ctx, saved.resultRefs[0].slice(6).split("@")[0]);
}
async function subscribe(head: Head, settings: Policy | null, actor = "owner") {
  const ctx = view(actor);
  const input = { space, topic: head.id, revision: head.revision, settings, base: (await watchOf(ctx, head.id)).watch?.version };
  const preview = await previewWatch(ctx, input);
  expect(preview.costs).toEqual({ models: 0, messages: 0, businessWrites: 0 });
  const p = await offerWatch(ctx, { ...input, seal: preview.seal }, null);
  return decide(p, actor);
}
const slots = async (head: Head) => points(view(), (await watchOf(view(), head.id)).watch!.id);
const report = async (head: Head) => {
  const value = await watchReport(view(), head.id);
  if (!value.enabled || value.blocked) throw new Error("测试订阅未开启");
  return value;
};

beforeEach(async () => {
  app = await testApp();
  await proposalUsers(app);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(begin);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); syncModules({}); app.db.close(); });

it("保存专题不会启动维护。相同读者的重叠查询读一次，未到条件不唤醒。到期复查合并，关掉一个订阅不影响另一个", async () => {
  const a = await item(), first = await save(base);
  const other = await save({ ...base, name: "未结束的交接", where: [{ field: "items.status", op: "in", value: ["open", "waiting"] }] });
  expect(defaultSchedule("topic-checks")?.enabled).toBe(true);
  expect(await tick(app)).toMatchObject({ watches: 0, reads: 0, modelCalls: 0 });
  await subscribe(first, due(3)); await subscribe(other, due(4));
  const counts = async () => one(app.db, "select (select count(*) from runs) as jobs,(select count(*) from asks) as asks,(select count(*) from notifications) as sent");
  const before = await counts();
  const r = await tick(app);
  expect(r).toMatchObject({ watches: 2, reads: 1, reused: 1, notices: 0, failed: 0 });
  expect(await tick(app)).toMatchObject({ watches: 0, reads: 0 });
  const x = (await report(first)).review, y = (await report(other)).review;
  expect(x).toHaveLength(1);
  expect(y).toHaveLength(1);
  expect(x[0].key).toBe(y[0].key);
  expect(new Set(x[0].topics)).toEqual(new Set([first.id, other.id]));
  later();
  expect(await tick(app)).toMatchObject({ observed: 0, committed: 0, notifications: 0, modelCalls: 0, unchanged: 2 });
  expect(await counts()).toEqual(before);
  await subscribe(first, null);
  expect((await report(other)).review[0].topics).toEqual([other.id]);
  await upsertItem(app, a.id, { status: "done" }, "user");
  expect((await report(other)).review).toEqual([]);
  later();
  await tick(app);
  expect((await slots(other))[0].due_key).toBeNull();
  expect((await getItem(app, a.id)).status).toBe("done");
});

it("只改标题不产生状态变化。发现新修订后中断，原凭据再变，恢复处理最新一次。改展示名不重启订阅，改语义则暂停", async () => {
  const a = await item(), head = await save(base);
  await subscribe(head, onlyStatus); await tick(app);
  await upsertItem(app, a.id, { title: "对账资料" }, "user");
  later();
  expect(await tick(app)).toMatchObject({ committed: 1, notices: 0 });
  expect((await report(head)).changes).toEqual([]);
  await upsertItem(app, a.id, { status: "waiting" }, "user");
  later();
  expect(await discover(app)).toMatchObject({ observed: 1, committed: 0 });
  const [slot] = await slots(head);
  expect(slot.seen).not.toBe(slot.done);
  expect((await report(head)).queued).toBe(1);
  await upsertItem(app, a.id, { status: "done" }, "user");
  expect(await tick(app)).toMatchObject({ retried: 1, committed: 1, notices: 1 });
  expect((await slots(head))[0].done).not.toBe(slot.seen);
  expect((await report(head)).changes).toMatchObject([{ title: "对账资料", fields: ["事项状态"] }]);
  const at = (await report(head)).changes[0].at;
  later();
  await upsertItem(app, a.id, { title: "已收齐对账资料" }, "user");
  expect((await tick(app)).notices).toBe(0);
  expect((await report(head)).changes).toMatchObject([{ title: "已收齐对账资料", fields: ["事项状态"], at }]);
  const renamed = await save({ ...base, name: "看交接进度" }, head);
  expect((await watchReport(view(), renamed.id)).enabled).toBe(true);
  const revised = await save({ ...base, columns: [...columns, { field: "items.owner" }] }, renamed);
  expect(await watchReport(view(), revised.id)).toMatchObject({ enabled: false, reason: expect.stringContaining("定义") });
  expect((await tick(app)).watches).toBe(0);
});

it("一次读取失败保留成功版本，先核对失败项。未完成的观察在取消订阅、关模块和失权后不能生效", async () => {
  const a = await item(), head = await save(base);
  await subscribe(head, due());
  await tick(app);
  const [first] = await slots(head);
  later();
  const fault = vi.spyOn(itemReader, "read").mockRejectedValueOnce(new Error("temporary"));
  expect(await tick(app)).toMatchObject({ failed: 1, committed: 0 });
  fault.mockRestore();
  expect((await slots(head))[0]).toMatchObject({ done: first.done, issue: "read", attempts: 1 });
  expect((await report(head)).review).toEqual([]);
  later();
  expect(await tick(app)).toMatchObject({ retried: 1, failed: 0 });
  expect((await report(head)).review).toHaveLength(1);
  later();
  await upsertItem(app, a.id, { dueAt: inDays(9) }, "user");
  await discover(app);
  syncModules({ modules: { disabled: ["topics"] } });
  expect((await tick(app)).watches).toBe(0);
  syncModules({});
  await subscribe(head, null);
  expect((await tick(app)).committed).toBe(0);
  expect(await slots(head)).toHaveLength(0);
  const privateTopic = await save(base, undefined, "author");
  await subscribe(privateTopic, onlyStatus, "author");
  await removeMember(app, space, "author");
  expect(await tick(app)).toMatchObject({ stopped: 1 });
  await expect(watchReport(view("author"), privateTopic.id)).rejects.toMatchObject({ status: 403 });
});

it("分页只前进已记下的范围，补上新对象。停止期间到期的提醒不会补发。不同用户不复用读结果", async () => {
  for (let i = 0; i < 14; i++) await item("核对 " + i, 1);
  const head = await save(base);
  await subscribe(head, due());
  expect((await tick(app)).committed).toBe(12);
  expect((await report(head)).continued).toBe(true);
  expect((await tick(app)).committed).toBe(2);
  expect((await report(head)).queued).toBe(0);
  await item("后来新进", 4);
  later();
  expect((await tick(app)).notices).toBe(1);
  expect((await report(head)).changes).toMatchObject([{ reason: "新增记录" }]);
  await subscribe(head, null);
  later(2 * 24 * 60);
  await subscribe(head, due(1)); await sweep(app);
  expect((await report(head)).queued).toBe(0);
  expect((await report(head)).review).toEqual([]);
  const another = await save(base, undefined, "author");
  await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'items.view','space',?,'allow',?,'owner')", "author", space, new Date().toISOString());
  await subscribe(another, onlyStatus, "author");
  later();
  const stats = await tick(app);
  expect(stats.reads).toBeGreaterThan(12);
  expect(stats.reused).toBe(0);
  expect(JSON.stringify(await all(app.db, "select * from topic_checks"))).not.toContain("后来新进");
});

it("保修只核对临期且维修未结束的那件。另一台同型号物品不建任务，权限或到期时间变动后不显示旧提示", async () => {
  const { examples } = await import("../../../src/context/topics/schema.ts");
  const { previewFacts } = await import("../../../src/context/topics/records/change.ts");
  const { proposeFacts } = await import("../../../src/context/topics/records/proposal.ts");
  const { upsertSource, deleteSource } = await import("../../../src/context/sources/store.ts");
  const head = await save(examples.warranty);
  const repair = await item("更换镜头");
  const sources: string[] = [];
  for (const id of ["M-001", "M-002"]) {
    const doc = await upsertSource(app, { spaceId: space, kind: "note", uri: "note:" + id, title: "维修凭据", text: [id, "投影仪", "2025-04-02", repair.title].join("\n") });
    sources.push(doc.id);
    const entry = (field: string, n: number, quote: string, target?: string) => ({ field, source: { ref: `src:${doc.id}#L${n}`, quote, target } });
    const c = { space, topic: head.id, revision: head.revision, from: "2025-01-01",
      changes: [entry("serial", 1, id), entry("model", 2, "投影仪"), entry("through", 3, "2025-04-02"),
        ...(id === "M-001" ? [entry("repair", 4, repair.title, "item:" + repair.id)] : [])] };
    const preview = await previewFacts(view(), c);
    await decide(await proposeFacts(view(), { ...c, seal: preview.seal }, null));
  }
  await subscribe(head, { fields: ["records.through"], review: { field: "records.through", days: 3, onlyOpenItem: true } });
  expect(await tick(app)).toMatchObject({ watches: 1, committed: 2, failed: 0 });
  expect((await report(head)).review).toMatchObject([{ ref: "item:" + repair.id, title: "M-001", date: "2025-04-02" }]);
  expect((await all(app.db, "select id from items"))).toHaveLength(1);
  await deleteSource(app, sources[0]);
  expect((await report(head)).review).toEqual([]);
  later(); await tick(app);
  expect(await slots(head)).toHaveLength(1);
});

it("新订阅要本人确认。只启用局部范围，关掉来源时不拿旧值，原范围修订变化后不能恢复旧提议", async () => {
  const a = await item("核对甲"), b = await item("核对乙");
  const head = await save(base);
  const settings = { ...due(), refs: ["item:" + a.id] };
  const input = { space, topic: head.id, revision: head.revision, settings };
  const ready = await previewWatch(view(), input);
  expect(ready.count).toBe(1);
  expect(JSON.stringify(ready)).not.toContain(b.title);
  const p = await offerWatch(view(), { ...input, seal: ready.seal }, null);
  await expect(decide(p, "manager")).rejects.toMatchObject({ status: 404 });
  expect((await tick(app)).watches).toBe(0);
  await decide(p);
  await tick(app);
  expect((await report(head)).review).toHaveLength(1);
  const before = await watchOf(view(), head.id);
  const old = { ...input, base: before.watch!.version, settings: onlyStatus };
  const peek = await previewWatch(view(), old);
  const stale = await offerWatch(view(), { ...old, seal: peek.seal }, null);
  syncModules({ context: { disabled: ["items"] } });
  const hidden = await watchReport(view(), head.id);
  expect(hidden).toMatchObject({ enabled: true, blocked: true, version: before.watch!.version, changes: [], review: [] });
  expect(hidden).not.toHaveProperty("settings");
  later();
  expect(await tick(app)).toMatchObject({ failed: 1, committed: 0 });
  await subscribe(head, null);
  syncModules({});
  await expect(decide(stale)).rejects.toMatchObject({ status: 409 });
  await expect(watchReport({ ...view(), private: false }, head.id)).rejects.toMatchObject({ status: 403 });
});
