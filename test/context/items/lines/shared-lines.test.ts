import { seqMap } from "../../../../src/core/seq.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, getRun, stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { forgetReaders } from "../../../../src/kernel/identity/chat-readers.ts";
import { lineStateTask } from "../../../../src/loops/intake/listen-assist.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run, dbTurn } from "../../../../src/core/db.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, linkIdentity, OWNER, personalSpaceId } from "../../../../src/core/users.ts";
import { addChange } from "../../../../src/context/items/changes/changes.ts";
import { submitLineState } from "../../../../src/context/items/work/lines.ts";
import { addMaterials } from "../../../../src/context/items/work/materials.ts";
import { memberOverview, viewerOf, visibleTree } from "../../../../src/context/items/members/member-work.ts";
import { addPerson, linePeople, personOn, updatePerson } from "../../../../src/context/items/members/people.ts";
import { autoJoin, joinsOf, sharedLinesTask, tellLineChanges, undoJoin } from "../../../../src/context/items/members/shared-lines.ts";
import { getItem, upsertItem } from "../../../../src/context/items/store.ts";
import { buildToday } from "../../../../src/context/items/today.ts";
import { boot } from "../../../../src/main.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { testApp, readyHome } from "../../../helpers.ts";
import { openBatch } from "../../sources/import/results/opened.ts";

/**
 * 团队协作第 3b 期 (docs/v2/context/team-work.md 第 5 节): a line several people follow in a shared space, its
 * people with their role and focus, the items that are the same matter put on it without asking, and what
 * changed sent to each by what they care about.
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

const PEOPLE = [["xw", "小王"], ["xl", "小林"], ["xz", "小周"]] as const;
/** 项目 A (a shared space) where 小王, 小林 and 小周 keep items and read the lines; all three in the group. */
async function setup(chat = "oc_g") {
  const app = await testApp(); apps.push(app);
  app.baseUrl = "http://127.0.0.1:1";
  await createSpace(app, { id: "proj", name: "项目 A" });
  await createSpace(app, { id: "other", name: "项目 B" });
  const at = new Date().toISOString();
  for (const [id, name] of PEOPLE) {
    await createUser(app, { id, name });
    await linkIdentity(app, id, "lark", `ou_${id}`);
    await addMember(app, "proj", id, "contributor");
    await addMember(app, "other", id, "contributor");
    // 看工作线 and 看事项 in 项目 A: they read the lines there and the items under them.
    for (const cap of ["work.view", "items.view"]) await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,?,?,?,?)", id, cap, "space", "proj", "allow", at, OWNER, at);
    await run(app.db, "insert into lark_chat_members(chat_id, user_id, listed_at) values(?, ?, '2026-12-01')", chat, id);
  }
  // Someone who uses omem but may not read the lines of 项目 A.
  await createUser(app, { id: "out", name: "小郑" });
  await addMember(app, "proj", "out", "reader");
  await run(app.db, "insert into lark_chat_member_sync(chat_id, checked_at, ok) values(?, '2026-12-01', 1)", chat);
  forgetReaders(app);
  return app;
}

/** The decision model keeps the items the 整理 makes (items/auto.ts). */
function keepItems(app: App) {
  app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
  app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
  setKey(app.home, "d", "key-1");
  setDecisionFetchForTests((async () => new Response(JSON.stringify({ answers: [{ type: "choice", name: "q", choice: "keep", probabilities: [{ value: "keep", probability: 0.9 }, { value: "candidate", probability: 0.1 }] }] }))) as unknown as typeof fetch);
}

const msg = (n: number, who: string, text: string) => `[2026-12-01 10:0${n}] ${who}: ${text} (om_${n})`;
const GROUP = [msg(1, "小王", "退款改造的需求说明我周二给出来"), msg(2, "小林", "退款接口我来做，周四提测"), msg(3, "小周", "提测后我来排回归")];
const groupCopy = async (app: App, spaceId: string, lines: string[], chat = "oc_g") =>
  (await upsertSource(app, { spaceId, kind: "chat", uri: `lark:${chat}`, title: "退款改造群", text: lines.join("\n"), meta: { chatId: chat, chatMode: "group", appendedFrom: 1 } })).id;
