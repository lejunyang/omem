import { seqFilter, seqMap } from "../../../../src/core/seq.ts";
import { afterEach, expect, it } from "vitest";
import { setEmbedderForTests, embedPending, embedPendingMemories } from "../../../../src/context/search/vectors/embeddings.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { nearMemories } from "../../../../src/context/memory/passive.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { search } from "../../../../src/context/search/search.ts";
import { changeRange, type Range } from "../../../../src/context/shared/range.ts";
import { groupReadFor, planCopyRead } from "../../../../src/context/sources/intake/chat-copies.ts";
import { isEligible } from "../../../../src/context/sources/intake/homing.ts";
import { moveSource } from "../../../../src/context/sources/intake/archive.ts";
import { sourceShareProposalKind } from "../../../../src/context/sources/shared/provider.ts";
import { liveEntry } from "../../../../src/context/sources/shared/entries.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { workFacts } from "../../../../src/context/work/work-state-job.ts";
import { ownerNow } from "../../../../src/loops/chat/owner-now.ts";
import { weeklyTask } from "../../../../src/loops/supervise/weekly-report.ts";
import { pluginContext } from "../../../../src/kernel/modules/plugins/catalog/blocks.ts";
import { fedChanges, fedSearch, fedSource } from "../../../../src/kernel/peers/federation.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { standingLessons } from "../../../../src/kernel/agent/run/lessons.ts";
import { liveKept } from "../../../../src/kernel/agent/run/run-writes.ts";
import { resolveCitationsNow } from "../../../../src/kernel/channels/citations.ts";
import { forgetReaders, readerAccess } from "../../../../src/kernel/identity/chat-readers.ts";
import { sourceVisible } from "../../../../src/kernel/identity/visibility.ts";
import { answersAlone, readingForRun, type PrivateKind } from "../../../../src/kernel/identity/visibility/private.ts";
import { readShare } from "../../../../src/kernel/identity/shares.ts";
import { decideProposal, readProposalDetail, submitDraft, submitProposal } from "../../../../src/kernel/proposals/service.ts";
import { fakeEmbedder, testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(async () => {
  setEmbedderForTests(null);
  for (const app of apps.splice(0)) app.db.close();
  await new Promise<void>(r => setImmediate(r));
});

type App = Awaited<ReturnType<typeof testApp>>;
const WORD = "蓝鲸灯塔";
const DM = "oc_dm1", GROUP = "oc_group1";

/** 小王（writer）的个人空间：一段私聊，和由它写出的记忆、页面、事项、偏好；另有一条不靠它的记忆。 */
async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.webUrl = "https://omem.example.test/";
  for (const [id, name] of [["writer", "小王"], ["peer", "小林"]]) await createUser(app, { id, name });
  await createSpace(app, { id: "project-a", name: "项目 A" });
  await addMember(app, "project-a", "writer", "manager");
  await addMember(app, "project-a", "peer", "reader");
  const own = personalSpaceId("writer");
  const chat = (await upsertSource(app, { spaceId: own, kind: "chat", uri: `lark:${DM}`, title: `和小林的单聊${WORD}`, text: `[2026-12-01 09:00] 小林: ${WORD}的预算是三万 (om_d1)`, meta: { chatId: DM } })).id;
  await run(app.db, "insert into lark_messages(message_id, chat_id, content, create_ms, source_id, line, sender_id, sender_kind) values('om_d1', ?, ?, 1, ?, 1, 'ou_peer', 'user')", DM, `${WORD}的预算是三万`, chat);
  const ref = `src:${chat}#L1`;
  const memory = (await remember(app, { spaceId: own, kind: "fact", subject: "预算", content: `${WORD}的预算是三万`, sourceRefs: [ref] })).id;
  const preference = (await remember(app, { spaceId: own, kind: "preference", content: `提到${WORD}时先给结论`, sourceRefs: [ref], userId: "writer", createdBy: "user" })).id;
  const other = (await remember(app, { spaceId: own, kind: "fact", subject: "食堂", content: "食堂周五有面条", sourceRefs: [] })).id;
  const page = (await writePage(app, own, "budget", { meta: { title: `${WORD}预算` }, body: `# ${WORD}预算\n\n三万。[原话](${ref})` }, { commit: false })).id;
  const item = (await upsertItem(app, undefined, { spaceId: own, userId: "writer", title: `给${WORD}报预算`, sourceRefs: [ref] })).id;
  const conversation = (id: string, group: boolean | undefined, external: string | null, channel = external ? "lark" : "web") =>
    run(app.db, "insert into conversations(id, space_id, channel, title, external_id, settings, user_id, created_at, updated_at) values(?,?,?,?,?,?,'writer','2026-12-01','2026-12-01')", id, own, channel, id, external, JSON.stringify(group === undefined ? {} : { group }));
  await conversation("c_dm", false, DM);
  await conversation("c_group", true, GROUP);
  await conversation("c_web", undefined, null);
  const runs = (id: string, kind: string, input: object, o: { parent?: string; space?: string; user?: string } = {}) =>
    run(app.db, "insert into runs(id, kind, space_id, status, title, input, output, created_at, user_id, parent_id) values(?,?,?,'running',?,?,'{}','2026-12-02T10:00:00Z',?,?)", id, kind, o.space ?? own, id, JSON.stringify(input), o.user ?? "writer", o.parent ?? null);
  await runs("r_dm", "ask", { conversationId: "c_dm" });
  await runs("r_web", "ask", { conversationId: "c_web" });
  await runs("r_group", "ask", { conversationId: "c_group" });
  const set = (range: Range, kind: PrivateKind = "source", id = chat) => changeRange(app, "writer", kind, id, range);
  const tool = async (runId: string, name: string, args: object, userId = "writer") => (await callTool({ app, runId, userId, actor: "agent", role: "assistant", spaceId: userId === "owner" ? "personal" : own,
    spaces: userId === "owner" ? null : [own, "project-a"], tools: null, larkChats: null }, name, args)).text;
  return { app, own, chat, ref, memory, preference, other, page, item, runs, set, tool, conversation };
}
type Fixture = Awaited<ReturnType<typeof setup>>;

