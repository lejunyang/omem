import { afterEach, describe, expect, it, vi } from "vitest";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, getRun, runUser } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { outcomeStats } from "../../../../src/kernel/asks/notify-outcome.ts";
import { itemLessons } from "../../../../src/context/items/work/auto.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";
import { openBatch } from "./results/opened.ts";

const apps: App[] = [];
const setup = async () => {
  const app = await testApp(); apps.push(app);
  testLarkConfig(app).ownerOpenId = "ou_owner";
  // Tools are handed out as for a running service; nothing listens there.
  app.baseUrl = "http://127.0.0.1:1";
  await createUser(app, { id: "ann", name: "小安" });
  return app;
};
afterEach(() => { vi.restoreAllMocks(); apps.splice(0).forEach((app) => app.db.close()); });

const note = async (app: App, spaceId: string, uri: string, text = "值班群：@小安 退款单 A 卡在审核，麻烦看下") =>
  (await upsertSource(app, { spaceId, kind: "note", uri, title: "值班群", text })).id;
const userOf = async (app: App, id: string) => (await one<{ user_id: string | null }>(app.db, "select user_id from runs where id = ?", id))!.user_id;

/** Runs the ingest handler with an Agent that makes an item and notifies through the real tools, as the run's token allows. */
async function ingestWithAgent(app: App, runId: string) {
  const tasks: string[] = [];
  const users: string[] = [];
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    tasks.push(input.task);
    users.push(input.userId ?? await runUser(app, input.runId ?? null));
    await openBatch(app, input.runId!);
    const prepared = await runner.prepareRun(app, { actor: { role: "ingest" }, spaceId: input.spaceId, runId: input.runId ?? null });
    try {
      const ctx = (await toolContextForToken(app, prepared.token))!;
      const made = await callTool(ctx, "upsert_item", { title: "看退款单 A 的审核", kind: "todo", why: "值班群里有人点名要看", follow: "审核通过为止" });
      expect(made.isError, made.text).toBe(false);
      // A background run's notice is shown back to it once before it goes (agents/awareness.ts).
      for (let i = 0; i < 2; i++) await callTool(ctx, "notify", { title: "值班群有人找你", body: "退款单 A 卡在审核" });
    } finally { await revokeToolToken(prepared.token); }
    return { text: "建了一件事项", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  const r = await getRun(app, runId);
  await __testHandlers.get("ingest")!({ app, run: r, signal: new AbortController().signal, event() {}, output() {} } as never);
  return { tasks, users };
}

describe("整理 of a member's personal space is that member's", () => {
  it("the run, its items and its notices belong to the member; the owner's space stays the owner's", async () => {
    const app = await setup();
    const mine = (await scheduleIngest(app, "personal-ann", [await note(app, "personal-ann", "note:ann")], "小安的飞书新消息"))!;
    const owners = (await scheduleIngest(app, "personal", [await note(app, "personal", "note:owner", "项目 A 周会改到周三")], "飞书新消息"))!;
    expect(mine.id).not.toBe(owners.id);
    expect(await userOf(app, mine.id)).toBe("ann");
    expect(await userOf(app, owners.id)).toBe("owner");
    // Each space keeps its own waiting run.
    expect((await scheduleIngest(app, "personal-ann", [await note(app, "personal-ann", "note:ann2")]))!.id).toBe(mine.id);
    expect((await scheduleIngest(app, "personal", [await note(app, "personal", "note:owner2")]))!.id).toBe(owners.id);

    const { tasks, users } = await ingestWithAgent(app, mine.id);
    expect(users).toEqual(["ann"]);
    expect(tasks[0]).toContain("替 小安 做的");
    const items = await all<{ user_id: string; space_id: string }>(app.db, "select user_id, space_id from items");
    expect(items).toEqual([{ user_id: "ann", space_id: "personal-ann" }]);
    const notices = await all<{ user_id: string }>(app.db, "select user_id from notifications");
    expect(notices.length).toBeGreaterThan(0);
    expect(notices.every((n) => n.user_id === "ann")).toBe(true);
  });

  it("the owner's 整理 of a team space stays the owner's, and says whom “本人” means", async () => {
    const app = await setup();
    await createSpace(app, { id: "team-a", name: "项目 A", kind: "project" });
    await addMember(app, "team-a", "ann", "editor");
    const r = (await scheduleIngest(app, "team-a", [await note(app, "team-a", "note:team")], "小安的飞书新消息"))!;
    expect(await userOf(app, r.id)).toBe("owner");
    const { tasks, users } = await ingestWithAgent(app, r.id);
    expect(users).toEqual(["owner"]);
    expect(tasks[0]).not.toContain("替 小安");
    expect(await all<{ user_id: string }>(app.db, "select user_id from items")).toEqual([{ user_id: "owner" }]);
  });

  it("a run queued in a member's space before this was recorded is the member's when it starts", async () => {
    const app = await setup();
    const src = await note(app, "personal-ann", "note:old");
    const old = await createRun(app, { userId: "owner", kind: "ingest", spaceId: "personal-ann", lane: "ingest:personal-ann", title: "整理新材料（1）", input: { sourceIds: [src], sourceStarts: { [src]: 1 } } });
    await run(app.db, "update runs set user_id=null, beneficiary_id=null, identity_id=null, scope=null where id=?", old.id);
    expect(await userOf(app, old.id)).toBeNull();
    // New material joins it rather than queueing beside it.
    expect((await scheduleIngest(app, "personal-ann", [await note(app, "personal-ann", "note:new")]))!.id).toBe(old.id);
    const { users } = await ingestWithAgent(app, old.id);
    expect(users).toEqual(["ann"]);
    expect(await userOf(app, old.id)).toBe("ann");
    expect(JSON.parse((await one<{ scope: string }>(app.db, "select scope from runs where id = ?", old.id))!.scope)).toContain("personal-ann");
  });

  it("what the owner did with past notices and auto items does not teach a member's 整理", async () => {
    const app = await setup();
    const at = new Date().toISOString();
    const src = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_a", title: "项目 A 群", text: "小王：在吗" });
    for (let i = 0; i < 6; i++)
      await run(app.db, "insert into notifications(id, at, title, body, user_id, context, outcome) values(?,?,?,?,?,?,?)", `n${i}`, at, "提醒", "", "owner", JSON.stringify({ sourceRefs: [`src:${src.id}#L1-L1`] }), "unread");
    expect((await outcomeStats(app, { userId: "owner", sourceId: src.id })).sent).toBe(6);
    expect((await outcomeStats(app, { sourceId: src.id, userId: "ann" })).sent).toBe(0);
    await run(app.db, "insert into items(id, space_id, user_id, title, kind, status, created_at, updated_at) values('i_own', 'personal', 'owner', '跟进环境回收通知', 'todo', 'cancelled', ?, ?)", at, at);
    await run(app.db, `insert into reply_samples(id, channel, chat_id, chat_kind, asker_name, ask, last_ms, decision, final, reason, decided_at, created_at, source)
      values('c1', 'item', 'item', 'item', 'ingest', '跟进环境回收通知', 0, 'dropped', 'i_own', 'candidate-dropped', ?, ?, 'item')`, at, at);
    expect(await itemLessons(app, "ingest")).toContain("跟进环境回收通知");
    expect(await itemLessons(app, "ingest", 8, "owner")).toContain("跟进环境回收通知");
    expect(await itemLessons(app, "ingest", 8, "ann")).toBe("");
  });
});
