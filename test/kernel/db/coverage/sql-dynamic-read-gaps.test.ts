import { afterEach, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { testApp } from "../../../helpers.ts";
import { run } from "../../../../src/core/db.ts";
import { memoryTags, memorySubjects } from "../../../../src/context/memory/store.ts";
import { unreviewedMemories } from "../../../../src/context/memory/quality.ts";
import { ownFolderNote } from "../../../../src/context/memory/folders.ts";
import { pendingAsks } from "../../../../src/context/search/asks/asks-backfill.ts";
import { createCard, listCards, studyStats } from "../../../../src/loops/learn/cards.ts";
import { holidayYear, sourceKey } from "../../../../src/kernel/runs/holidays.ts";
import { listIncidents } from "../../../../src/kernel/base/diagnostics/incidents.ts";
import { createRun, runUser, runAis, reviewRounds, queueReason } from "../../../../src/kernel/agent/run/runs.ts";
import { createThread, listThreads } from "../../../../src/kernel/agent/session/threads.ts";
import { createUser, createApiToken, listApiTokens } from "../../../../src/core/users.ts";
import { listCases } from "../../../../src/loops/improve/evals/cases.ts";
import { pendingCandidates } from "../../../../src/context/items/work/auto.ts";
import { relationCandidates } from "../../../../src/kernel/identity/space-candidates.ts";
import { nightlyQuestionCandidates } from "../../../../src/context/wiki/questions.ts";
import { testsOf } from "../../../../src/context/items/work/req-tests.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { boardLarkDocument } from "../../../../src/adapters/channels/lark/board-lark-read.ts";
import { listConversationProposals } from "../../../../src/loops/mocks/proposals.ts";
import { listReviews } from "../../../../src/loops/flows/review.ts";
import { listBrowserWatches } from "../../../../src/adapters/remote/watch/watches.ts";
import { readableSourceIds } from "../../../../src/kernel/identity/visibility.ts";
import { triggerers } from "../../../../src/kernel/runs/run-trigger.ts";
import { itemWork } from "../../../../src/context/items/work/work.ts";
import { busyElsewhere } from "../../../../src/context/items/notice.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { nameIds } from "../../../../src/kernel/asks/notify.ts";
import { newId } from "../../../../src/core/util.ts";
import { missingResources } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const fixture = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(() => { for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });
const at = "2026-01-01T00:00:00.000Z";

it("记忆目录元数据和待复核清单只读取相应空间，待补问法不计失效记忆", async () => {
  const app = await fixture();
  await run(app.db, `insert into memories(id,space_id,kind,subject,content,status,tags,agent,folder,created_by,created_at,updated_at)
    values('example-memory','personal','fact','示例主题','示例事实','active','["example"]','assistant','example','agent',?,?),
    ('inactive-memory','personal','fact','失效主题','失效事实','superseded','["inactive"]','assistant','example','agent',?,?)`, at, at, at, at);
  expect(await memoryTags(app)).toEqual([{ tag: "example", n: 1 }]);
  expect(await memoryTags(app, "personal")).toEqual(await memoryTags(app));
  expect(await memoryTags(app, undefined, [])).toEqual([]);
  expect(await memorySubjects(app, "personal")).toEqual([{ subject: "示例主题", n: 1 }]);
  expect((await unreviewedMemories(app)).map(m => m.id)).toEqual(["example-memory"]);
  expect(await unreviewedMemories(app, "missing")).toEqual([]);
  expect(await ownFolderNote(app, "assistant", 12, ["personal"])).toContain("example（1 条）");
  expect(await ownFolderNote(app, "assistant", 12, [])).toBe("");
  expect(await pendingAsks(app, null)).toEqual({ pages: 0, memories: 1 });
  expect(await pendingAsks(app, [])).toEqual({ pages: 0, memories: 0 });
});

it("学习卡片列表和统计按使用者筛选，另一使用者的卡片留在自己的范围", async () => {
  const app = await fixture(); await createUser(app, { id: "reader", name: "示例用户" });
  const card = (await createCard(app, { spaceId: "personal", userId: "owner", front: "示例问题", back: "示例答案" })).card;
  await createCard(app, { spaceId: "personal-reader", userId: "reader", front: "另一问题", back: "另一答案" });
  expect((await listCards(app, { userId: "owner" })).map(c => c.id)).toEqual([card.id]);
  expect(await listCards(app, { userId: "owner", spaceId: "personal-reader" })).toEqual([]);
  expect((await studyStats(app, { userId: "owner" })).total).toBe(1);
});

it("日历只读缓存区分已有日期和未抓取来源，异常列表支持时间和类型筛选", async () => {
  const app = await fixture(), calendar = app.config.workHours.calendars[0];
  const source = { kind: "json" as const, url: "https://example.test/calendar.json", format: "list" as const };
  calendar.holidays.sources = [source]; const key = sourceKey(source);
  await run(app.db, "insert into holiday_days(source_key,date,off,name,fetched_at) values(?,'2026-01-01',1,'示例假期',?)", key, at);
  const cached = await holidayYear(app, calendar.id, 2026);
  expect(cached.days.get("2026-01-01")).toMatchObject({ off: true, name: "示例假期" });
  expect(cached.missing).toEqual([key]);
  expect(await listIncidents(app, { limit: 1 }, "owner")).toEqual([]);
  expect(await listIncidents(app, { area: "host", since: at, limit: 1 }, "owner")).toEqual([]);
});

it("运行模型、会话搜索和令牌列表只统计筛选范围内的数据", async () => {
  const app = await fixture(); await createUser(app, { id: "reader", name: "示例用户" });
  const r = await createRun(app, { userId: "owner", kind: "ask", title: "示例运行", spaceId: "personal" });
  await run(app.db, "update runs set ai=? where id=?", '{"profile":"example-ai","model":"example-model"}', r.id);
  expect(await runAis(app, { visibleTo: { userId: "owner", spaces: ["personal"] } })).toEqual([{ profile: "example-ai", label: "example-ai", runs: 1, models: [{ model: "example-model", label: "example-model", value: "example-ai · example-model", runs: 1 }] }]);
  expect(await runAis(app, { visibleTo: { userId: "owner", spaces: [] } })).toEqual([]);
  const thread = await createThread(app, { channel: "web", spaceId: "personal", userId: "owner", title: "example-thread" });
  expect((await listThreads(app, { channel: "web", spaceId: "personal", query: "example", userId: "owner" })).map(t => t.id)).toEqual([thread.id]);
  expect(await listThreads(app, { query: "missing" })).toEqual([]);
  await createApiToken(app, "owner", "example-owner"); await createApiToken(app, "reader", "example-reader");
  expect((await listApiTokens(app)).map(t => t.label).sort()).toEqual(["example-owner", "example-reader"]);
  expect((await listApiTokens(app, "reader")).map(t => t.label)).toEqual(["example-reader"]);
});

it("空知识库的候选和测试结果读查询保持空，不生成候选或评测任务", async () => {
  const app = await fixture();
  expect(await listCases(app, { userId: "owner", status: "all", tag: "example", q: "sample" })).toEqual([]);
  expect(await pendingCandidates(app, "owner")).toEqual([]);
  expect(await relationCandidates(app)).toEqual([]);
  expect(await nightlyQuestionCandidates(app, "2026-12-06")).toEqual([]);
  expect((await testsOf(app, ["missing-node"])).size).toBe(0);
});

it("转交读取前按归档文档和空间校验范围，只返回已登记的规范链接", async () => {
  const app = await fixture();
  const urls = ["https://tenant.larkoffice.com/docx/ExampleDoc", "https://tenant.larkoffice.com/wiki/ExampleWiki"];
  for (const url of urls) await upsertSource(app, { spaceId: "personal", kind: "doc", uri: url, title: "示例文档", text: "示例正文" });
  const context = { app, runId: null, spaceId: "personal", userId: "owner", actor: "agent" as const, spaces: ["personal"], tools: null };
  for (const url of urls) {
    expect(await boardLarkDocument(context, url)).toBe(url);
    await expect(() => boardLarkDocument({ ...context, spaces: [] }, url)).rejects.toThrow("不在本次任务能读的空间内");
  }
});

it("各类只读清单保持会话和空间边界，工作记录只返回关联编码运行", async () => {
  const app = await fixture();
  expect(await listConversationProposals(app, "example-thread", ["personal"], "example-set")).toEqual([]);
  expect(await listReviews(app, { userId: "owner", spaces: ["personal"], flowId: "example-flow" })).toEqual([]);
  expect(await listBrowserWatches(app, "owner", "https://example.test/")).toEqual([]);
  const source = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "example:visible", title: "示例材料", text: "示例正文" });
  expect([...await readableSourceIds(app, "owner", [source.id], "personal")]).toEqual([source.id]);
  expect([...await readableSourceIds(app, "owner", [source.id], "missing")]).toEqual([]);
  expect(await triggerers(app, { visibleTo: "owner" })).toEqual([]);
  const item = await upsertItem(app, undefined, { title: "示例事项", spaceId: "personal" });
  const coding = await createRun(app, { userId: "owner", kind: "code", title: "示例交办", spaceId: "personal", input: { itemId: item.id } });
  await run(app.db, "insert into item_materials(item_id,kind,ref,created_at) values(?,'run',?,?)", item.id, coding.id, at);
  expect(await itemWork(app, item)).toHaveLength(1);
  expect(await itemWork(app, { id: "other-item", title: "另一事项" })).toEqual([]);
  expect(await busyElsewhere(app, "owner", coding.id, item.id, [])).toBeNull();
});