/** 助手能从哪些工具里读到这几样东西：检索、扫描、按 id 读、列表。 */
const ways = (f: Fixture): [string, string, object][] => [
  ["检索", "search", { query: WORD, space: "*" }], ["扫描", "scan", { terms: [WORD], space: "*" }],
  ["按 id 读材料", "read_source", { source: f.chat }], ["按 id 读记忆", "read_source", { source: `mem:${f.memory}` }], ["按消息读", "read_source", { source: "msg:om_d1" }],
  ["查记忆", "recall", { query: WORD, space: f.own }], ["列记忆", "recall", { space: f.own, subject: "预算" }],
  ["列材料", "list_sources", { space: f.own, recent_days: 30 }], ["列页面", "list_pages", { space: f.own }], ["读页面", "read_page", { page: `${f.own}/budget` }],
  ["列事项", "list_items", { space: f.own }], ["读事项", "read_item", { item_id: f.item }],
];
/** 读到的正文里有没有这段私聊的内容；偏好是例外，单独去掉。 */
const leaks = (text: string) => text.replaceAll(`提到${WORD}时先给结论`, "").includes(WORD) || text.includes("三万");

it("没设的照常：群里、私聊、网页里问都读得到，主人按实例开关能看", async () => {
  const f = await setup();
  for (const [name, tool, args] of ways(f)) for (const runId of ["r_group", "r_dm", "r_web"]) expect(leaks(await f.tool(runId, tool, args)), `${name} ${runId}`).toBe(true);
  expect(await sourceVisible(f.app, "owner", f.chat)).toBe(true);
});

