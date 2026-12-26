import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, getRun, listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, revokeToolToken, toolContextForToken, type ToolContext } from "../../../../src/agents/tools.ts";
import { forgetReaders } from "../../../../src/kernel/identity/chat-readers.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createUser, linkIdentity, personalSpaceId } from "../../../../src/core/users.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { addMaterials } from "../../../../src/context/items/work/materials.ts";
import { setItemListening } from "../../../../src/loops/intake/listen-items.ts";
import { finishFollow, followContexts, followView } from "../../../../src/loops/flows/follow/index.ts";
import { docReaderOf } from "../../../../src/context/sources/intake/doc-copies.ts";
import { appendToSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { testApp } from "../../../helpers.ts";
import { openBatch } from "../../sources/import/results/opened.ts";

/**
 * 团队协作第 3a 期 (docs/v2/context/team-work.md 第 6 节): one 整理 of a group or a document for everyone who is
 * in it or can read it, what is theirs written to their name; a group several items follow read once by
 * their follow-ups too.
 */

const apps: App[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  setDecisionFetchForTests(null);
  resetDecisionCooldownForTests();
  await new Promise((r) => setImmediate(r));
  for (const app of apps.splice(0)) {
    await app.events.emit("close");
    app.db.close();
    rmSync(app.home, { force: true, recursive: true });
  }
});

/** The owner, and 小安 and 小波 who use omem too and are in the group (Feishu listed them); neither has any setting on. */
async function setup(chat = "oc_g") {
  const app = await testApp(); apps.push(app);
  // 攒到一起的间隔在 loops/flows/follow/pace.test.ts 里测。
  app.config.flows.follow.gapMinutes = 0;
  app.baseUrl = "http://127.0.0.1:1";
  for (const [id, name] of [["ann", "小安"], ["bob", "小波"]]) {
    await createUser(app, { id, name });
    await linkIdentity(app, id, "lark", `ou_${id}`);
    await run(app.db, "insert into lark_chat_members(chat_id, user_id, listed_at) values(?, ?, '2026-12-01')", chat, id);
  }
  await run(app.db, "insert into lark_chat_member_sync(chat_id, checked_at, ok) values(?, '2026-12-01', 1)", chat);
  forgetReaders(app);
  return app;
}

/** The decision model keeps the items the 整理 makes (without one they would only be followed quietly, items/auto.ts). */
function keepItems(app: App) {
  app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
  app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
  setKey(app.home, "d", "key-1");
  setDecisionFetchForTests((async () => new Response(JSON.stringify({ answers: [{ type: "choice", name: "q", choice: "keep", probabilities: [{ value: "keep", probability: 0.9 }, { value: "candidate", probability: 0.1 }] }] }))) as unknown as typeof fetch);
}

const line = (n: number, who: string, text: string) => `[2026-12-01 10:0${n}] ${who}: ${text} (om_${n})`;
const HISTORY = [line(1, "小王", "@小安 退款单 A 卡在审核，麻烦看下"), line(2, "小林", "@小波 项目 A 周三上线，回归你来排"), line(3, "小王", "@小安 顺便把退款单 B 也看了")];
const groupCopy = async (app: App, spaceId: string, lines: string[], chat = "oc_g", title = "项目 A 群") =>
  (await upsertSource(app, { spaceId, kind: "chat", uri: `lark:${chat}`, title, text: lines.join("\n"), meta: { chatId: chat, chatMode: "group", appendedFrom: 1 } })).id;

/** Runs a queued 整理 with an Agent that does `act` through the real tools; what it was told comes back. */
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
  await __testHandlers.get("ingest")!({ app, run: await getRun(app, runId), signal: new AbortController().signal, event() {}, output() {} } as never);
  await run(app.db, "update runs set status = 'done' where id = ?", runId);
  vi.restoreAllMocks();
  return tasks;
}
const statusEvents = async (app: App, runId: string) => (await all<{ text: string }>(app.db, "select json_extract(data, '$.text') text from run_events where run_id = ? and type = 'status' order by seq", runId)).map((r) => r.text);
const notices = (app: App, userId: string) => all<{ title: string; body: string; quiet: string | null }>(app.db, "select title, body, json_extract(context, '$.quiet') quiet from notifications where user_id = ? order by at", userId);

