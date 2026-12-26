import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, describe, expect, it } from "vitest";
import { setImmediate } from "node:timers/promises";
import { createRun, getRun, listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { now } from "../../../../src/core/util.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { search } from "../../../../src/context/search/search.ts";
import { vectorIndex } from "../../../../src/context/search/vectors/vectors.ts";
import { adoptPending, moveSource, prepareArchive, saveArchiveRule, sourceRoute } from "../../../../src/context/sources/intake/archive.ts";
import { archiveEvidence, assignSources, collectRecheck, startSweep, followWorkFiles, homingOverview, matterSpace, returnSource, sweepHoming } from "../../../../src/context/sources/intake/homing.ts";
import { citationReach, queueUnreachable } from "../../../../src/context/sources/links/reach.ts";
import { getSource, readSource, sourceText, upsertSource } from "../../../../src/context/sources/store.ts";
import { writeWorkFile } from "../../../../src/context/sources/work.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
async function setup() {
  const app = await testApp();
  apps.push(app);
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
  await createSpace(app, { id: "project-b", name: "项目 B", kind: "project" });
  return app;
}
afterEach(async () => {
  apps.splice(0).forEach((a) => a.db.close());
  vectorIndex().clear();
  await setImmediate();
});
type App = Awaited<ReturnType<typeof setup>>;
/** A source in the personal space the archivist already kept there. */
async function kept(app: App, uri: string, title = uri) {
  const s = await upsertSource(app, { spaceId: "personal", kind: "doc", uri, title, text: `${title}：退款流程说明` });
  await run(app.db, "update source_routes set mode = 'fallback', reason = '未命中归档规则，暂存个人空间', decision_hash = (select hash from sources where id = ?) where source_id = ?", s.id, s.id);
  return s.id;
}
const page = async (app: App, space: string, slug: string, cites: string[]) => {
  await run(app.db, "insert into pages(id, space_id, slug, title, body, hash, updated_at) values(?,?,?,?,?,?,?) on conflict(id) do update set title=excluded.title, body=excluded.body, hash=excluded.hash, updated_at=excluded.updated_at", `${space}/${slug}`, space, slug, `页面 ${slug}`, "正文", "h", now());
  for (const id of cites) await run(app.db, "insert into page_cites(page_id, source_id, line_start, line_end, hash) values(?,?,1,1,'h')", `${space}/${slug}`, id);
};

describe("judging kept sources again", async () => {
  it("queues by evidence priority, hands at most the budget to the archivist, and keeps the rest for later nights", async () => {
    const app = await setup();
    const ids = await seqMap(["a", "b", "c"], (x) => kept(app, `doc/${x}`));
    const memo = await kept(app, "doc/memo");
    for (const id of ids) await page(app, "project-a", `p-${id}`, [id]);
    await run(app.db, "insert into memories(id, space_id, kind, content, source_refs, created_at, updated_at) values('m1', 'project-b', 'fact', '退款走原路', ?, ?, ?)", JSON.stringify([`src:${memo}#L1`]), now(), now());
    const report = await sweepHoming(app, { budget: 2 });
    expect(report.found).toMatchObject({ citedByPage: 3, cited: 1 });
    expect(report).toMatchObject({ queued: 2, left: 2 });
    const archive = await listRuns(app, { kind: "archive" });
    expect(archive).toHaveLength(1);
    // Cited by pages first; the memory-cited one waits.
    expect((archive[0].input.sourceIds as string[]).every((id) => ids.includes(id))).toBe(true);
    expect((await one<{ priority: number }>(app.db, "select priority from archive_recheck where source_id = ?", memo))?.priority).toBe(1);
    expect((await homingOverview(app)).queue.reduce((a, q) => a + q.n, 0)).toBe(2);
  });

  it("starts no run when there is nothing to judge, and records the first state of spaces and rules without queueing", async () => {
    const app = await setup();
    await kept(app, "doc/a");
    expect(await sweepHoming(app)).toMatchObject({ queued: 0, left: 0 });
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(0);
    // A new space (or archive rule) puts every kept source back in line, last.
    await createSpace(app, { id: "project-c", name: "项目 C", kind: "project", description: "退款改造" });
    expect((await collectRecheck(app)).context).toBe(1);
    expect((await one<{ priority: number }>(app.db, "select priority from archive_recheck"))?.priority).toBe(3);
  });

  it("moves what an archive rule now decides without spending the budget", async () => {
    const app = await setup();
    const id = await kept(app, "doc/rule", "项目 A 周报");
    await collectRecheck(app);
    await saveArchiveRule(app, { name: "项目 A", description: "", enabled: true, target: "project-a", conditions: { field: "title", op: "contains", value: "项目 A" } });
    expect(await sweepHoming(app, { budget: 0 })).toMatchObject({ byRule: 1, queued: 0 });
    expect((await getSource(app, id)).spaceId).toBe("project-a");
    expect((await sourceRoute(app, id))?.mode).toBe("rule");
  });
});

describe("the owner's say", async () => {
  it("moves an automatic move back, remembers it, and never queues it again", async () => {
    const app = await setup();
    const id = await kept(app, "doc/back");
    await moveSource(app, id, "project-a", "旁证都指向项目 A", "ai", undefined, undefined, { citedBy: [{ space: "project-a" }] });
    const entry = (await homingOverview(app)).moved[0];
    expect(entry).toMatchObject({ sourceId: id, from: "personal", to: "project-a", mode: "ai", returnable: true, detail: { citedBy: [{ space: "project-a" }] } });
    await returnSource(app, id);
    expect((await getSource(app, id)).spaceId).toBe("personal");
    expect((await sourceRoute(app, id))?.mode).toBe("manual");
    expect((await homingOverview(app)).moved[0].returnable).toBe(false);
    await page(app, "project-a", "cites", [id]);
    expect((await collectRecheck(app)).citedByPage).toBe(0);
    // Captured again: stays where the owner put it.
    const s = await getSource(app, id);
    expect((await prepareArchive(app, { ...s, text: await sourceText(app, id), archive: true }))?.input.spaceId).toBe("personal");
  });

  it("files undecided sources in a batch, or keeps them here, pinned either way", async () => {
    const app = await setup();
    const r = await createRun(app, { userId: "owner", kind: "archive", spaceId: "personal", title: "判断材料归属", input: { sourceIds: [] } });
    const ids = await seqMap(["x", "y", "z"], (x) => kept(app, `doc/${x}`));
    await run(app.db, "update runs set input = ? where id = ?", JSON.stringify({ sourceIds: ids }), r.id);
    await run(app.db, "update source_routes set pending = 1 where source_id in (?,?,?)", ...ids);
    const ctx: ToolContext = { userId: "owner", app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "archivist" };
    for (const id of ids) {
      const res = await callTool(ctx, "classify_source", { source_id: id, hash: (await getSource(app, id)).hash, space: "personal", verdict: "unsure", candidates: ["project-a", "project-b"], reason: "两个项目都提到" });
      expect(res.isError).toBe(false);
    }
    expect((await homingOverview(app)).undecided.map((u) => u.id).sort()).toEqual([...ids].sort());
    expect((await assignSources(app, ids.slice(0, 2), "project-b")).every((x) => x.ok)).toBe(true);
    expect((await assignSources(app, [ids[2]], "personal"))[0].ok).toBe(true);
    expect(await seqMap(ids, async (id) => (await getSource(app, id)).spaceId)).toEqual(["project-b", "project-b", "personal"]);
    expect(await seqMap(ids, async (id) => (await sourceRoute(app, id))?.mode)).toEqual(["manual", "manual", "manual"]);
    expect((await homingOverview(app)).undecided).toHaveLength(0);
  });

  it("with automatic moves off, the archivist's call for a business space waits for the owner", async () => {
    const app = await setup();
    app.config.archive.autoMove = false;
    const s = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "doc/off", title: "接口说明", text: "项目 A 的接口", archive: true });
    // No 整理 holds it (nothing asked for one): the 归属判断 run takes it.
    await adoptPending(app, 0);
    const r = (await listRuns(app, { kind: "archive" }))[0];
    const ctx: ToolContext = { userId: "owner", app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "archivist" };
    expect((await callTool(ctx, "classify_source", { source_id: s.id, hash: (await getSource(app, s.id)).hash, space: "project-a", verdict: "business", reason: "讲项目 A 的接口" })).isError).toBe(false);
    expect((await getSource(app, s.id)).spaceId).toBe("personal");
    expect((await homingOverview(app)).undecided[0]).toMatchObject({ id: s.id, verdict: "proposed", suggested: ["project-a"] });
  });
});

