import { afterEach, describe, expect, it, vi } from "vitest";
import { scheduleIngest, scheduleMemoryReview, scheduleNoteReview } from "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, createRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import type { App } from "../../../../src/core/app.ts";
import { one, run } from "../../../../src/core/db.ts";
import { withTrigger } from "../../../../src/kernel/runs/run-trigger.ts";
import { addSourceNote } from "../../../../src/context/sources/intake/attention.ts";
import { appendToSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { testApp } from "../../../helpers.ts";

const apps: App[] = [];
const setup = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(() => { vi.restoreAllMocks(); apps.splice(0).forEach((app) => app.db.close()); });

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const hourly = <T>(id: string, fn: () => T) => withTrigger({ via: "schedule", source: { kind: "schedule", id, name: id } }, fn);
let seq = 0;
async function memory(app: App, at = new Date().toISOString(), space = "personal") {
  const id = `m_gate${++seq}`;
  await run(app.db, "insert into memories(id, space_id, kind, subject, content, created_by, created_at, updated_at) values(?,?,?,?,?,?,?,?)", id, space, "fact", "", `项目 A 的第 ${seq} 条约定`, "agent", at, at);
  return id;
}
const dueOf = async (app: App, id: string) => Date.parse((await one<{ not_before: string }>(app.db, "select not_before from runs where id = ?", id))!.not_before) - Date.now();

describe("hourly reviews wait for a batch", () => {
  it("memory review: a few new memories wait until there are enough or the space waited long enough; run now does not wait", async () => {
    const app = await setup();
    for (let i = 0; i < 3; i++) await memory(app);
    expect(await hourly("memory-review", () => scheduleMemoryReview(app))).toEqual([]);
    // “Run now” on the settings page: no schedule behind it.
    const now = await scheduleMemoryReview(app);
    expect(now.map((r) => r.spaceId)).toEqual(["personal"]);
    await run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", new Date().toISOString(), now[0].id);
    // Just reviewed: a few more wait for the batch…
    expect(await hourly("memory-review", () => scheduleMemoryReview(app))).toEqual([]);
    for (let i = 0; i < 7; i++) await memory(app);
    expect(await hourly("memory-review", () => scheduleMemoryReview(app))).toHaveLength(1);
  });

  it("memory review: never reviewed, the oldest waiting memory counts; a day later it goes ahead with what there is", async () => {
    const app = await setup();
    await memory(app, ago(2 * 3600_000));
    expect(await hourly("memory-review", () => scheduleMemoryReview(app))).toEqual([]);
    await run(app.db, "update memories set created_at = ?", ago(25 * 3600_000));
    expect((await hourly("memory-review", () => scheduleMemoryReview(app))).map((r) => r.title)).toEqual(["复核新记忆（1）"]);
  });

  it("note review: same gate, its own settings", async () => {
    const app = await setup();
    const s = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "note:gate", title: "项目 A 约定", text: "一\n二\n三\n四" });
    for (let i = 1; i <= 3; i++) await addSourceNote(app, { sourceId: s.id, kind: "wrong", note: "以更新的为准", by: "agent", lineStart: i });
    expect(await hourly("note-review", () => scheduleNoteReview(app))).toEqual([]);
    app.config.notes.review.minBatch = 3;
    expect(await hourly("note-review", () => scheduleNoteReview(app))).toHaveLength(1);
    await run(app.db, "update runs set status = 'done', finished_at = ? where kind = 'note-review'", ago(30 * 3600_000));
    app.config.notes.review.minBatch = 10;
    await addSourceNote(app, { sourceId: s.id, kind: "wrong", note: "也过时了", by: "agent", lineStart: 4 });
    // Last review was 30 hours ago: what waits goes now.
    expect(await hourly("note-review", () => scheduleNoteReview(app))).toHaveLength(1);
  });
});

