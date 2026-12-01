import { afterEach, describe, expect, it } from "vitest";
import { scheduleIngest } from "../src/agents/jobs.ts";
import { cancelRun, getRun, listRuns } from "../src/agents/runs.ts";
import { run, one } from "../src/core/db.ts";
import { createSpace } from "../src/core/spaces.ts";
import { appendToSource, getSource, upsertSource } from "../src/sources/store.ts";
import { persistChatMessages } from "../src/channels/lark-messages.ts";
import { testApp } from "./helpers.ts";

const apps: ReturnType<typeof testApp>[] = [];
const setup = () => { const app = testApp(); apps.push(app); return app; };
afterEach(() => apps.splice(0).forEach(app => app.db.close()));

describe("ingest batching", () => {
  it("merges duplicate sources and preserves the earliest appended line without extending the wait", () => {
    const app = setup();
    const input = { spaceId: "personal", kind: "chat" as const, uri: "chat:a", title: "项目 A" };
    upsertSource(app, { ...input, text: "已有记录" });
    const a = appendToSource(app, { ...input, lines: ["第一条新记录"] });
    const first = scheduleIngest(app, "personal", [a.id], "新增聊天")!;
    const due = one<{ not_before: string }>(app.db, "select not_before from runs where id=?", first.id)!.not_before;
    appendToSource(app, { ...input, lines: ["第二条新记录"] });
    const second = scheduleIngest(app, "personal", [a.id, a.id], "新增聊天")!;
    expect(second.id).toBe(first.id);
    expect(second.input.sourceIds).toEqual([a.id]);
    expect(second.input.sourceStarts).toEqual({ [a.id]: 2 });
    expect(one<{ not_before: string }>(app.db, "select not_before from runs where id=?", first.id)!.not_before).toBe(due);
  });

  it("reads a chat's lines once when two capture paths ask for the same messages", () => {
    const app = setup();
    const input = { spaceId: "personal", kind: "chat" as const, uri: "chat:b", title: "项目 B" };
    const a = appendToSource(app, { ...input, lines: ["小王：@你 退款口径是什么"] });
    // The poll asks first; the bot's own request for the same message comes while that run waits.
    const first = scheduleIngest(app, "personal", [a.id], "飞书新消息、日程或妙记")!;
    expect(scheduleIngest(app, "personal", [a.id], "飞书群新消息")!.id).toBe(first.id);
    expect(listRuns(app, { kind: "ingest" })).toHaveLength(1);
    // The run starts reading: what is in the chat now is its to read.
    run(app.db, "update runs set status = 'running' where id = ?", first.id);
    run(app.db, "insert into kv(key, value) values(?, ?)", `ingest_to:${a.id}`, "1");
    // The other path asks again for the same message: nothing new, no second run.
    expect(scheduleIngest(app, "personal", [a.id], "飞书群新消息")).toBeNull();
    expect(listRuns(app, { kind: "ingest" })).toHaveLength(1);
    // Two more messages, the request for the first of them arriving late: the next run starts after
    // what was read, not at the last append.
    appendToSource(app, { ...input, lines: ["小李：我看看"] });
    appendToSource(app, { ...input, lines: ["小李：按已发货行算"] });
    const next = scheduleIngest(app, "personal", [a.id], "飞书群新消息")!;
    expect(next.id).not.toBe(first.id);
    expect(next.input.sourceStarts).toEqual({ [a.id]: 2 });
  });

  it("bounds batches, isolates spaces, and leaves running/cancelled inputs intact", () => {
    const app = setup();
    createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    const ids = Array.from({ length: 85 }, (_, i) => upsertSource(app, { spaceId: "personal", kind: "note", uri: `note:${i}`, title: "材料", text: `内容 ${i}` }).id);
    for (const id of ids) scheduleIngest(app, "personal", [id], "历史材料");
    const batches = listRuns(app, { kind: "ingest" });
    expect(batches.map(r => (r.input.sourceIds as string[]).length).sort((a, b) => a - b)).toEqual([5, 40, 40]);
    expect(new Set(batches.flatMap(r => r.input.sourceIds as string[])).size).toBe(85);
    expect(new Set(batches.map(r => r.lane))).toEqual(new Set(["ingest:personal"]));
    const old = scheduleIngest(app, "personal", [ids[0]], "历史材料")!;
    run(app.db, "update runs set status='running' where id=?", old.id);
    const next = scheduleIngest(app, "personal", [ids[0]], "历史材料")!;
    expect(next.id).not.toBe(old.id);
    expect(getRun(app, old.id).input).toEqual(old.input);
    cancelRun(app, next.id);
    expect(scheduleIngest(app, "personal", [ids[0]], "历史材料")!.id).not.toBe(next.id);
    expect(scheduleIngest(app, "personal", [ids[0]], "飞书群附件")!.id).not.toBe(old.id);
    const other = upsertSource(app, { spaceId: "project-a", kind: "note", uri: "other", title: "材料", text: "另一个空间" });
    expect(scheduleIngest(app, "personal", [other.id], "历史材料")!.spaceId).toBe("project-a");
  });
  it("keeps one waiting run per space however the material came, and says which is from where", () => {
    const app = setup();
    const note = (uri: string) => upsertSource(app, { spaceId: "personal", kind: "note", uri, title: "材料", text: `内容 ${uri}` }).id;
    const [a, b, c, d] = ["n:a", "n:b", "n:c", "n:d"].map(note);
    const first = scheduleIngest(app, "personal", [a], "飞书群新消息")!;
    expect(first.input.note).toBe("飞书群新消息");
    // Same wording: nothing to tell apart yet.
    expect(scheduleIngest(app, "personal", [b], "飞书群新消息")!.input.sourceNotes).toBeUndefined();
    // Another capture path, an attachment, something with no note: the same run.
    expect(scheduleIngest(app, "personal", [c], "会议记录")!.id).toBe(first.id);
    const merged = scheduleIngest(app, "personal", [d])!;
    expect(merged.id).toBe(first.id);
    expect(listRuns(app, { kind: "ingest" })).toHaveLength(1);
    expect(merged.input.sourceIds).toEqual([a, b, c, d]);
    expect(merged.input.note).toBe("");
    expect(merged.input.sourceNotes).toEqual({ [a]: "飞书群新消息", [b]: "飞书群新消息", [c]: "会议记录" });
    // The same source asked for again under another wording keeps what it had.
    expect(scheduleIngest(app, "personal", [a], "飞书新消息、日程或妙记")!.input.sourceNotes).toEqual(merged.input.sourceNotes);
  });
  it("a Feishu chat is read from its new lines on, not from the top on every message", () => {
    const app = setup();
    const msg = (id: string, text: string) => ({ message_id: id, chat_id: "oc_a", msg_type: "text", content: text, create_time: "2026-11-01 10:00", sender: { id: "ou_w", name: "小王", sender_type: "user" } });
    const save = (...m: ReturnType<typeof msg>[]) => persistChatMessages(app, { chatId: "oc_a", spaceId: "personal", name: "项目 A 群", messages: m }).id!;
    // Three messages arrive one by one before anything asks for the chat to be digested.
    const id = save(msg("om_1", "退款口径按已发货的行算，未发货的整单退，运费单独一行。"));
    save(msg("om_2", "好的"));
    save(msg("om_3", "收到"));
    expect(getSource(app, id).meta.appendedFrom).toBe(1);
    const first = scheduleIngest(app, "personal", [id], "飞书群新消息")!;
    expect(first.input.sourceStarts).toEqual({ [id]: 1 });
    // The run starts: these three lines are its to read. The other capture path replays them: nothing new.
    run(app.db, "update runs set status = 'done' where id = ?", first.id);
    run(app.db, "insert into kv(key, value) values(?, ?)", `ingest_to:${id}`, "3");
    save(msg("om_2", "好的"));
    expect(scheduleIngest(app, "personal", [id], "飞书新消息、日程或妙记")).toBeNull();
    // Two more: the next run begins at the first of them.
    save(msg("om_4", "那历史订单呢？"));
    save(msg("om_5", "历史订单不动。"));
    expect(getSource(app, id).meta.appendedFrom).toBe(4);
    expect(scheduleIngest(app, "personal", [id], "飞书新消息、日程或妙记")!.input.sourceStarts).toEqual({ [id]: 4 });
  });
});