describe("one 整理 of a group for everyone in it (items/read-for.ts)", () => {
  it("only the owner captures: their matters go to 小安 and 小波, made or brought up to date, hung on their line, told once each", async () => {
    const app = await setup();
    keepItems(app);
    // 小安 gets item notices pushed; 小波 keeps the default (only the web list).
    app.config.members.assist.people.ann = { push: true };
    const mine = await groupCopy(app, "personal", HISTORY);
    const bobsLine = await upsertItem(app, undefined, { userId: "bob", spaceId: personalSpaceId("bob"), kind: "line", title: "项目 A 上线" }, "user");
    const bobsItem = await upsertItem(app, undefined, { userId: "bob", spaceId: personalSpaceId("bob"), title: "排项目 A 的回归", sourceRefs: [`src:${mine}#L2`] }, "user");
    await run(app.db, "update items set parent_id = ? where id = ?", bobsLine.id, bobsItem.id);
    const ownersItem = await upsertItem(app, undefined, { title: "本人的事" }, "user");
    const elsewhere = await groupCopy(app, "personal", [line(1, "小周", "别的群的事")], "oc_other", "别的群");
    const reading = (await scheduleIngest(app, "personal", [mine]))!;
    expect(reading).not.toBeNull();

    const tasks = await runIngest(app, reading.id, async (call) => {
      const ok = async (args: object) => { const r = await call("upsert_item", args); expect(r.isError, r.text).toBe(false); return r.text; };
      const ask = { kind: "todo", why: "群里点名", follow: "看完为止" };
      expect(await ok({ ...ask, for_user: "ann", title: "看退款单 A 的审核", source_refs: [`src:${mine}#L1`] })).toMatch(/小安的，宿主会在这次整理结束时告诉他/);
      await ok({ ...ask, for_user: "ann", title: "看退款单 B", source_refs: [`src:${mine}#L3`] });
      // 小波 already has this matter: brought up to date, not made again; a new one goes on his line.
      await ok({ id: bobsItem.id, for_user: "bob", note: "小林说周三上线，回归归小波排", status: "waiting", source_refs: [`src:${mine}#L2`] });
      await ok({ ...ask, for_user: "bob", title: "周三上线后盯一下告警", parent: bobsLine.id, source_refs: [`src:${mine}#L2`] });
      // Still only what is his, from this group.
      expect((await call("upsert_item", { ...ask, for_user: "bob", title: "挂到别人的线", parent: ownersItem.id, source_refs: [`src:${mine}#L2`] })).text).toMatch(/只能挂到小波自己的线/);
      expect((await call("upsert_item", { ...ask, for_user: "ann", title: "别的群", source_refs: [`src:${elsewhere}#L1`] })).text).toMatch(/只能引用/);
      expect((await call("upsert_item", { ...ask, for_user: "cat", title: "不在群里的人", source_refs: [`src:${mine}#L1`] })).text).toMatch(/不在这次整理的群或文档里/);
    });
    // Told who it reads for, and 小波's item it should bring up to date rather than make again.
    expect(tasks[0]).toMatch(/小安（ann）、小波（bob）/);
    expect(tasks[0]).toContain(bobsItem.id);

    const anns = await all<{ id: string; space_id: string; title: string }>(app.db, "select id, space_id, title from items where user_id = 'ann' order by created_at");
    expect(anns.map((i) => [i.title, i.space_id])).toEqual([["看退款单 A 的审核", personalSpaceId("ann")], ["看退款单 B", personalSpaceId("ann")]]);
    expect((await itemEvents(app, anns[0].id)).map((e) => e.text).join("\n")).toContain("（由整理《项目 A 群》时记下）");
    expect((await all(app.db, "select title from items where user_id = 'bob' order by created_at")).map((r) => (r as { title: string }).title)).toEqual(["项目 A 上线", "排项目 A 的回归", "周三上线后盯一下告警"]);
    expect(await one(app.db, "select status from items where id = ?", bobsItem.id)).toEqual({ status: "waiting" });
    expect((await itemEvents(app, bobsItem.id)).map((e) => e.text).join("\n")).toMatch(/小林说周三上线，回归归小波排\n（由整理《项目 A 群》时记下）/);
    expect(await one(app.db, "select parent_id from items where user_id = 'bob' and title = '周三上线后盯一下告警'")).toEqual({ parent_id: bobsLine.id });
    expect(await all(app.db, "select 1 from items where user_id = 'owner' and id <> ?", ownersItem.id)).toEqual([]);

    // One notice each, whatever they were told about; pushed by their own setting.
    const annSaw = await notices(app, "ann"), bobSaw = await notices(app, "bob");
    expect(annSaw).toEqual([expect.objectContaining({ title: "整理《项目 A 群》时替你记下了 2 件事", quiet: null })]);
    expect(bobSaw).toEqual([expect.objectContaining({ title: "整理《项目 A 群》时替你记下了 2 件事" })]);
    expect(bobSaw[0].quiet).toBeTruthy();
    expect(bobSaw[0].body).toMatch(/更新 \[排项目 A 的回归\]/);
    // The run says for whom it wrote, and what it cited.
    expect(await statusEvents(app, reading.id)).toEqual(expect.arrayContaining([expect.stringMatching(new RegExp(`替小波更新了事项 ${bobsItem.id}「排项目 A 的回归」（项目 A 群），引用 src:${mine}#L2`))]));
  });
});

