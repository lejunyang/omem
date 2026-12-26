import { afterEach, describe, expect, it, vi } from "vitest";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, getRun, listRuns, runUser } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { forgetReaders } from "../../../../src/kernel/identity/chat-readers.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser, linkIdentity, personalSpaceId } from "../../../../src/core/users.ts";
import { planCopyRead, readerOf } from "../../../../src/context/sources/intake/chat-copies.ts";
import { getSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { ingestedTo, sourceLineCount, upsertSource } from "../../../../src/context/sources/store.ts";
import { testApp } from "../../../helpers.ts";
import { openBatch } from "../import/results/opened.ts";

const apps: App[] = [];
afterEach(() => { vi.restoreAllMocks(); apps.splice(0).forEach((app) => app.db.close()); });

const line = (n: number, who: string, text: string) => `[2026-12-01 10:0${n}] ${who}: ${text} (om_${n})`;
const HISTORY = [line(1, "小王", "@小安 退款单 A 卡在审核，麻烦看下"), line(2, "小林", "项目 A 周三上线")];

async function setup() {
  const app = await testApp(); apps.push(app);
  app.baseUrl = "http://127.0.0.1:1";
  for (const [id, name] of [["ann", "小安"], ["bob", "小波"]]) {
    await createUser(app, { id, name });
    await linkIdentity(app, id, "lark", `ou_${id}`);
    // Feishu listed them as members of the group (auth/lark-readers-sync.ts).
    await run(app.db, "insert into lark_chat_members(chat_id, user_id, listed_at) values('oc_g', ?, '2026-12-01')", id);
  }
  await run(app.db, "insert into lark_chat_member_sync(chat_id, checked_at, ok) values('oc_g', '2026-12-01', 1)");
  forgetReaders(app);
  return app;
}
/** A person's copy of a chat, its new lines from `from` on (as capture leaves it). */
const copy = async (app: App, spaceId: string, lines: string[], from = 1, chat = "oc_g", mode = "group") =>
  (await upsertSource(app, { spaceId, kind: "chat", uri: `lark:${chat}`, title: "项目 A 群", text: lines.join("\n"), meta: { chatId: chat, chatMode: mode, appendedFrom: from } })).id;
const ingests = (app: App) => listRuns(app, { kind: "ingest" });

/** Runs a queued 整理 with an Agent that does `act` through the real tools. */
async function runIngest(app: App, runId: string, act?: (call: (name: string, args: object) => Promise<{ isError: boolean; text: string }>) => Promise<void>) {
  const tasks: string[] = [];
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    tasks.push(input.task);
    await openBatch(app, input.runId!);
    const prepared = await runner.prepareRun(app, { actor: { role: "ingest" }, spaceId: input.spaceId, runId: input.runId ?? null });
    try {
      const ctx = (await toolContextForToken(app, prepared.token))!;
      await act?.((name, args) => callTool(ctx, name, args));
    } finally { await revokeToolToken(prepared.token); }
    return { text: "读完了", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  const r = await getRun(app, runId);
  const out = await __testHandlers.get("ingest")!({ app, run: r, signal: new AbortController().signal, event() {}, output() {} } as never);
  await run(app.db, "update runs set status = 'done' where id = ?", runId);
  return { tasks, out };
}

describe("a group several people capture is read once (sources/chat-copies.ts)", () => {
  it("the owner and two members capture the same group: one 整理, for all of them; the others move on without a run", async () => {
    const app = await setup();
    const mine = await copy(app, "personal", HISTORY);
    const anns = await copy(app, personalSpaceId("ann"), HISTORY);
    const bobs = await copy(app, personalSpaceId("bob"), HISTORY);
    expect(await scheduleIngest(app, personalSpaceId("ann"), [anns])).toBeNull();
    expect(await scheduleIngest(app, personalSpaceId("bob"), [bobs])).toBeNull();
    const reading = (await scheduleIngest(app, "personal", [mine]))!;
    expect((await ingests(app)).map((r) => r.id)).toEqual([reading.id]);
    // The skipped copies' cursors moved on: asking again starts nothing.
    for (const id of [anns, bobs]) expect(await ingestedTo(app, id)).toBe(await sourceLineCount(app, id));
    expect(await scheduleIngest(app, personalSpaceId("ann"), [anns])).toBeNull();

    const { tasks } = await runIngest(app, reading.id, async (call) => {
      // 小王 asked 小安: hers, not the owner's.
      const made = await call("upsert_item", { for_user: "ann", title: "看退款单 A 的审核", kind: "todo", why: "小王在群里点名要小安看", follow: "审核通过为止", source_refs: [`src:${mine}#L1`] });
      expect(made.isError, made.text).toBe(false);
    });
    expect(tasks[0]).toMatch(/小安（ann）、小波（bob）/);
    expect(await all(app.db, "select user_id, space_id from items")).toEqual([{ user_id: "ann", space_id: personalSpaceId("ann") }]);
    // Traceable: which run read each message, through which copy.
    expect(await readerOf(app, "oc_g", "om_1")).toMatchObject({ run_id: reading.id, source_id: mine });

    // The next message reaches 小安's copy first: hers reads it, and the owner's copy skips it when it arrives.
    const more = [...HISTORY, line(3, "小林", "回归测试排在周二")];
    await copy(app, personalSpaceId("ann"), more, 3);
    const hers = (await scheduleIngest(app, personalSpaceId("ann"), [anns]))!;
    expect(await runUser(app, hers.id)).toBe("ann");
    await runIngest(app, hers.id);
    expect(await readerOf(app, "oc_g", "om_3")).toMatchObject({ run_id: hers.id, source_id: anns });
    await copy(app, "personal", more, 3);
    await copy(app, personalSpaceId("bob"), more, 3);
    expect(await scheduleIngest(app, "personal", [mine])).toBeNull();
    expect(await scheduleIngest(app, personalSpaceId("bob"), [bobs])).toBeNull();
    expect(await ingests(app)).toHaveLength(2);
  });

  it("a copy whose space is not digested does not hold others back; messages it was handed come back", async () => {
    const app = await setup();
    const mine = await copy(app, "personal", HISTORY);
    const anns = await copy(app, personalSpaceId("ann"), HISTORY);
    // Left to the owner's copy first…
    expect(await scheduleIngest(app, personalSpaceId("ann"), [anns])).toBeNull();
    expect(await readerOf(app, "oc_g", "om_1")).toMatchObject({ source_id: mine, run_id: null });
    // …then the owner stops digesting that space before reading them: hers reads them after all.
    await updateSpace(app, "personal", { settings: { ...(await getSpace(app, "personal")).settings, autoIngest: false } });
    expect((await planCopyRead(app, anns, 1))!.read).toEqual([1, 2]);
    expect(await readerOf(app, "oc_g", "om_1")).toMatchObject({ source_id: anns });
  });

  it("items for others only by that 整理, for people in the group, citing that group", async () => {
    const app = await setup();
    await createUser(app, { id: "cat", name: "小凯" });
    const mine = await copy(app, "personal", HISTORY);
    await copy(app, personalSpaceId("ann"), HISTORY);
    const elsewhere = (await upsertSource(app, { spaceId: "personal", kind: "note", uri: "note:x", title: "笔记", text: "别处的笔记" })).id;
    const reading = (await scheduleIngest(app, "personal", [mine]))!;
    await runIngest(app, reading.id, async (call) => {
      const base = { title: "看退款单 A", kind: "todo", why: "群里点名", follow: "审核通过为止" };
      expect((await call("upsert_item", { ...base, for_user: "cat", source_refs: [`src:${mine}#L1`] })).text).toMatch(/不在这次整理的群或文档里/);
      expect((await call("upsert_item", { ...base, for_user: "ann", source_refs: [`src:${elsewhere}`] })).text).toMatch(/只能引用/);
      expect((await call("upsert_item", { ...base, for_user: "ann" })).text).toMatch(/只能引用/);
    });
    expect(await all(app.db, "select 1 from items")).toEqual([]);
  });

  it("a group one person captures, and private chats, are read as before", async () => {
    const app = await setup();
    const solo = await copy(app, personalSpaceId("ann"), HISTORY, 1, "oc_solo");
    expect(await scheduleIngest(app, personalSpaceId("ann"), [solo])).not.toBeNull();
    // A private chat between the owner and 小波 is in both their spaces: each reads their own.
    const p2p = [line(1, "小波", "周报发你了"), line(2, "本人", "收到")];
    const a = await copy(app, "personal", p2p, 1, "oc_p2p", "p2p");
    const b = await copy(app, personalSpaceId("bob"), p2p, 1, "oc_p2p", "p2p");
    expect(await scheduleIngest(app, "personal", [a])).not.toBeNull();
    expect(await scheduleIngest(app, personalSpaceId("bob"), [b])).not.toBeNull();
    expect(await all(app.db, "select 1 from chat_reads")).toEqual([]);
  });
});