it("设成仅私下：他私聊和网页里照常用，群里问、主人问、按 id 直接读都拿不到；改回来立刻恢复", async () => {
  const f = await setup();
  const change = await f.set("private");
  expect(change).toMatchObject({ sources: 1, memories: 1, pages: 1, items: 1, mixed: 0 });
  await f.runs("r_owner", "ask", { conversationId: "c_owner" }, { space: "personal", user: "owner" });
  await run(f.app.db, "insert into conversations(id, space_id, channel, title, settings, user_id, created_at, updated_at) values('c_owner','personal','web','x','{}','owner','x','x')");
  for (const [name, tool, args] of ways(f)) {
    for (const runId of ["r_dm", "r_web"]) expect(leaks(await f.tool(runId, tool, args)), `${name} ${runId}`).toBe(true);
    expect(leaks(await f.tool("r_group", tool, args)), `${name} 群里`).toBe(false);
    expect(leaks(await f.tool("r_owner", tool, args, "owner")), `${name} 主人`).toBe(false);
  }
  await f.set("mine");
  for (const [name, tool, args] of ways(f)) expect(leaks(await f.tool("r_group", tool, args)), `${name} 改回后`).toBe(true);
});

it("偏好来自仅私下的聊天也照样生效，不能设成仅私下；别的记忆按各自的来", async () => {
  const f = await setup();
  await f.set("private");
  const told = async (runId: string) => (await readingForRun(f.app, runId, () => standingLessons(f.app, f.own, "writer", ["assistant"], false))).text;
  expect(await told("r_group")).toContain(`提到${WORD}时先给结论`);
  expect(await told("r_dm")).toContain(`提到${WORD}时先给结论`);
  expect(await f.tool("r_group", "recall", { query: "食堂 面条", space: f.own })).toContain("食堂周五有面条");
  await expect(f.set("private", "memory", f.preference)).rejects.toThrow("一直跟着你");
});

it("主动带上的记忆：私聊里带，群里不带", async () => {
  const f = await setup();
  f.app.config.embeddings.provider = "local";
  setEmbedderForTests(fakeEmbedder());
  await embedPending(f.app);
  while (await embedPendingMemories(f.app)) {}
  await f.set("private");
  const near = (runId: string) => readingForRun(f.app, runId, () => nearMemories(f.app, { text: `${WORD}的预算是三万`, spaces: [f.own], userId: "writer", threshold: 0, limit: 10 }));
  expect((await near("r_dm")).map(h => h.memory.id)).toContain(f.memory);
  // 按意思找（向量）同样不给。
  const byMeaning = (runId: string) => readingForRun(f.app, runId, () => search(f.app, `${WORD}的预算是三万`, { userId: "writer", spaces: [f.own], routes: { fts: false, symbol: false, plugins: false } }));
  expect((await byMeaning("r_dm")).map(h => h.sourceId ?? h.id)).toEqual(expect.arrayContaining([f.chat, f.memory]));
  expect((await byMeaning("r_group")).map(h => h.sourceId ?? h.id).filter(id => [f.chat, f.memory, f.page].includes(id))).toEqual([]);
  const inGroup = (await near("r_group")).map(h => h.memory.id);
  expect(inGroup).not.toContain(f.memory);
  expect(inGroup).toContain(f.preference);
});

it("谁在听：群、群里派出的活、规则的群、替别人处理的都算别人；后台只在他自己的个人空间里算他自己", async () => {
  const f = await setup();
  const { app, runs } = f;
  await runs("r_child", "agent", { spec: "coder" }, { parent: "r_group" });
  await runs("r_child_dm", "agent", { spec: "coder" }, { parent: "r_dm", space: "project-a" });
  await runs("r_rule", "agent", { rule: { id: "x" }, lark: { chats: [GROUP] } });
  await runs("r_ingest", "ingest", { sourceIds: [f.chat] });
  await runs("r_team", "ingest", {}, { space: "project-a" });
  await runs("r_mention", "mention", { chatId: GROUP });
  await runs("r_guest", "guest", {});
  await runs("r_state", "work-state", {});
  await runs("r_weekly", "brief", { mode: "weekly" });
  await runs("r_daily", "brief", {});
  await runs("r_unknown", "ask", { conversationId: "c_unknown" });
  await f.conversation("c_unknown", undefined, "oc_unknown");
  const alone = (id: string) => answersAlone(app, id);
  expect(await seqFilter(["r_dm", "r_web", "r_child_dm", "r_ingest", "r_daily"], async id => !await alone(id))).toEqual([]);
  expect(await seqFilter(["r_group", "r_child", "r_rule", "r_team", "r_mention", "r_guest", "r_state", "r_weekly", "r_unknown", "r_none"], alone)).toEqual([]);
});