describe("a document several people keep is read once per version (sources/doc-copies.ts)", () => {
  const doc = async (app: App, spaceId: string, revision: number, text: string) =>
    (await upsertSource(app, { spaceId, kind: "doc", uri: "https://tenant.larkoffice.com/docx/D1", title: "退款方案", text, meta: { documentId: "D1", revision } })).id;

  it("the owner's copy reads it for 小安's too; her copy moves on; a new version is read again", async () => {
    const app = await setup();
    keepItems(app);
    const mine = await doc(app, "personal", 1, "退款单 A 由小安审核\n周三上线");
    const hers = await doc(app, personalSpaceId("ann"), 1, "退款单 A 由小安审核\n周三上线");
    expect(await scheduleIngest(app, personalSpaceId("ann"), [hers])).toBeNull();
    const reading = (await scheduleIngest(app, "personal", [mine]))!;
    expect((await listRuns(app, { kind: "ingest" })).map((r) => r.id)).toEqual([reading.id]);
    const tasks = await runIngest(app, reading.id, async (call) => {
      const made = await call("upsert_item", { for_user: "ann", title: "审核退款单 A", kind: "todo", why: "方案里写明由小安审核", follow: "审核完为止", source_refs: [`src:${mine}#L1`] });
      expect(made.isError, made.text).toBe(false);
    });
    expect(tasks[0]).toMatch(/文档）：小安（ann）/);
    expect(await docReaderOf(app, "lark:doc:D1", "1")).toMatchObject({ source_id: mine, run_id: reading.id });
    // On her item the lines are cited by her own copy: the owner's is in a space she cannot open.
    expect(await all(app.db, "select user_id, space_id, source_refs from items")).toEqual([{ user_id: "ann", space_id: personalSpaceId("ann"), source_refs: JSON.stringify([`src:${hers}#L1`]) }]);
    expect(await notices(app, "ann")).toEqual([expect.objectContaining({ title: "整理《退款方案》时替你记下「审核退款单 A」" })]);

    // A new version: read once more, by the first copy to have it; hers skips it again.
    await doc(app, "personal", 2, "退款单 A 由小安审核\n改到周四上线");
    await doc(app, personalSpaceId("ann"), 2, "退款单 A 由小安审核\n改到周四上线");
    const again = (await scheduleIngest(app, "personal", [mine]))!;
    expect(again).not.toBeNull();
    expect(await scheduleIngest(app, personalSpaceId("ann"), [hers])).toBeNull();
    await runIngest(app, again.id);
    expect(await docReaderOf(app, "lark:doc:D1", "2")).toMatchObject({ source_id: mine, run_id: again.id });
    expect(await listRuns(app, { kind: "ingest" })).toHaveLength(2);
  });
});