describe("working files follow the work", async () => {
  it("writes into the item's space from a personal run, moves older files along, and leaves files the owner put back", async () => {
    const app = await setup();
    const item = await upsertItem(app, undefined, { spaceId: "project-a", kind: "todo", title: "退款对账" });
    const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "对账", input: { itemId: item.id } });
    expect(await matterSpace(app, r.id, "personal")).toMatchObject({ space: "project-a" });
    const earlier = await writeWorkFile(app, { spaceId: "personal", path: "recon/progress", text: "第一批" });
    const ctx: ToolContext = { userId: "owner", app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "assistant" };
    const res = await callTool(ctx, "write_file", { path: "recon/progress", content: "第二批", mode: "append" });
    expect(res.text).toContain("跟着事项「退款对账」");
    expect(await getSource(app, earlier.id)).toMatchObject({ spaceId: "project-a" });
    expect(await sourceText(app, earlier.id)).toContain("第一批");
    // Asked for the personal space: stays there.
    await callTool(ctx, "write_file", { path: "notes/mine", content: "自己的", space: "personal" });
    expect((await all<{ space_id: string }>(app.db, "select space_id from sources where uri = 'work/notes/mine'"))[0].space_id).toBe("personal");
    // A run about two spaces names none.
    const two = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "两件事", input: { itemId: item.id, conversationId: "c1" } });
    await run(app.db, "insert into conversations(id, space_id, title, created_at, updated_at) values('c1', 'project-b', '项目 B', ?, ?)", now(), now());
    await run(app.db, "delete from run_scope where run_id = ?", two.id);
    expect(await matterSpace(app, two.id, "personal")).toBeNull();
    expect(await getRun(app, two.id)).toBeTruthy();
  });

  it("moves earlier working files of a business item out of the personal space each night; one moved back stays", async () => {
    const app = await setup();
    const item = await upsertItem(app, undefined, { spaceId: "project-b", kind: "todo", title: "上线检查" });
    const f = await writeWorkFile(app, { spaceId: "personal", path: "launch/check", text: "清单", links: { item: item.id } });
    expect(await followWorkFiles(app)).toBe(1);
    expect((await getSource(app, f.id)).spaceId).toBe("project-b");
    expect((await homingOverview(app)).moved[0]).toMatchObject({ sourceId: f.id, mode: "follow", returnable: true });
    await returnSource(app, f.id);
    expect((await getSource(app, f.id)).spaceId).toBe("personal");
    expect(await followWorkFiles(app)).toBe(0);
  });
});