describe("a few chat lines wait to be read with what follows", () => {
  const chat = { spaceId: "personal", kind: "chat" as const, uri: "chat:gate", title: "项目 A 群" };

  it("a short line waits 30 minutes, more lines join without hurrying it, 300 lines bring it forward", async () => {
    const app = await setup();
    const capture = { origin: "飞书群新消息" };
    const a = await appendToSource(app, { ...chat, lines: ["小王：好的"] });
    const r = (await scheduleIngest(app, "personal", [a.id], "", capture))!;
    expect(await dueOf(app, r.id)).toBeGreaterThan(29 * 60_000);
    await appendToSource(app, { ...chat, lines: ["小李：收到"] });
    expect((await scheduleIngest(app, "personal", [a.id], "", capture))!.id).toBe(r.id);
    expect(await dueOf(app, r.id)).toBeGreaterThan(29 * 60_000);
    await appendToSource(app, { ...chat, lines: Array.from({ length: 298 }, (_, i) => `小王：第 ${i} 条`) });
    expect((await scheduleIngest(app, "personal", [a.id], "", capture))!.id).toBe(r.id);
    expect(await dueOf(app, r.id)).toBeLessThanOrEqual(30_000);
    expect((await one<{ input: string }>(app.db, "select input from runs where id = ?", r.id))!.input).toContain(`"${a.id}":1`);
  });

  it("a long message, a document in the batch or a rule's capture does not wait", async () => {
    const app = await setup();
    const long = await appendToSource(app, { ...chat, uri: "chat:long", lines: [`小王：${"退款口径按已发货的行算。".repeat(2500)}`] });
    expect(await dueOf(app, (await scheduleIngest(app, "personal", [long.id], "", { origin: "飞书群新消息" }))!.id)).toBeLessThanOrEqual(30_000);

    // That run is under way; a short line after it waits on its own again.
    await run(app.db, "update runs set status = 'running' where kind = 'ingest'");
    const short = await appendToSource(app, { ...chat, uri: "chat:short", lines: ["小林：好"] });
    const waiting = (await scheduleIngest(app, "personal", [short.id], "", { origin: "飞书新消息" }))!;
    expect(await dueOf(app, waiting.id)).toBeGreaterThan(29 * 60_000);
    const doc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "doc:gate", title: "退款方案", text: "按行退" });
    expect((await scheduleIngest(app, "personal", [doc.id], "飞书新消息"))!.id).toBe(waiting.id);
    expect(await dueOf(app, waiting.id)).toBeLessThanOrEqual(30_000);

    const ruled = await appendToSource(app, { ...chat, uri: "chat:rule", lines: ["小王：在吗"] });
    expect(await dueOf(app, (await scheduleIngest(app, "personal", [ruled.id], "规则：优先采集的群", { soon: true }))!.id)).toBeLessThanOrEqual(30_000);
  });
});

describe("the nightly dream waits for enough new", () => {
  const fake = { text: "整理完了", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  const dream = async (app: App, scheduled: boolean) => {
    const r = scheduled ? await withTrigger({ via: "schedule", source: { kind: "schedule", id: "dream", name: "做梦" } }, () => createRun(app, { userId: "owner", kind: "dream", spaceId: "personal", title: "整理" })) : await createRun(app, { userId: "owner", kind: "dream", spaceId: "personal", title: "整理" });
    return __testHandlers.get("dream")!({ app, run: r, signal: new AbortController().signal, event: vi.fn(), output: vi.fn() });
  };
  const dreamAt = async (app: App) => (await one<{ value: string }>(app.db, "select value from kv where key = 'dream_at'"))?.value;
  const cursor = async (app: App) => (await one<{ value: string }>(app.db, "select value from kv where key = 'dream_stock_cursor'"))?.value;

  it("nothing new: neither the older memories nor a run move it, and the walk stays put", async () => {
    const app = await setup();
    const since = ago(3600_000);
    await run(app.db, "insert into kv(key,value) values('dream_at', ?)", since);
    // Two old memories alike: the walk would find them, but they are no reason on their own.
    for (let i = 0; i < 2; i++) await memory(app, ago(30 * 86400_000));
    await run(app.db, "update memories set content = '项目 A 超时先查连接池', updated_at = ?", ago(30 * 86400_000));
    const role = vi.spyOn(runner, "runRole").mockResolvedValue(fake);
    expect(await dream(app, false)).toMatchObject({ quiet: true });
    expect(role).not.toHaveBeenCalled();
    expect(await dreamAt(app)).toBe(since);
    expect(await cursor(app)).toBeUndefined();
  });

  it("the nightly firing leaves a little for later nights, by hand it looks now; after the longest wait the night looks too", async () => {
    const app = await setup();
    const since = ago(3600_000);
    await run(app.db, "insert into kv(key,value) values('dream_at', ?)", since);
    for (let i = 0; i < 3; i++) await memory(app);
    const role = vi.spyOn(runner, "runRole").mockResolvedValue(fake);
    expect(await dream(app, true)).toMatchObject({ quiet: true });
    expect(role).not.toHaveBeenCalled();
    expect(await dreamAt(app)).toBe(since);
    // Eight days since the last real one: the night goes ahead with the little there is.
    await run(app.db, "update kv set value = ? where key = 'dream_at'", ago(8 * 86400_000));
    await dream(app, true);
    expect(role).toHaveBeenCalledOnce();
    expect(Date.parse((await dreamAt(app))!)).toBeGreaterThan(Date.now() - 60_000);
    // By hand: no waiting.
    await memory(app);
    await dream(app, false);
    expect(role).toHaveBeenCalledTimes(2);
  });

  it("enough changed memories wake the nightly firing", async () => {
    const app = await setup();
    await run(app.db, "insert into kv(key,value) values('dream_at', ?)", ago(3600_000));
    for (let i = 0; i < 10; i++) await memory(app);
    const role = vi.spyOn(runner, "runRole").mockResolvedValue(fake);
    await dream(app, true);
    expect(role).toHaveBeenCalledOnce();
  });
});