it("通知中的对象名称和评审轮次只读查询保留名称与可见范围", async () => {
  const app = await fixture(), contextId = newId("ctx");
  const item = await upsertItem(app, undefined, { title: "示例事项", spaceId: "personal" });
  const root = await createRun(app, { userId: "owner", kind: "ask", title: "示例运行", spaceId: "personal" });
  const review = await createRun(app, { userId: await runUser(app, root.id), kind: "review", title: "示例评审", spaceId: "personal", parentId: root.id });
  await run(app.db, "insert into listen_contexts(id,user_id,space_id,name,kind,created_at,updated_at) values(?,'owner','personal','示例关注','place',?,?)", contextId, at, at);
  const named = await nameIds(app, `${contextId} ${item.id} ${root.id}`, "owner");
  for (const title of ["示例关注", "示例事项", "示例运行"]) expect(named).toContain(title);
  const rounds = await reviewRounds(app, [root.id], { userId: "owner", spaces: ["personal"] });
  expect(rounds.rounds.map(r => r.id)).toEqual([root.id]);
  expect(rounds.children.get(root.id)?.map(r => r.id)).toEqual([review.id]);
  expect((await reviewRounds(app, [root.id], { userId: "owner", spaces: [] })).rounds).toEqual([]);
  expect(await queueReason(app, root)).toContain("空位");
});

it("缺失资源读查询合并消息行和旧材料，按群筛选且不下载资源", async () => {
  const app = await fixture();
  await run(app.db, `insert into lark_messages(message_id,chat_id,sender_id,sender_name,sender_kind,msg_type,content,create_ms)
    values('om_example','oc_example','example','示例','owner','text','[Image: img_example]',?)`, Date.parse(at));
  await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_other", title: "示例旧材料", text: "[2026-01-01 00:00] 示例: [Image: img_orphan] (om_orphan)" });
  expect(await missingResources(app)).toEqual([{ messageId: "om_example", key: "img_example" }, { messageId: "om_orphan", key: "img_orphan" }]);
  expect(await missingResources(app, ["oc_example"])).toEqual([{ messageId: "om_example", key: "img_example" }]);
});