it("主人的网页：列表、检索、按 id 读、图谱都没有；本人的网页都有，并写明是哪一档", async () => {
  const f = await setup();
  await f.set("private");
  const server = await startServer(f.app, { port: 0, quiet: true });
  try {
    const token = await createApiToken(f.app, "writer", "test");
    const get = async (url: string, as: "owner" | "writer") => {
      const r = await server.inject({ url, ...(as === "writer" ? { remoteAddress: "192.0.2.7", headers: { authorization: `Bearer ${token}` } } : {}) });
      return { status: r.statusCode, body: r.body };
    };
    const lists = [`/api/sources?space=${f.own}`, `/api/sources/tree?space=${f.own}`, `/api/sources/paths?space=${f.own}`, `/api/memories?space=${f.own}`, `/api/memories?space=${f.own}&q=${encodeURIComponent(WORD)}`,
      `/api/wiki/${f.own}`, `/api/items?space=${f.own}`, `/api/search?q=${encodeURIComponent(WORD)}&space=${f.own}`];
    for (const url of lists) expect(leaks((await get(url, "owner")).body), url).toBe(false);
    for (const url of ["/api/home", "/api/graph", "/api/memory-recall-stats", `/api/lookup?id=${f.memory}`, `/api/lookup?id=${f.chat}`, `/api/lookup?id=${f.item}`]) expect(leaks((await get(url, "owner")).body), url).toBe(false);
    for (const url of [`/api/sources/${f.chat}`, `/api/memories/${f.memory}`, `/api/wiki/${f.own}/page/budget`, `/api/items/${f.item}`]) {
      expect((await get(url, "owner")).status, url).toBe(404);
      const mine = await get(url, "writer");
      expect(mine.status, url).toBe(200);
      expect(mine.body, url).toContain('"visibility":"private"');
    }
    expect(leaks((await get(lists[0], "writer")).body)).toBe(true);
    // 只有空间的主人能改；实例主人不行，也看不出有这份材料。
    const put = (as: "owner" | "writer", body: object) => server.inject({ method: "PUT", url: "/api/range", payload: body, ...(as === "writer" ? { remoteAddress: "192.0.2.7", headers: { authorization: `Bearer ${token}` } } : {}) });
    expect((await put("owner", { kind: "source", id: f.chat, range: "mine" })).statusCode).toBe(403);
    expect((await put("writer", { kind: "source", id: f.chat, range: "mine" })).json()).toMatchObject({ range: "mine", memories: 1, pages: 1, items: 1 });
    expect(await one(f.app.db, "select count(*) n from audit_events where actor = 'writer' and action in ('range.private', 'range.mine')")).toEqual({ n: 2 });
    expect(leaks((await get(lists[0], "owner")).body)).toBe(true);
  } finally { await server.close(); }
}, 60_000);