describe("a group several items follow is read once by their follow-ups (loops/flows/follow/index.ts groupPlan)", () => {
  /** The group kept in the owner's space and in 小安's; each message lands in both. */
  function group(app: App) {
    let n = 0;
    const copies = { owner: "", ann: "" };
    const say = async (content: string, at: number) => {
      const message = `om_m${++n}`;
      for (const [who, spaceId] of [["owner", "personal"], ["ann", personalSpaceId("ann")]] as const) {
        const s = await appendToSource(app, { spaceId, uri: "lark:oc_m", kind: "chat", title: "退款小组", lines: [content], meta: { chatId: "oc_m", chatMode: "group" } });
        copies[who] = s.id;
        if (who === "owner") await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,content,create_ms,sender_id,sender_name,sender_kind) values(?,?,?,?,?,?,'ou_wang','小王','user')", message, "oc_m", s.id, s.appendedFrom, content, at);
        else await run(app.db, "insert into lark_message_lines(source_id,message_id,line) values(?,?,?)", s.id, message, s.appendedFrom);
      }
      return { owner: `src:${copies.owner}#L${n}`, ann: `src:${copies.ann}#L${n}` };
    };
    return { say, copies };
  }
  async function followSetup() {
    const app = await setup("oc_m");
    app.config.flows.follow.maxMessages = 1;
    app.config.flows.follow.maxRunsPerDay = 0;
    app.config.timezone = "UTC";
    const base = Date.now() + 1000;
    return { app, base, g: group(app), patrol: (offset: number) => followContexts(app, new Date(base + offset)) };
  }
  const following = async (app: App, userId: string, title: string, source: string) => {
    const item = await upsertItem(app, undefined, { userId, spaceId: personalSpaceId(userId), title }, "user");
    await addMaterials(app, item.id, [{ kind: "source", ref: source }], userId, "user");
    await setItemListening(app, item.id, true);
    return item;
  };
  const followCtx = (app: App, runId: string): ToolContext => ({ app, runId, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner", role: "item-follow" });

  it("the owner's item and 小安's follow one group: one run reads the new messages and notes changes for both; hers needs no setting", async () => {
    const t = await followSetup();
    await t.g.say("建了退款小组", t.base - 5000);
    const mine = await following(t.app, "owner", "退款单 A 上线", t.g.copies.owner);
    const hers = await following(t.app, "ann", "退款单 A 的审核", t.g.copies.ann);
    const other = await following(t.app, "owner", "别的事", await groupCopy(t.app, "personal", ["[2026-12-01 10:00] 小周: 别的群 (om_x)"], "oc_x", "别的群"));
    await t.patrol(0);
    const said = await t.g.say("退款单 A 审核通过了，周四上线", t.base + 500);
    await t.patrol(1000);

    const runs = await listRuns(t.app, { kind: "item-follow" });
    expect(runs).toHaveLength(1);
    const r = await getRun(t.app, runs[0].id);
    expect(r.input.itemId).toBe(mine.id);
    expect(r.input.mates).toEqual([expect.objectContaining({ itemId: hers.id, userId: "ann", via: t.g.copies.owner, source: t.g.copies.ann })]);
    expect(String(r.input.task)).toContain(`${hers.id}「退款单 A 的审核」（小安的`);
    expect(String(r.input.task)).toContain(said.owner);

    await run(t.app.db, "update runs set status='running' where id=?", r.id);
    const ctx = followCtx(t.app, r.id);
    const note = async (args: object) => (await callTool(ctx, "note_item_change", args));
    expect((await note({ item: mine.id, type: "result", summary: "审核通过，周四上线", refs: [said.owner] })).isError).toBe(false);
    const forHer = await note({ item: hers.id, type: "result", summary: "退款单 A 审核通过", refs: [said.owner] });
    expect(forHer.isError, forHer.text).toBe(false);
    // Only what the run lists, citing only this batch's lines of that group.
    expect((await note({ item: hers.id, type: "info", summary: "建群", refs: [`src:${t.g.copies.owner}#L1`] })).text).toMatch(/只能引用这批里它跟的那个群的行/);
    expect((await note({ item: other.id, type: "info", summary: "不在这一轮", refs: [said.owner] })).text).toMatch(/只能提交本次运行正在跟进的事项/);
    await finishFollow(t.app, await getRun(t.app, r.id));
    await run(t.app.db, "update runs set status='done' where id=?", r.id);

    expect(await all(t.app.db, "select item_id, summary from item_changes where run_id = ? order by item_id", r.id)).toEqual(expect.arrayContaining([
      { item_id: mine.id, summary: "审核通过，周四上线" }, { item_id: hers.id, summary: "退款单 A 审核通过" }]));
    // Her follow-up moved past the same messages and says with whom it read them.
    expect(await followView(t.app, hers.id)).toMatchObject([{ sourceId: t.g.copies.ann, pending: 0 }]);
    expect((await one<{ outcome: string }>(t.app.db, "select outcome from flow_signals where item_id = ? order by at desc limit 1", hers.id))?.outcome).toMatch(/和同群的事项一起看：记了 1 条变化/);

    // The next message: again one run, the owner's.
    await t.g.say("周四上线改到周五", t.base + 5000);
    await t.patrol(6000);
    expect(await listRuns(t.app, { kind: "item-follow" })).toHaveLength(2);
    expect((await listRuns(t.app, { kind: "item-follow" })).every((x) => x.input.itemId === mine.id)).toBe(true);
  });

  it("two items of one person following one group: one run, not two", async () => {
    const t = await followSetup();
    await t.g.say("建了退款小组", t.base - 5000);
    const a = await following(t.app, "owner", "退款单 A 上线", t.g.copies.owner);
    const b = await following(t.app, "owner", "退款单 A 的对账", t.g.copies.owner);
    await t.patrol(0);
    await t.g.say("退款单 A 对账有差额", t.base + 500);
    await t.patrol(1000);
    const runs = await listRuns(t.app, { kind: "item-follow" });
    expect(runs).toHaveLength(1);
    const [lead, mate] = [a.id, b.id].sort();
    expect(runs[0].input.itemId).toBe(lead);
    expect(runs[0].input.mates).toEqual([expect.objectContaining({ itemId: mate })]);
  });
});