describe("citations readers cannot open", async () => {
  it("goes by the space's readers, resolves merged duplicates, and sends personal ones to be judged first", async () => {
    const app = await setup();
    const mine = await kept(app, "doc/mine", "退款方案草稿");
    const own = (await upsertSource(app, { spaceId: "project-a", kind: "doc", uri: "doc/own", title: "项目 A 文档", text: "正文" })).id;
    const other = (await upsertSource(app, { spaceId: "project-b", kind: "doc", uri: "doc/other", title: "项目 B 文档", text: "正文" })).id;
    await run(app.db, "insert into source_aliases(alias_id, source_id, reason, created_at) values('s_old', ?, 'merge', ?)", mine, now());
    await page(app, "project-a", "refund", ["s_old", own, other]);
    // Only the owner reads project A: nothing is out of reach.
    expect((await citationReach(app, "project-a", "owner")).entries).toHaveLength(0);
    await createUser(app, { id: "colleague", name: "小王" });
    await addMember(app, "project-a", "colleague", "reader");
    const r = await citationReach(app, "project-a", "owner");
    expect(r.readers.sort()).toEqual(["colleague", "owner"]);
    expect(r.entries.map((e) => [e.sourceId, e.blocked, e.rejudgeable]).sort()).toEqual([[mine, ["colleague"], true], [other, ["colleague"], false]].sort());
    // The colleague asking sees no title of what they may not read.
    expect((await citationReach(app, "project-a", "colleague")).entries.every((e) => e.title === "")).toBe(true);
    expect(await queueUnreachable(app, "project-a", "owner")).toEqual({ queued: 1, found: 1 });
    expect(await one<{ priority: number; source_id: string }>(app.db, "select priority, source_id from archive_recheck")).toEqual({ priority: 0, source_id: mine });
    // Readable once it is filed into project A.
    await moveSource(app, mine, "project-a", "本人指定");
    expect((await citationReach(app, "project-a", "owner")).entries.map((e) => e.sourceId)).toEqual([other]);
  });
});