it("引用和分享链接：个人空间的内容链接到要登录的页面；仅私下的在群里连链接也没有，团队空间的照旧生成快照", async () => {
  const f = await setup();
  const team = (await remember(f.app, { spaceId: "project-a", kind: "fact", content: "发布在周二" })).id;
  const md = `结论。[记忆](mem:${f.memory}) [页面](wiki:${f.own}:budget) [团队](mem:${team})`;
  const [open] = await resolveCitationsNow(f.app, [md], { runId: "r_group" });
  expect(open).toContain(`https://omem.example.test/#/memory?id=${f.memory}`);
  expect(open).toContain(`https://omem.example.test/#/wiki/${f.own}/budget`);
  const token = /#\/share\/([\w-]{43})/.exec(open)![1];
  expect((await readShare(f.app, token))!.items).toMatchObject([{ kind: "memory", text: "发布在周二" }]);
  await f.set("private");
  const [group] = await resolveCitationsNow(f.app, [md], { runId: "r_group" });
  expect(group).toMatch(/^结论。\s*\[\(1\)\]\(https:\/\/omem\.example\.test\/#\/share\/[\w-]{43}\/0\)$/);
  expect((await resolveCitationsNow(f.app, [md], { runId: "r_dm" }))[0]).toContain(`#/memory?id=${f.memory}`);
});

it("写出来的跟来源走：仅私下的聊天写出的记忆、页面、事项从一开始就是；单独改过的不动，靠两份依据的不动", async () => {
  const f = await setup();
  const { app, own } = f;
  const second = (await upsertSource(app, { spaceId: own, kind: "doc", uri: "work-note:1", title: "另一份", text: "别的依据" })).id;
  const both = (await remember(app, { spaceId: own, kind: "fact", content: "两份材料都说到的事", sourceRefs: [f.ref, `src:${second}`] })).id;
  const kept = (await remember(app, { spaceId: own, kind: "fact", content: "他单独改成跟着我的", sourceRefs: [f.ref] })).id;
  await f.set("mine", "memory", kept);
  const at = async (table: string, id: string) => (await one<{ v: string }>(app.db, `select visibility v from ${table} where id = ?`, id))!.v;
  expect((await f.set("private")).mixed).toBe(1);
  expect([await at("memories", f.memory), await at("pages", f.page), await at("items", f.item), await at("memories", f.preference), await at("memories", both), await at("memories", kept)]).toEqual(["private", "private", "private", "space", "space", "space"]);
  // 之后写出来的。
  const later = (await remember(app, { spaceId: own, kind: "fact", content: "又说到一件事", sourceRefs: [f.ref] })).id;
  const pref = (await remember(app, { spaceId: own, kind: "preference", content: "回答先给结论", sourceRefs: [f.ref] })).id;
  const page = await writePage(app, own, "later", { meta: { title: "后来" }, body: `[依据](${f.ref})` }, { commit: false });
  const item = (await upsertItem(app, undefined, { spaceId: own, userId: "writer", title: "普通事项" })).id;
  expect(await at("items", item)).toBe("space");
  await upsertItem(app, item, { note: "私聊里又提到", sourceRefs: [f.ref] });
  expect([await at("memories", later), await at("memories", pref), page.meta.visibility, await at("items", item)]).toEqual(["private", "space", "private", "private"]);
  // 同一个会话的历史分页和里面发的文件也跟着。
  const month = (await upsertSource(app, { spaceId: own, kind: "chat", uri: `lark:${DM}@2026-11`, title: "上个月", text: "旧的" })).id;
  const file = (await upsertSource(app, { spaceId: own, kind: "doc", uri: `lark:${DM}/om_d1/a.pdf`, title: "附件", text: "附件" })).id;
  expect([await at("sources", month), await at("sources", file)]).toEqual(["private", "private"]);
  const back = await f.set("mine");
  expect(back.sources).toBe(3);
  expect(await seqMap(["sources", "memories", "pages", "items"], t => one(app.db, `select count(*) n from ${t} where visibility = 'private'`))).toEqual([{ n: 0 }, { n: 0 }, { n: 0 }, { n: 0 }]);
});

it("不写到别处：团队空间和别人名下的内容不能拿仅私下的当依据", async () => {
  const f = await setup();
  await f.set("private");
  await expect(() => upsertItem(f.app, undefined, { spaceId: "project-a", userId: "writer", title: "团队的事", sourceRefs: [f.ref] })).rejects.toThrow("设成了仅私下");
  expect(await f.tool("r_dm", "remember", { content: `${WORD}的预算是三万元，十二月定下的`, kind: "fact", space: "project-a", source_refs: [f.ref], distinct_from: [] })).toContain("设成了仅私下");
});

it("不参与自动归到团队空间，也移不走", async () => {
  const f = await setup();
  await run(f.app.db, "insert into source_routes(source_id, origin_space, mode, reason, pending) values(?,?,'fallback','',1)", f.chat, f.own);
  await f.set("private");
  expect(await one(f.app.db, "select pending from source_routes where source_id = ?", f.chat)).toEqual({ pending: 0 });
  expect(await isEligible(f.app, f.chat)).toBe(false);
  await expect(() => moveSource(f.app, f.chat, "project-a", "手动")).rejects.toThrow("先改成“跟着我”");
  await upsertSource(f.app, { spaceId: f.own, kind: "chat", uri: `lark:${DM}`, title: "和小林的单聊", text: "新的一行", meta: { chatId: DM }, archive: true });
  expect(await one(f.app.db, "select space_id s, visibility v from sources where id = ?", f.chat)).toEqual({ s: f.own, v: "private" });
});

it("提给团队：用到仅私下的先留成他自己的草稿并列出是哪几条，他提交后才交给别人；私聊的标出来", async () => {
  const f = await setup();
  const caller = { userId: "writer", runId: null };
  const share = (note = "") => submitProposal(f.app, caller, { kind: sourceShareProposalKind.id, input: { source: `src:${f.chat}`, to: { level: "space", spaceId: "project-a" }, content: { continuous: true }, note } });
  const plain = await share();
  expect(plain.state).toBe("pending");
  expect((await readProposalDetail(f.app, caller, plain.ref)).origins).toBeUndefined();
  // 等着决定时设成仅私下：没确认过，收回。
  expect(await f.set("private")).toMatchObject({ withdrawn: 1 });
  const draft = await share();
  expect(draft.state).toBe("draft");
  expect((await readProposalDetail(f.app, caller, draft.ref)).origins).toMatchObject({ items: [{ ref: `src:${f.chat}`, private: true }] });
  const memory = await submitProposal(f.app, caller, { kind: "memory.promote", input: { source: `mem:${f.memory}`, to: { level: "space", spaceId: "project-a" },
    content: { subject: "预算", content: `${WORD}十二月的预算上限是三万元`, kind: "fact", sourceRefs: [], excerpt: { start: 0, end: 4 } } } });
  expect(memory.state).toBe("draft");
  expect((await readProposalDetail(f.app, caller, memory.ref)).origins!.items!.map(o => o.ref)).toEqual([`mem:${f.memory}`, `src:${f.chat}`]);
  const sent = await submitDraft(f.app, caller, draft.ref, { version: draft.version });
  await decideProposal(f.app, caller, sent.ref, { action: "adopt", version: sent.version });
  const entry = (await liveEntry(f.app, f.chat, "project-a"))!;
  expect((await search(f.app, WORD, { userId: "peer", spaces: ["project-a"], entries: true })).map(h => h.sourceId)).toEqual([entry.id]);
  // 再设一次，分享收回。
  expect(await f.set("private")).toMatchObject({ unshared: 1 });
  expect(await liveEntry(f.app, f.chat, "project-a")).toBeNull();
  // 群里的助手不能替他提。
  await expect(readingForRun(f.app, "r_group", () => submitProposal(f.app, { userId: "writer", runId: "r_group" }, { kind: sourceShareProposalKind.id, input: { source: `src:${f.chat}`, to: { level: "space", spaceId: "project-a" }, content: { continuous: true } } }))).rejects.toThrow("来源不存在");
});

it("同一个会话里的别人，不再从他这一份读", async () => {
  const f = await setup();
  await run(f.app.db, "insert into identities(user_id, channel, external_id, created_at) values('peer', 'lark', 'ou_peer', 'x')");
  forgetReaders(f.app);
  expect(await readerAccess(f.app, "peer", f.chat)).toMatchObject({ kind: "chat" });
  await f.set("private");
  forgetReaders(f.app);
  expect(await readerAccess(f.app, "peer", f.chat)).toBeNull();
});

it("几个人都采集的群：仅私下的那一份只替他自己整理，不替别人读，别人的照常整理", async () => {
  const f = await setup();
  const { app } = f;
  await createUser(app, { id: "third", name: "小陈" });
  const line = "[2026-12-01 10:01] 小林: 项目 A 周三上线 (om_g1)";
  const copy = async (user: string) => (await upsertSource(app, { spaceId: personalSpaceId(user), kind: "chat", uri: `lark:${GROUP}`, title: "项目 A 群", text: line, meta: { chatId: GROUP, chatMode: "group", appendedFrom: 1 } })).id;
  const [his, hers, third] = await seqMap(["writer", "peer", "third"], copy);
  await f.set("private", "source", his);
  expect(await planCopyRead(app, his, 1)).toBeNull();
  expect(await groupReadFor(app, his, "writer")).toBeNull();
  expect(await planCopyRead(app, hers, 1, "r_hers")).toMatchObject({ read: [1] });
  expect(await planCopyRead(app, third, 1)).toMatchObject({ read: [], skipped: [{ by: "r_hers" }] });
});

it("近况不用仅私下的：聊天、文档、事项都不进", async () => {
  const f = await setup();
  const { app } = f;
  const chat = (await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_mine", title: "私事", text: "一行" })).id;
  await run(app.db, "insert into lark_messages(message_id, chat_id, content, create_ms, sender_kind) values('om_m1','oc_mine','一行',?,'owner')", Date.now());
  const item = (await upsertItem(app, undefined, { spaceId: "personal", title: "体检", sourceRefs: [`src:${chat}`] })).id;
  const facts = () => workFacts(app, { since: new Date(Date.now() - 86400_000).toISOString() });
  expect([(await facts()).chats.length, (await facts()).items.map(i => i.id)]).toEqual([1, [item]]);
  await changeRange(app, "owner", "source", chat, "private");
  expect([(await facts()).chats.length, (await facts()).items]).toEqual([0, []]);
});

it("别的服务和设备来搜、来同步：都不带走；已经同步过去的那份收回，改回来再给", async () => {
  const f = await setup();
  const { app, own } = f;
  const found = async () => (await fedSearch(app, "owner", { query: WORD })).map(h => h.id).sort();
  const last = async () => Object.fromEntries((await fedChanges(app, "owner", own, 0, 500)).changes.map(c => [c.id, c.op]));
  expect(await found()).toEqual([f.chat, f.memory, f.preference, f.page].sort());
  await f.set("private");
  expect(await found()).toEqual([f.preference]);
  await expect(() => fedSource(app, "owner", f.chat)).rejects.toThrow("没有共享");
  expect(await last()).toMatchObject({ [f.chat]: "delete", [f.memory]: "delete", [f.page]: "delete", [f.preference]: "upsert" });
  // 他自己的另一台设备来搜也一样：那边是谁在听，这里不知道。
  const mine = (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "work-note:mine", title: "自己的", text: "依据" })).id;
  const note = (await remember(app, { spaceId: "personal", kind: "fact", content: "星河码头的钥匙在抽屉里", sourceRefs: [`src:${mine}`] })).id;
  expect((await fedSearch(app, "owner", { query: "星河码头" })).map(h => h.id)).toEqual([note]);
  await changeRange(app, "owner", "memory", note, "private");
  expect(await fedSearch(app, "owner", { query: "星河码头" })).toEqual([]);
  await f.set("mine");
  expect(await last()).toMatchObject({ [f.chat]: "upsert", [f.memory]: "upsert", [f.page]: "upsert" });
});

it("直接去飞书重读：仅私下的会话，群里的运行读不了，按消息点名也一样；“本人此刻”也不提它的名字", async () => {
  const f = await setup();
  const { app } = f;
  const chat = (await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_mine", title: "和小林的单聊", text: "一行", meta: { chatId: "oc_mine" } })).id;
  await run(app.db, "insert into lark_messages(message_id, chat_id, content, create_ms, sender_kind) values('om_m1','oc_mine','一行',?,'owner')", Date.now());
  await f.runs("r_mine_group", "ask", { conversationId: "c_group" }, { space: "personal", user: "owner" });
  const read = (command: string[]) => f.tool("r_mine_group", "lark_read", { command }, "owner");
  const told = () => readingForRun(app, "r_mine_group", () => ownerNow(app));
  expect(await told()).toContain("最近一小时本人在这些会话里说过话");
  await changeRange(app, "owner", "source", chat, "private");
  expect(await read(["im", "+chat-messages-list", "--chat-id", "oc_mine"])).toContain("设成了仅私下");
  expect(await read(["im", "+messages-mget", "--message-ids", "om_m1"])).toContain("设成了仅私下");
  expect(await told()).not.toContain("最近一小时本人在这些会话里说过话");
});

it("插件取材料：主人用的插件拿不到别人仅私下的，本人的照常", async () => {
  const f = await setup();
  const env = { id: "probe", sourceSetting: "spaces", settings: () => ({ spaces: [f.own] }) } as unknown as Parameters<typeof pluginContext>[1];
  const titles = async (userId: string) => [...(await (await pluginContext(f.app, env, { userId, spaceId: "project-a", runId: null, actor: "user" })).materialSources!([f.chat])).keys()];
  expect([await titles("owner"), await titles("writer")]).toEqual([[f.chat], [f.chat]]);
  await f.set("private");
  expect([await titles("owner"), await titles("writer")]).toEqual([[], [f.chat]]);
});

it("周报不写仅私下的事项", async () => {
  const f = await setup();
  const item = (await upsertItem(f.app, undefined, { spaceId: "personal", title: "约体检" })).id;
  const task = () => weeklyTask(f.app, new Date(Date.now() - 86400_000).toISOString(), new Date().toISOString(), "2026-W52");
  expect(await task()).toContain("约体检");
  await changeRange(f.app, "owner", "item", item, "private");
  expect(await task()).not.toContain("约体检");
});

it("运行记录：读过仅私下内容的运行，主人只看到它跑过，看不到读了什么、答了什么；本人在群里也不能把那次运行翻出来", async () => {
  const f = await setup();
  await run(f.app.db, "update runs set status = 'done', output = ? where id = 'r_dm'", JSON.stringify({ answer: `${WORD}的预算是三万` }));
  for (const [seq, type, data] of [[1, "tool", { id: "t1", name: "read_source", status: "completed", output: `材料 ${f.chat} ${WORD}` }], [2, "text", { text: `${WORD}的预算是三万` }]] as const)
    await run(f.app.db, "insert into run_events(run_id, seq, at, type, data) values('r_dm', ?, 'x', ?, ?)", seq, type, JSON.stringify(data));
  const server = await startServer(f.app, { port: 0, quiet: true });
  try {
    const read = async () => (await server.inject({ url: "/api/runs/r_dm" }));
    expect(leaks((await read()).body)).toBe(true);
    await f.set("private");
    const now = await read();
    expect(now.statusCode).toBe(200);
    expect(leaks(now.body)).toBe(false);
    expect(now.json()).toMatchObject({ kept: true, run: { output: {} } });
    expect(await f.tool("r_group", "read_run", { run_id: "r_dm" })).toContain("仅私下");
    expect(leaks(await f.tool("r_web", "read_run", { run_id: "r_dm" }))).toBe(true);
    // 正在看的运行页：从读到它的那一刻起，后面的都不推给主人。
    const live = liveKept(f.app, "owner");
    expect([await live("r_dm", { data: {} }), await live("r_web", { data: { text: "先查一下" } }), await live("r_web", { data: { output: `材料 ${f.chat}` } }), await live("r_web", { data: { text: "三万" } })]).toEqual([true, false, true, true]);
    expect(await liveKept(f.app, "writer")("r_dm", { data: {} })).toBe(false);
  } finally { await server.close(); }
});