const docCopy = async (app: App, spaceId: string) =>
  (await upsertSource(app, { spaceId, kind: "doc", uri: "https://tenant.larkoffice.com/docx/D1", title: "退款方案", text: "退款方案\n接口按新版走\n周四提测", meta: { documentId: "D1", revision: "1" } })).id;

/** Runs a queued 整理 with an Agent that does `act` through the real tools; what it was told comes back. */
async function runIngest(app: App, runId: string, act: (call: (name: string, args: object) => Promise<{ isError: boolean; text: string }>) => Promise<void>) {
  const tasks: string[] = [];
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    tasks.push(input.task);
    await openBatch(app, input.runId!);
    const prepared = await runner.prepareRun(app, { actor: { role: "ingest" }, spaceId: input.spaceId, runId: input.runId ?? null });
    try { await act(async (name, args) => callTool((await toolContextForToken(app, prepared.token))!, name, args)); }
    finally { await revokeToolToken(prepared.token); }
    return { text: "读完了", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  await __testHandlers.get("ingest")!({ app, run: await getRun(app, runId), signal: new AbortController().signal, event() {}, output() {} } as never);
  await run(app.db, "update runs set status = 'done' where id = ?", runId);
  vi.restoreAllMocks();
  return tasks;
}
/** The assistant of `userId` calling a tool in a conversation. */
async function assistant(app: App, userId: string, name: string, args: object) {
  const prepared = await runner.prepareRun(app, { actor: { role: "assistant" }, spaceId: userId === OWNER ? "personal" : personalSpaceId(userId), runId: null, userId });
  try { return await callTool((await toolContextForToken(app, prepared.token))!, name, args); }
  finally { await revokeToolToken(prepared.token); }
}
const notices = (app: App, userId: string) => all<{ title: string; body: string }>(app.db, "select title, body from notifications where user_id = ? order by at", userId);
const line = (app: App, title = "退款改造", userId = OWNER) => upsertItem(app, undefined, { userId, spaceId: "proj", kind: "line", title }, "user");

describe("one 整理 of a group three people work in (items/shared-lines.ts)", () => {
  it("starts one shared line, each one's item under it and theirs, all three following it", async () => {
    const app = await setup();
    keepItems(app);
    const g = await groupCopy(app, "proj", GROUP);
    const reading = (await scheduleIngest(app, "proj", [g]))!;
    let lineId = "";
    const tasks = await runIngest(app, reading.id, async (call) => {
      const ok = async (args: object) => { const r = await call("upsert_item", args); expect(r.isError, r.text).toBe(false); return r.text; };
      expect(await ok({ kind: "line", title: "退款改造", why: "小王、小林、小周在群里分工推进退款改造", follow: "上线为止", source_refs: [`src:${g}#L1-L3`] })).toMatch(/共同的线|主人/);
      lineId = (await one<{ id: string }>(app.db, "select id from items where kind = 'line' and title = '退款改造'"))!.id;
      // The same line again is refused: write onto it instead.
      expect((await call("upsert_item", { kind: "line", title: "退款改造", why: "再建一条", follow: "上线为止", source_refs: [`src:${g}#L1`] })).text).toMatch(/已经有|同名/);
      const ask = { kind: "todo", why: "群里自己答应的", follow: "做完为止", parent: lineId };
      await ok({ ...ask, for_user: "xw", title: "写退款改造的需求说明", source_refs: [`src:${g}#L1`] });
      await ok({ ...ask, for_user: "xl", title: "做退款接口", source_refs: [`src:${g}#L2`] });
      await ok({ ...ask, for_user: "xz", title: "排退款回归", source_refs: [`src:${g}#L3`] });
    });
    // Told it may start one: several people here, no shared line on this group yet.
    expect(tasks[0]).toMatch(/可以先建一条/);

    const lines = await all<{ id: string; space_id: string; user_id: string | null }>(app.db, "select id, space_id, user_id from items where kind = 'line'");
    expect(lines).toEqual([{ id: lineId, space_id: "proj", user_id: OWNER }]);
    expect((await linePeople(app, lineId)).map((p) => [p.userId, p.owner])).toEqual([[OWNER, true], ["xw", false], ["xl", false], ["xz", false]]);
    const under = await all<{ user_id: string; title: string; space_id: string }>(app.db, "select user_id, title, space_id from items where parent_id = ? order by created_at", lineId);
    expect(under).toEqual([
      { user_id: "xw", title: "写退款改造的需求说明", space_id: "proj" },
      { user_id: "xl", title: "做退款接口", space_id: "proj" },
      { user_id: "xz", title: "排退款回归", space_id: "proj" },
    ]);
    // The next 整理 of the group is told the line is there, with its people and their items.
    const again = await sharedLinesTask(app, OWNER, [g]);
    expect(again).toContain(lineId);
    expect(again).toMatch(/小林（xl）/);
    expect(again).toContain("做退款接口");
    // Each member reads it on their work page as a shared line they follow.
    const view = await memberOverview(app, "xl") as { lines: { id: string; shared?: boolean; mine?: boolean }[] };
    expect(view.lines.find((l) => l.id === lineId)).toMatchObject({ shared: true, mine: false });
  });
});

describe("people on a shared line (items/people.ts)", () => {
  it("only someone who may read the space's lines is put on it; the 主人 and the owner add others, each changes their own", async () => {
    const app = await setup();
    const l = await line(app);
    await expect(() => addPerson(app, l.id, "out", {}, OWNER)).rejects.toThrow(/没有“看工作线”/);
    // A line in a personal space has nobody else on it.
    const mine = await upsertItem(app, undefined, { spaceId: "personal", kind: "line", title: "自己的线" }, "user");
    await expect(() => addPerson(app, mine.id, "xw", {}, OWNER)).rejects.toThrow(/共享空间/);

    // The owner's assistant puts 小王 on it with a role and focus; the line becomes shared, its 主人 on it.
    const set = await assistant(app, OWNER, "line_people", { line: l.id, action: "set", user: "小王", role: "产品", focus: { types: ["scope", "decision"] } });
    expect(set.isError, set.text).toBe(false);
    expect((await linePeople(app, l.id)).map((p) => [p.userId, p.role, p.focus.types])).toEqual([[OWNER, "", []], ["xw", "产品", ["scope", "decision"]]]);
    // Not by tool either, someone who may not read its lines.
    expect((await assistant(app, OWNER, "line_people", { line: l.id, action: "set", user: "out" })).text).toMatch(/没有“看工作线”/);
    // 小王 is not its 主人: he changes only his own.
    expect((await assistant(app, "xw", "line_people", { line: l.id, action: "set", user: "xl" })).text).toMatch(/只有这条线的主人和本人/);
    const own = await assistant(app, "xw", "line_people", { line: l.id, action: "set", focus: { words: ["提测"] }, muted: true });
    expect(own.isError, own.text).toBe(false);
    expect(await personOn(app, l.id, "xw")).toMatchObject({ muted: true, focus: { types: [], words: ["提测"] } });
    // 小林 who may read the space joins himself; the 主人 cannot be taken off.
    expect((await assistant(app, "xl", "line_people", { line: l.id, action: "set", role: "研发" })).isError).toBe(false);
    expect((await assistant(app, OWNER, "line_people", { line: l.id, action: "remove", user: OWNER })).text).toMatch(/主人不能退出/);
    const list = JSON.parse((await assistant(app, "xl", "line_people", { line: l.id, action: "list" })).text) as { people: { user_id: string; role: string }[] };
    expect(list.people.map((p) => [p.user_id, p.role])).toEqual([[OWNER, ""], ["xw", "产品"], ["xl", "研发"]]);
  });
});

describe("the line page's people (work-http.ts)", () => {
  it("adds, edits, leaves and hands over through the page, each by who may", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-shared-lines-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({}));
    const { app, server } = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
    try {
      await createSpace(app, { id: "proj", name: "项目 A" });
      const at = new Date().toISOString();
      for (const [id, name] of PEOPLE) {
        await createUser(app, { id, name });
        await addMember(app, "proj", id, "contributor");
        for (const cap of ["work.view", "items.view"]) await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,?,?,?,?)", id, cap, "space", "proj", "allow", at, OWNER, at);
      }
      await createUser(app, { id: "out", name: "小郑" });
      await addMember(app, "proj", "out", "reader");
      const tokens: Record<string, string> = Object.fromEntries(await seqMap(["xw", "xl", "xz", "out"], async (u) => [u, await createApiToken(app, u, "test")]));
      const call = (user: string | null, path: string, method = "GET", body?: unknown) => fetch(app.baseUrl! + path, {
        method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        headers: { ...(user ? { authorization: `Bearer ${tokens[user]}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      });
      const l = await line(app);
      // The owner puts 小王 on it; then 小林 joins by himself; 小王 may not put 小周 on it.
      expect((await call(null, `/api/work/${l.id}/people`, "POST", { user: "xw", role: "产品" })).status).toBe(200);
      expect((await call("xl", `/api/work/${l.id}/people`, "POST", {})).status).toBe(200);
      expect((await call("xw", `/api/work/${l.id}/people`, "POST", { user: "xz" })).status).toBe(403);
      expect((await call(null, `/api/work/${l.id}/people`, "POST", { user: "out" })).status).toBe(403);
      // 小林 reads the line with its people; changes his own focus, not 小王's.
      const page = await (await call("xl", `/api/work/${l.id}`)).json() as { mine: boolean; people: { list: { userId: string }[]; can: { manage: boolean; join: boolean } } };
      expect(page.mine).toBe(false);
      expect(page.people.list.map((p) => p.userId)).toEqual([OWNER, "xw", "xl"]);
      expect(page.people.can).toMatchObject({ manage: false, join: false });
      expect((await call("xl", `/api/work/${l.id}/people/xl`, "PATCH", { role: "研发", focus: { words: ["提测"] }, muted: true })).status).toBe(200);
      expect((await call("xl", `/api/work/${l.id}/people/xw`, "PATCH", { role: "别的" })).status).toBe(403);
      expect((await call(null, `/api/work/${l.id}/people/xl`, "PATCH", { muted: false })).status).toBe(403);
      expect(await personOn(app, l.id, "xl")).toMatchObject({ role: "研发", muted: true, focus: { words: ["提测"] } });
      // Only the owner hands the line over; then 小王 keeps it and the owner may leave it.
      expect((await call("xw", `/api/work/${l.id}/owner`, "PUT", { user: "xw" })).status).toBe(403);
      expect((await call(null, `/api/work/${l.id}/owner`, "PUT", { user: "xw" })).status).toBe(200);
      expect((await getItem(app, l.id)).userId).toBe("xw");
      expect((await linePeople(app, l.id)).find((p) => p.owner)?.userId).toBe("xw");
      expect((await call("xl", `/api/work/${l.id}/people/xl`, "DELETE")).status).toBe(200);
      expect(await personOn(app, l.id, "xl")).toBeNull();
      // Someone who may not read its lines does not see it.
      expect((await call("out", `/api/work/${l.id}/people`, "POST", {})).status).toBeGreaterThanOrEqual(403);
    } finally {
      await server.close();
      stopWorker();
      app.db.close();
      try { rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* Windows may still hold a file. */ }
    }
  });
});

describe("items put on a shared line without asking (autoJoin)", () => {
  it("moves an item whose sources the line's space has, only notes one that cites what only its person reads, and never puts back what was said not to be the same", async () => {
    const app = await setup();
    const l = await line(app);
    await addMaterials(app, l.id, [{ kind: "source", ref: await docCopy(app, "proj") }], OWNER, "user");
    await addPerson(app, l.id, "xw", { role: "产品" }, OWNER);
    // 小林's item cites his own copy of the document: the line's space has one too.
    const xlDoc = await docCopy(app, personalSpaceId("xl"));
    const xlItem = await upsertItem(app, undefined, { userId: "xl", spaceId: personalSpaceId("xl"), title: "做退款接口", sourceRefs: [`src:${xlDoc}#L2`] }, "user");
    // 小周's cites the document and her own note, which only she reads.
    const xzDoc = await docCopy(app, personalSpaceId("xz"));
    const note = (await upsertSource(app, { spaceId: personalSpaceId("xz"), kind: "note", uri: "notes/plan.md", title: "我的测试计划", text: "只给自己看的测试计划" })).id;
    const xzItem = await upsertItem(app, undefined, { userId: "xz", spaceId: personalSpaceId("xz"), title: "排退款回归（私人计划）", sourceRefs: [`src:${xzDoc}#L3`, `src:${note}#L1`] }, "user");

    const joined = await autoJoin(app);
    expect(joined.map((j) => [j.itemId, j.mode]).sort()).toEqual([[xlItem.id, "moved"], [xzItem.id, "linked"]].sort());
    const moved = await getItem(app, xlItem.id);
    expect(moved).toMatchObject({ parentId: l.id, spaceId: "proj", userId: "xl" });
    expect(moved.sourceRefs[0]).toMatch(/^src:(?!.*\bxl\b)/);
    expect((await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", moved.sourceRefs[0].slice(4).split("#")[0]))!.space_id).toBe("proj");
    expect(await getItem(app, xzItem.id)).toMatchObject({ parentId: null, spaceId: personalSpaceId("xz") });
    expect((await linePeople(app, l.id)).map((p) => p.userId).sort()).toEqual([OWNER, "xl", "xw", "xz"].sort());
    // Each is told once, where to undo it.
    expect((await notices(app, "xl")).map((n) => n.title)).toEqual([expect.stringMatching(/并到了共同的线/)]);
    expect((await notices(app, "xz"))[0].body).toMatch(/不是同一件事/);
    // 小周's own item is not under the line: it is not something the others miss (partial).
    expect((await visibleTree(app, await viewerOf(app, "xw"), l.id)).partial).toBe(false);
    // Its title is hers: 小王 reads only that she follows it too.
    expect((await joinsOf(app, { lineId: l.id })).map((j) => j.mode).sort()).toEqual(["linked", "moved"]);

    // 不是同一件事: back where they were, and not put there again.
    for (const [who, item] of [["xl", xlItem.id], ["xz", xzItem.id]] as const) {
      const j = (await joinsOf(app, { itemId: item }))[0];
      await expect(() => undoJoin(app, j.id, "xw")).rejects.toThrow();
      await undoJoin(app, j.id, who);
    }
    expect(await getItem(app, xlItem.id)).toMatchObject({ parentId: null, spaceId: personalSpaceId("xl") });
    expect((await getItem(app, xlItem.id)).sourceRefs).toEqual([`src:${xlDoc}#L2`]);
    expect(await joinsOf(app, { lineId: l.id })).toEqual([]);
    expect((await linePeople(app, l.id)).map((p) => p.userId).sort()).toEqual([OWNER, "xw"].sort());
    expect(await autoJoin(app)).toEqual([]);
    expect((await getItem(app, xlItem.id)).parentId).toBeNull();
  });
});

describe("what changed, to each by their focus (tellLineChanges)", () => {
  it("sends each follower the changes they care about, not their own, nothing to a muted one; the 主人 all of the others'", async () => {
    const app = await setup();
    const l = await line(app);
    await addPerson(app, l.id, "xw", { role: "产品", focus: { types: ["deadline"] } }, OWNER);
    await addPerson(app, l.id, "xl", { role: "研发", focus: { words: ["提测"] } }, OWNER);
    await addPerson(app, l.id, "xz", { role: "测试" }, OWNER);
    await updatePerson(app, l.id, "xz", { muted: true });
    const xwItem = await upsertItem(app, undefined, { userId: "xw", spaceId: "proj", title: "写需求说明" }, "user");
    await run(app.db, "update items set parent_id = ? where id = ?", l.id, xwItem.id);
    await tellLineChanges(app, await getItem(app, l.id));
    await addChange(app, { itemId: l.id, type: "deadline", summary: "上线改到下周五", origin: "owner" });
    await addChange(app, { itemId: l.id, type: "info", summary: "提测时间定在周三", origin: "owner" });
    await addChange(app, { itemId: xwItem.id, type: "decision", summary: "需求说明按新口径写", origin: "owner" });
    await new Promise((r) => setTimeout(r, 5));

    expect(await tellLineChanges(app, await getItem(app, l.id))).toBe(3);
    const body = async (u: string) => (await notices(app, u)).map((n) => n.body).join("\n");
    expect(await body("xw")).toContain("上线改到下周五");
    expect(await body("xw")).not.toContain("提测时间");
    expect(await body("xw")).not.toContain("需求说明按新口径写");
    expect(await body("xl")).toContain("提测时间定在周三");
    expect(await body("xl")).not.toContain("上线改到");
    expect(await notices(app, "xz")).toEqual([]);
    // The 主人 hears of the others' items (his own line's changes reach him as his own item's do).
    expect(await body(OWNER)).toContain("需求说明按新口径写");
    // Told once.
    expect(await tellLineChanges(app, await getItem(app, l.id))).toBe(0);
  });
});

describe("the look at a shared line (listen-assist.ts, lines.ts)", () => {
  it("writes `now` from the line's space only and one sentence per follower from what they see, kept when it changed", async () => {
    const app = await setup();
    const l = await line(app);
    await addPerson(app, l.id, "xw", { role: "产品" }, OWNER);
    await addPerson(app, l.id, "xl", { role: "研发" }, OWNER);
    const seen = await upsertItem(app, undefined, { userId: "xl", spaceId: "proj", title: "做退款接口" }, "user");
    // 小林's item he is waiting on: his own business, 小王 does not see it.
    const waiting = await upsertItem(app, undefined, { userId: "xl", spaceId: "proj", title: "等支付组回复", status: "waiting" }, "user");
    // An item of 小王's kept in 项目 B, hung on the line: not for everyone on it to read.
    const away = await upsertItem(app, undefined, { userId: "xw", spaceId: "other", title: "项目 B 的合同评审" }, "user");
    for (const it of [seen, waiting, away]) await run(app.db, "update items set parent_id = ? where id = ?", l.id, it.id);
    await addChange(app, { itemId: away.id, type: "blocker", summary: "合同条款没谈拢", origin: "owner" });
    await addChange(app, { itemId: seen.id, type: "decision", summary: "接口按新版走", origin: "owner" });

    const task = await lineStateTask(app, await saveContext(app, { kind: "item", itemId: l.id }), await getItem(app, l.id), "suggest");
    expect(task).toMatch(/这是一条共同的线/);
    expect(task).toContain("接口按新版走");
    expect(task).not.toContain("合同条款没谈拢");
    expect(task).not.toContain("项目 B 的合同评审");
    expect(task).toMatch(/小王（user_id xw）：角色 产品/);
    const xwRow = task.split("\n").find((x) => x.includes("user_id xw"))!;
    expect(xwRow).toContain(seen.id);
    expect(xwRow).not.toContain(waiting.id);
    expect(task.split("\n").find((x) => x.includes("user_id xl"))).toContain(waiting.id);
    expect(task).toMatch(/for_people/);

    const look = async () => { const r = await dbTurn(async () => {
   const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "proj", title: "看线", input: { lineState: l.id } });
   await run(app.db, "update runs set status = 'running' where id = ?", r.id);
   return r;
 }); return r.id; };
    const personal = (await upsertSource(app, { spaceId: "personal", kind: "note", uri: "notes/mine.md", title: "本人的笔记", text: "只给本人看" })).id;
    await expect(async () => submitLineState(app, await look(), { now: "截至今天，接口在做", next: [{ text: "读笔记", why: "", refs: [`src:${personal}#L1`], kind: "read" }] })).rejects.toThrow(/只能引用空间 proj/);
    await expect(async () => submitLineState(app, await look(), { now: "截至今天，接口在做", for_people: [{ user_id: "xz", text: "和你无关" }] })).rejects.toThrow(/不在这条线上/);
    await submitLineState(app, await look(), { now: "截至今天，接口按新版在做", for_people: [{ user_id: "xw", text: "需求说明要按新版接口改一处" }, { user_id: "xl", text: "接口按新版走，周四提测", focus: { words: ["提测"] } }] });
    expect((await personOn(app, l.id, "xw"))!.part).toBe("需求说明要按新版接口改一处");
    expect(await personOn(app, l.id, "xl")).toMatchObject({ part: "接口按新版走，周四提测", focus: { words: ["提测"] } });
    const at = (await personOn(app, l.id, "xw"))!.partAt;
    await new Promise((r) => setTimeout(r, 5));
    const again = await look();
    await submitLineState(app, again, { now: "截至今天，接口按新版在做", for_people: [{ user_id: "xw", text: "需求说明要按新版接口改一处" }] });
    expect((await personOn(app, l.id, "xw"))!.partAt).toBe(at);
    expect(((await getRun(app, again)).output as { lineState?: { parts?: string[] } }).lineState?.parts).toBeUndefined();
    // Not on a line nobody follows.
    const solo = await line(app, "一个人的线");
    const r = await dbTurn(async () => {
      const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "proj", title: "看线", input: { lineState: solo.id } });
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      return r;
    });
    await expect(() => submitLineState(app, r.id, { now: "截至今天", for_people: [{ user_id: "xw", text: "x" }] })).rejects.toThrow(/没有跟进人/);

    // 小王's morning card lists what the line says is his.
    const card = await buildToday(app, new Date(), "xw");
    expect(card?.question).toMatch(/共同的线里和你有关的/);
    expect(card?.question).toContain("需求说明要按新版接口改一处");
    // Not on the 主人's: his own lines are under 我在跟的.
    expect((await buildToday(app, new Date(), OWNER))?.question ?? "").not.toMatch(/共同的线里和你有关的/);
  });
});

describe("making a 关注 of a group a shared line already reads (sharedLinesForChats)", () => {
  it("offers the shared line to those who may follow it, says who follows it already, leaves out those who may not", async () => {
    const app = await setup();
    const l = await line(app);
    await addPerson(app, l.id, "xw", { role: "产品" }, OWNER);
    await saveContext(app, { kind: "item", itemId: l.id, chats: ["oc_g"] });
    const { sharedLinesForChats } = await import("../../../../src/context/items/members/shared-lines.ts");
    expect(await sharedLinesForChats(app, "xl", ["oc_g", "oc_other"])).toEqual([{ lineId: l.id, title: "退款改造", following: false, chats: ["oc_g"] }]);
    expect((await sharedLinesForChats(app, "xw", ["oc_g"]))[0]?.following).toBe(true);
    expect((await sharedLinesForChats(app, OWNER, ["oc_g"]))[0]?.following).toBe(true);
    // 小郑 only reads the space, without 看工作线: not offered.
    expect(await sharedLinesForChats(app, "out", ["oc_g"])).toEqual([]);
    expect(await sharedLinesForChats(app, "xl", ["oc_other"])).toEqual([]);
  });
});