describe("a moved source is still found", async () => {
  it("search, reading and citations by id follow it into the new space; a recapture reaches the same original", async () => {
    const app = await setup();
    const s = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://example.com/refund", title: "退款对账说明", text: "退款对账每天凌晨跑一次", archive: true });
    await page(app, "project-a", "x", [s.id]);
    await moveSource(app, s.id, "project-a", "旁证都指向项目 A", "ai");
    const inA = await search(app, "退款对账", { userId: "owner", spaces: ["project-a"] });
    expect(inA.some((h) => h.sourceId === s.id)).toBe(true);
    const inPersonal = await search(app, "退款对账", { userId: "owner", spaces: ["personal"] });
    expect(inPersonal.some((h) => h.sourceId === s.id)).toBe(false);
    expect((await readSource(app, s.id)).source.spaceId).toBe("project-a");
    expect((await citationReach(app, "project-a", "owner")).citedSources).toBe(1);
    const again = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://example.com/refund", title: "退款对账说明", text: "退款对账每天凌晨两点跑一次", archive: true });
    expect(again.id).toBe(s.id);
    expect((await getSource(app, s.id)).spaceId).toBe("project-a");
    expect(await all(app.db, "select id from sources where uri = 'https://example.com/refund'")).toHaveLength(1);
    // Not waiting for the archivist again for the new text: the AI's decision stands.
    expect(await sourceRoute(app, s.id)).toMatchObject({ mode: "ai", pending: 0 });
  });
});

describe("the check on a busy server", () => {
  it("runs once at a time in the background, reports progress, and stops at its time limit to carry on next time", async () => {
    const app = await setup();
    for (let i = 0; i < 30; i++) {
      const id = await kept(app, `doc/many-${i}`);
      await page(app, "project-a", `many-${i}`, [id]);
    }
    const both = [startSweep(app, { budget: 5 }), startSweep(app)], report = await sweepHoming(app);
    expect((await Promise.all(both)).map((r) => r.started)).toEqual([true, false]);
    expect(report.queued).toBe(5);
    expect((await homingOverview(app)).progress).toMatchObject({ running: false, phase: "完成" });
    // No time at all: nothing is handed over, the queue is kept for the next check.
    expect(await sweepHoming(app, { budget: 5, maxMs: 0 })).toMatchObject({ stopped: true, queued: 0, left: 25 });
  });

  it("reads older messages for document links in batches, so the archivist sees the chats that posted a document", async () => {
    const app = await setup();
    const s = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://tenant.larkoffice.com/docx/OLDLINKED0001", title: "旧文档", text: "正文" });
    // Captured before lark_doc_links existed.
    await run(app.db, "insert into lark_messages(message_id, chat_id, content, create_ms) values('old1', 'oc_old', '见 https://tenant.larkoffice.com/docx/OLDLINKED0001', 1)");
    expect((await archiveEvidence(app, s.id, { userId: "owner", scope: null })).linkedIn).toBeUndefined();
    const report = await sweepHoming(app);
    expect(report.links).toEqual({ read: 1, complete: true });
    expect((await archiveEvidence(app, s.id, { userId: "owner", scope: null })).linkedIn).toMatchObject([{ chat: "oc_old", messages: 1 }]);
  });
});

describe("one-to-one chats", () => {
  it("stay where they are: not queued when cited from a business space, not sent to the archivist on capture", async () => {
    const app = await setup();
    // A private chat with a colleague, all about project A, cited by a page of project A.
    const chat = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_private", title: "与 小王 的私聊", text: "[2026-03-04 10:00] 小王: 退款流程周四上线", meta: { chatId: "oc_private", chatKind: "p2p" }, archive: true });
    expect(await sourceRoute(app, chat.id)).toMatchObject({ mode: "fallback", pending: 0 });
    await page(app, "project-a", "refund", [chat.id]);
    // A group chat cited the same way is judged again; the private one is left alone.
    const group = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_group", title: "退款项目群", text: "[2026-03-04 10:00] 小王: 退款流程周四上线", meta: { chatId: "oc_group", chatKind: "group" } });
    await run(app.db, "insert into source_routes(source_id, origin_space, mode, reason, decision_hash, pending) values(?,?,?,?,?,0) on conflict(source_id) do update set mode = 'fallback', pending = 0", group.id, "personal", "fallback", "未命中归档规则，暂存个人空间", (await getSource(app, group.id)).hash);
    await page(app, "project-a", "refund-group", [group.id]);
    await collectRecheck(app);
    const queued = (await all<{ source_id: string }>(app.db, "select source_id from archive_recheck")).map((r) => r.source_id);
    expect(queued).toContain(group.id);
    expect(queued).not.toContain(chat.id);
    // New messages of the private chat keep it in the personal space, decided, without asking again.
    expect(await prepareArchive(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_private", title: "与 小王 的私聊", text: "更多", meta: { chatId: "oc_private", chatKind: "p2p" }, archive: true })).toMatchObject({ mode: "fallback", decided: true, input: { spaceId: "personal" } });
  });
});
