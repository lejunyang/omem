import { seqFilter, seqMap } from "../../../../src/core/seq.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { foldQueuedIngest, INGEST_BATCH, scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as passive from "../../../../src/context/memory/passive.ts";
import { ingestJudges } from "../../../../src/context/sources/intake/archive.ts";
import { runSpaceLimit } from "../../../../src/kernel/identity/run-subjects.ts";
import { __testHandlers, cancelRun, createRun, getRun, listRuns, runUser } from "../../../../src/kernel/agent/run/runs.ts";
import { addMember, createUser, removeMember } from "../../../../src/core/users.ts";
import { run, one } from "../../../../src/core/db.ts";
import { createSpace, relateSpaces } from "../../../../src/core/spaces.ts";
import { appendToSource, getSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { persistChatMessages } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { testApp } from "../../../helpers.ts";
import { openBatch } from "./results/opened.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const setup = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(() => { vi.restoreAllMocks(); apps.splice(0).forEach(app => app.db.close()); });

const notes = (app: Awaited<ReturnType<typeof testApp>>, space: string, n: number, from = 0) =>
  seqMap(Array.from({ length: n }), async (_, i) => (await upsertSource(app, { spaceId: space, kind: "note", uri: `note:${space}:${from + i}`, title: "材料", text: `内容 ${from + i}` })).id);
const queued = async (app: Awaited<ReturnType<typeof testApp>>, space = "personal") => (await listRuns(app, { kind: "ingest", status: "queued" })).filter(r => r.spaceId === space);
/** The run starts as the queue would start it, with an Agent that only says what it read. */
async function start(app: Awaited<ReturnType<typeof testApp>>, id: string) {
  const read: string[] = [];
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    read.push(...[...input.task.matchAll(/材料 (s\w+)：/g)].map(m => m[1]));
    await openBatch(app, input.runId!);
    return { text: "没有要改的", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  await run(app.db, "update runs set status = 'running' where id = ?", id);
  await __testHandlers.get("ingest")!({ app, run: await getRun(app, id), signal: new AbortController().signal, event() {}, output() {} } as never);
  await run(app.db, "update runs set status = 'done' where id = ?", id);
  vi.restoreAllMocks();
  return read;
}

describe("ingest batching", () => {
  it("merges duplicate sources and preserves the earliest appended line without extending the wait", async () => {
    const app = await setup();
    const input = { spaceId: "personal", kind: "chat" as const, uri: "chat:a", title: "项目 A" };
    await upsertSource(app, { ...input, text: "已有记录" });
    const a = await appendToSource(app, { ...input, lines: ["第一条新记录"] });
    const first = (await scheduleIngest(app, "personal", [a.id], "新增聊天"))!;
    const due = (await one<{ not_before: string }>(app.db, "select not_before from runs where id=?", first.id))!.not_before;
    await appendToSource(app, { ...input, lines: ["第二条新记录"] });
    const second = (await scheduleIngest(app, "personal", [a.id, a.id], "新增聊天"))!;
    expect(second.id).toBe(first.id);
    expect(second.input.sourceIds).toEqual([a.id]);
    expect(second.input.sourceStarts).toEqual({ [a.id]: 2 });
    expect((await one<{ not_before: string }>(app.db, "select not_before from runs where id=?", first.id))!.not_before).toBe(due);
  });

  it("reads a chat's lines once when two capture paths ask for the same messages", async () => {
    const app = await setup();
    const input = { spaceId: "personal", kind: "chat" as const, uri: "chat:b", title: "项目 B" };
    const a = await appendToSource(app, { ...input, lines: ["小王：@你 退款口径是什么"] });
    // The poll asks first; the bot's own request for the same message comes while that run waits.
    const first = (await scheduleIngest(app, "personal", [a.id], "飞书新消息、日程或妙记"))!;
    expect((await scheduleIngest(app, "personal", [a.id], "飞书群新消息"))!.id).toBe(first.id);
    expect(await listRuns(app, { kind: "ingest" })).toHaveLength(1);
    // The run starts reading: what is in the chat now is its to read.
    await run(app.db, "update runs set status = 'running' where id = ?", first.id);
    await run(app.db, "insert into kv(key, value) values(?, ?)", `ingest_to:${a.id}`, "1");
    // The other path asks again for the same message: nothing new, no second run.
    expect(await scheduleIngest(app, "personal", [a.id], "飞书群新消息")).toBeNull();
    expect(await listRuns(app, { kind: "ingest" })).toHaveLength(1);
    // Two more messages, the request for the first of them arriving late: the next run starts after
    // what was read, not at the last append.
    await appendToSource(app, { ...input, lines: ["小李：我看看"] });
    await appendToSource(app, { ...input, lines: ["小李：按已发货行算"] });
    const next = (await scheduleIngest(app, "personal", [a.id], "飞书群新消息"))!;
    expect(next.id).not.toBe(first.id);
    expect(next.input.sourceStarts).toEqual({ [a.id]: 2 });
  });

  it("keeps one waiting run however much comes, isolates spaces, and leaves running/cancelled inputs intact", async () => {
    const app = await setup();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    const ids = await seqMap(Array.from({ length: 85 }), async (_, i) => (await upsertSource(app, { spaceId: "personal", kind: "note", uri: `note:${i}`, title: "材料", text: `内容 ${i}` })).id);
    for (const id of ids) await scheduleIngest(app, "personal", [id], "历史材料");
    const batches = await listRuns(app, { kind: "ingest" });
    expect(batches.map(r => (r.input.sourceIds as string[]).length)).toEqual([85]);
    expect(batches[0].title).toBe("整理新材料（85）");
    expect(new Set(batches.map(r => r.lane))).toEqual(new Set(["ingest:personal"]));
    const old = (await scheduleIngest(app, "personal", [ids[0]], "历史材料"))!;
    await run(app.db, "update runs set status='running' where id=?", old.id);
    const next = (await scheduleIngest(app, "personal", [ids[0]], "历史材料"))!;
    expect(next.id).not.toBe(old.id);
    expect((await getRun(app, old.id)).input).toEqual(old.input);
    await cancelRun(app, next.id);
    expect((await scheduleIngest(app, "personal", [ids[0]], "历史材料"))!.id).not.toBe(next.id);
    expect((await scheduleIngest(app, "personal", [ids[0]], "飞书群附件"))!.id).not.toBe(old.id);
    const other = await upsertSource(app, { spaceId: "project-a", kind: "note", uri: "other", title: "材料", text: "另一个空间" });
    expect((await scheduleIngest(app, "personal", [other.id], "历史材料"))!.spaceId).toBe("project-a");
  });
  it("keeps one waiting run per space however the material came, and says which is from where", async () => {
    const app = await setup();
    const note = async (uri: string) => (await upsertSource(app, { spaceId: "personal", kind: "note", uri, title: "材料", text: `内容 ${uri}` })).id;
    const [a, b, c, d] = await seqMap(["n:a", "n:b", "n:c", "n:d"], note);
    const first = (await scheduleIngest(app, "personal", [a], "飞书群新消息"))!;
    expect(first.input.note).toBe("飞书群新消息");
    // Same wording: nothing to tell apart yet.
    expect((await scheduleIngest(app, "personal", [b], "飞书群新消息"))!.input.sourceNotes).toBeUndefined();
    // Another capture path, an attachment, something with no note: the same run.
    expect((await scheduleIngest(app, "personal", [c], "会议记录"))!.id).toBe(first.id);
    const merged = (await scheduleIngest(app, "personal", [d]))!;
    expect(merged.id).toBe(first.id);
    expect(await listRuns(app, { kind: "ingest" })).toHaveLength(1);
    expect(merged.input.sourceIds).toEqual([a, b, c, d]);
    expect(merged.input.note).toBe("");
    expect(merged.input.sourceNotes).toEqual({ [a]: "飞书群新消息", [b]: "飞书群新消息", [c]: "会议记录" });
    // The same source asked for again under another wording keeps what it had.
    expect((await scheduleIngest(app, "personal", [a], "飞书新消息、日程或妙记"))!.input.sourceNotes).toEqual(merged.input.sourceNotes);
  });
  it("a Feishu chat is read from its new lines on, not from the top on every message", async () => {
    const app = await setup();
    const msg = (id: string, text: string) => ({ message_id: id, chat_id: "oc_a", msg_type: "text", content: text, create_time: "2026-11-01 10:00", sender: { id: "ou_w", name: "小王", sender_type: "user" } });
    const save = async (...m: ReturnType<typeof msg>[]) => (await persistChatMessages(app, { chatId: "oc_a", spaceId: "personal", name: "项目 A 群", messages: m })).id!;
    // Three messages arrive one by one before anything asks for the chat to be digested.
    const id = await save(msg("om_1", "退款口径按已发货的行算，未发货的整单退，运费单独一行。"));
    await save(msg("om_2", "好的"));
    await save(msg("om_3", "收到"));
    expect((await getSource(app, id)).meta.appendedFrom).toBe(1);
    const first = (await scheduleIngest(app, "personal", [id], "飞书群新消息"))!;
    expect(first.input.sourceStarts).toEqual({ [id]: 1 });
    // The run starts: these three lines are its to read. The other capture path replays them: nothing new.
    await run(app.db, "update runs set status = 'done' where id = ?", first.id);
    await run(app.db, "insert into kv(key, value) values(?, ?)", `ingest_to:${id}`, "3");
    await save(msg("om_2", "好的"));
    expect(await scheduleIngest(app, "personal", [id], "飞书新消息、日程或妙记")).toBeNull();
    // Two more: the next run begins at the first of them.
    await save(msg("om_4", "那历史订单呢？"));
    await save(msg("om_5", "历史订单不动。"));
    expect((await getSource(app, id)).meta.appendedFrom).toBe(4);
    expect((await scheduleIngest(app, "personal", [id], "飞书新消息、日程或妙记"))!.input.sourceStarts).toEqual({ [id]: 4 });
  });

  it("自动整理按团队空间登记的主人排队，换人后旧批次和对比都不能继续", async () => {
    const app = await setup();
    const space = "team";
    await createSpace(app, { id: space, name: "团队" });
    await createUser(app, { id: "manager", name: "成员" });
    await addMember(app, space, "manager", "manager");
    app.config.memory.compare = [{ profile: "compare" }];
    const ids = await notes(app, space, INGEST_BATCH + 3);
    const old = (await scheduleIngest(app, space, [ids[0]]))!;
    await run(app.db, "update spaces set owner_id=? where id=?", "manager", space);
    const current = (await scheduleIngest(app, space, ids.slice(1)))!;
    await createSpace(app, { id: "late", name: "后来加入" });
    await relateSpaces(app, space, "late", { origin: "owner" });
    await addMember(app, "late", "manager", "manager");
    expect(await runUser(app, current.id)).toBe("manager");
    expect((await getRun(app, old.id)).input.sourceIds).toEqual([ids[0]]);
    await expect(start(app, old.id)).rejects.toMatchObject({ status: 403 });
    expect(runner.runRole).not.toHaveBeenCalled();
    const lookups: Parameters<typeof passive.nearMemories>[1][] = [];
    vi.spyOn(passive, "nearMemories").mockImplementation(async (_, input) => { lookups.push(input); return []; });
    expect(await start(app, current.id)).toEqual(ids.slice(1, INGEST_BATCH + 1));
    expect(lookups[0]).toMatchObject({ userId: "manager", spaces: [space] });
    const [next] = await queued(app, space);
    const [shadow] = await listRuns(app, { kind: "ingest-shadow" });
    expect(await runUser(app, next.id)).toBe("manager");
    expect(await runSpaceLimit(app, next.id)).not.toContain("late");
    expect(await runUser(app, shadow.id)).toBe("manager");
    await run(app.db, "update spaces set owner_id=? where id=?", "owner", space);
    // The previous manager still has read permission on this project.
    await expect(start(app, next.id)).rejects.toMatchObject({ status: 403 });
    await expect(__testHandlers.get("ingest-shadow")!({ app, run: shadow, signal: new AbortController().signal, event() {}, output() {} }))
      .rejects.toMatchObject({ status: 403 });
    expect(runner.runRole).not.toHaveBeenCalled();
  });

  it("材料移走或账号失去权限时跳过，不能从本机账号补读", async () => {
    const app = await setup();
    const space = "team";
    await createSpace(app, { id: space, name: "团队" });
    await createUser(app, { id: "manager", name: "成员" });
    await run(app.db, "update spaces set owner_id=? where id=?", "manager", space);
    const [gone, kept] = await notes(app, space, 2);
    expect(await scheduleIngest(app, space, [gone])).toBeNull();
    await addMember(app, space, "manager", "reader");
    expect(await ingestJudges(app, space)).toBe(false);
    await addMember(app, space, "manager", "manager");
    expect(await ingestJudges(app, space)).toBe(true);
    const job = (await scheduleIngest(app, space, [gone, kept]))!;
    await run(app.db, "update sources set space_id='personal' where id=?", gone);
    expect(await start(app, job.id)).toEqual([kept]);
    const [more] = await notes(app, space, 1, 2);
    const revoked = (await scheduleIngest(app, space, [more]))!;
    await removeMember(app, space, "manager");
    await expect(start(app, revoked.id)).rejects.toMatchObject({ status: 403 });
    expect(runner.runRole).not.toHaveBeenCalled();
  });

  it("重启合批保留两次排队都能读的范围，对比不再带出已转移的材料", async () => {
    const app = await setup();
    const space = "personal";
    app.config.memory.compare = [{ profile: "compare" }];
    const [a, b] = await notes(app, space, 2);
    await createSpace(app, { id: "team", name: "团队" });
    const first = (await scheduleIngest(app, space, [a]))!;
    await createRun(app, { kind: "ingest", userId: "owner", title: "受限批次", spaceId: space, input: { sourceIds: [b], spaces: [space] } });
    await foldQueuedIngest(app);
    expect(await runSpaceLimit(app, first.id)).toEqual([space]);
    expect(await start(app, first.id)).toEqual([a, b]);
    const [shadow] = await listRuns(app, { kind: "ingest-shadow" });
    await run(app.db, "update sources set space_id='team' where id=?", b);
    await expect(__testHandlers.get("ingest-shadow")!({ app, run: shadow, signal: new AbortController().signal, event() {}, output() {} }))
      .rejects.toMatchObject({ status: 403 });
  });

  it("同一项目两个人的整理各自拆批、重启合并，对比任务跟随实际用户", async () => {
    const app = await setup();
    const spaceId = "project";
    await createSpace(app, { id: spaceId, name: "项目 A" });
    await createUser(app, { id: "editor", name: "编辑成员" });
    await addMember(app, spaceId, "editor", "editor");
    app.config.memory.compare = [{ profile: "compare" }];
    const ids = await notes(app, spaceId, INGEST_BATCH + 4);
    const batch = (sourceIds: string[]) => createRun(app, { kind: "ingest", userId: "editor", spaceId,
      lane: `ingest:${spaceId}`, title: "整理新材料", input: { sourceIds } });
    const first = await batch(ids.slice(0, -3));
    // A legacy run for the shared space may still have a null user.
    const shared = await createRun(app, { userId: "owner", kind: "ingest", spaceId, title: "整理新材料", input: { sourceIds: ids.slice(-1) } });
    await start(app, first.id);
    expect((await getRun(app, shared.id)).input.sourceIds).toEqual(ids.slice(-1));
    const [rest] = await seqFilter(await queued(app, spaceId), async r => await runUser(app, r.id) === "editor");
    expect(rest.input.sourceIds).toEqual(ids.slice(INGEST_BATCH, -3));
    const [shadow] = await listRuns(app, { kind: "ingest-shadow" });
    expect(shadow.parentId).toBe(first.id);
    expect(await runUser(app, shadow.id)).toBe("editor");
    const late = await batch(ids.slice(-3, -1));
    await foldQueuedIngest(app);
    expect((await getRun(app, rest.id)).input.sourceIds).toEqual(ids.slice(INGEST_BATCH, -1));
    expect((await getRun(app, late.id)).output.mergedInto).toBe(rest.id);
    expect((await getRun(app, shared.id)).input.sourceIds).toEqual(ids.slice(-1));
    await removeMember(app, spaceId, "editor");
    await expect(start(app, rest.id)).rejects.toMatchObject({ status: 403 });
    await expect(__testHandlers.get("ingest-shadow")!({ app, run: shadow, signal: new AbortController().signal, event() {}, output() {} }))
      .rejects.toMatchObject({ status: 403 });
  });

  it("a busy space has one waiting run: it takes a batch when it starts and leaves the rest to the next, nothing dropped", async () => {
    const app = await setup();
    const ids = await notes(app, "personal", 100);
    for (const id of ids) await scheduleIngest(app, "personal", [id], "飞书新消息");
    const [waiting] = await queued(app);
    expect(await queued(app)).toHaveLength(1);
    expect(waiting.title).toBe("整理新材料（100）");
    // It starts: it reads the first batch; the rest waits in one run of its own.
    const read = await start(app, waiting.id);
    expect(read).toEqual(ids.slice(0, INGEST_BATCH));
    expect(await getRun(app, waiting.id)).toMatchObject({ title: `整理新材料（${INGEST_BATCH}）`, input: { sourceIds: ids.slice(0, INGEST_BATCH) } });
    const [next] = await queued(app);
    expect(await queued(app)).toHaveLength(1);
    expect(next.input.sourceIds).toEqual(ids.slice(INGEST_BATCH));
    expect(next.title).toBe(`整理新材料（${100 - INGEST_BATCH}）`);
    // More while that one waits: still the one run, after what was left over.
    const more = await notes(app, "personal", 5, 100);
    for (const id of more) expect((await scheduleIngest(app, "personal", [id], "飞书群新消息"))!.id).toBe(next.id);
    expect(await queued(app)).toHaveLength(1);
    expect((await getRun(app, next.id)).input.sourceIds).toEqual([...ids.slice(INGEST_BATCH), ...more]);
    expect((await getRun(app, next.id)).input.sourceNotes).toMatchObject({ [ids[INGEST_BATCH]]: "飞书新消息", [more[0]]: "飞书群新消息" });
    // Each start takes a batch until nothing is left; every source is read once.
    const seen = [...read];
    for (let r = (await queued(app))[0]; r; r = (await queued(app))[0]) seen.push(...await start(app, r.id));
    expect(seen).toEqual([...ids, ...more]);
  });

  it("material that comes while a batch runs goes to the run waiting with its leftovers, not to a second one", async () => {
    const app = await setup();
    const ids = await notes(app, "personal", INGEST_BATCH + 3);
    await scheduleIngest(app, "personal", ids, "历史材料");
    const first = (await queued(app))[0];
    // Something came between its claim and its start: a run already waits.
    await run(app.db, "update runs set status = 'running' where id = ?", first.id);
    const late = await notes(app, "personal", 1, 500);
    const waiting = (await scheduleIngest(app, "personal", late))!;
    await run(app.db, "update runs set status = 'queued' where id = ?", first.id);
    await start(app, first.id);
    expect((await queued(app)).map(r => r.id)).toEqual([waiting.id]);
    // The leftovers come first, then what came later.
    expect((await getRun(app, waiting.id)).input.sourceIds).toEqual([...ids.slice(INGEST_BATCH), ...late]);
  });

  it("after a restart, a space whose cut-off run went back to the queue beside a waiting one keeps one", async () => {
    const app = await setup();
    await createUser(app, { id: "ann", name: "小安" });
    const [a, b] = await notes(app, "personal", 2);
    const [c, d] = await notes(app, "personal-ann", 2);
    // Each space: the cut-off run (older) and the one that took what came while it ran.
    const cut = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", lane: "ingest:personal", title: "整理新材料（1）", input: { sourceIds: [a], sourceStarts: { [a]: 1 }, note: "飞书新消息", restarted: { at: "x", writes: 3 } } });
    const later = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal", lane: "ingest:personal", title: "整理新材料（1）", input: { sourceIds: [b], sourceStarts: { [b]: 1 }, note: "飞书群新消息" } });
    const annCut = await createRun(app, { kind: "ingest", spaceId: "personal-ann", lane: "ingest:personal-ann", userId: "ann", title: "整理新材料（1）", input: { sourceIds: [c], sourceStarts: { [c]: 1 }, note: "" } });
    await createRun(app, { kind: "ingest", spaceId: "personal-ann", lane: "ingest:personal-ann", userId: "ann", title: "整理新材料（1）", input: { sourceIds: [d], sourceStarts: { [d]: 1 }, note: "" } });
    await foldQueuedIngest(app);
    expect((await queued(app)).map(r => r.id)).toEqual([cut.id]);
    expect(await getRun(app, cut.id)).toMatchObject({ title: "整理新材料（2）", input: { sourceIds: [a, b], sourceNotes: { [a]: "飞书新消息", [b]: "飞书群新消息" }, restarted: { writes: 3 } } });
    expect(await getRun(app, later.id)).toMatchObject({ status: "cancelled", quiet: true, output: { mergedInto: cut.id } });
    // The member's space folds into the member's run, apart from the owner's.
    expect((await queued(app, "personal-ann")).map(r => r.id)).toEqual([annCut.id]);
    expect((await getRun(app, annCut.id)).input.sourceIds).toEqual([c, d]);
  });
});
