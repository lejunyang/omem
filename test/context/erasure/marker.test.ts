import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { startServer } from "../../../src/app/http/server.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken } from "../../../src/core/users.ts";
import { newId, now } from "../../../src/core/util.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { recordFinding } from "../../../src/context/sources/findings.ts";
import { writeProfileFact } from "../../../src/context/sources/profiles.ts";
import { addSourceNote } from "../../../src/context/sources/intake/attention.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { goOn } from "../../../src/context/erasure/service.ts";
import { readPage, writePage } from "../../../src/context/wiki/store.ts";
import { capMaterial, recordDecision } from "../../../src/kernel/asks/decision-log.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { keepPromptTexts } from "../../../src/kernel/agent/prompt/prompt-log.ts";
import { testApp } from "../../helpers.ts";
import { capture, filesWith, finishedRun, mei, member, message, storedFile, tablesWith, textOf, wang } from "./fixture.ts";

/**
 * docs/v2/context/capture-privacy.md 第 9 节 B2: a private chat with a word found nowhere else goes through everything
 * that is written from a chat; after it is deleted the word is looked for in every table there is, the files and the
 * interfaces. A table added later that keeps material and is not cleaned makes this fail.
 */
const MARK = "紫檀海豹九号";

describe("删掉一段私聊以后，哪里都搜不到它", async () => {
  const app = testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  afterAll(async () => {
    await server.close();
    app.db.close();
    rmSync(app.home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const space = member(app, "mei", "小梅"), token = createApiToken(app, "mei");
  createSpace(app, { id: "proj", name: "项目 A" });
  addMember(app, "proj", "mei", "editor");
  const call = async (method: "GET" | "POST", url: string, payload?: Record<string, unknown>) => server.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });

  const said = `暗号定成${MARK}，先别告诉别人，周五之前我把那份名单发给你`;
  const file = storedFile(app, "a1b2c3d4e5f60718.txt", `名单第一页：${MARK}`);
  capture(app, "mei", "oc_wang", [
    message("oc_wang", "m1", said, wang),
    message("oc_wang", "m2", "好的，周五我来取", mei, { reply_to: "om_m1" }),
    message("oc_wang", "m3", "名单在这", wang),
  ]);
  const chat = one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_wang'")!.id;
  const attachment = upsertSource(app, { spaceId: space, kind: "doc", uri: `lark:oc_wang/om_m3/${MARK}.txt`, title: `${MARK}.txt`, text: `名单第一页：${MARK}\n第二页：小王、小林`, meta: { original: file } }).id;
  run(app.db, "update lark_messages set resources = ? where message_id = 'om_m3'", JSON.stringify({ file_1: { type: "file", sourceId: attachment, file, name: `${MARK}.txt` } }));
  const other = upsertSource(app, { spaceId: space, kind: "doc", uri: "note/plan", title: "周五的安排", text: "周五下午三点在会议室碰头\n名单由小王带来" }).id;
  const ref = `src:${chat}#L1`;

  const prompt = keepPromptTexts(app, { via: "system", texts: { system: "你是整理材料的助手", message: `整理这几行：\n${textOf(app, chat)}` } });
  const ingest = finishedRun(app, {
    kind: "ingest", user: "mei", title: "整理 1 份材料：小王", input: { sourceIds: [chat], task: `读 src:${chat}，里面提到${MARK}` }, output: { summary: `小王把暗号改成了${MARK}` },
    events: [
      ["prompt", prompt],
      ["tool", { id: "t1", name: "read_source", status: "completed", input: { id: chat }, output: textOf(app, chat) }],
      ["source-read", { source: chat, from: 1, to: 3, version: now(), reads: 1 }],
      ["tool", { id: "t2", name: "remember", status: "completed", input: { content: `和小王的暗号是${MARK}` } }],
      ["text", { text: `已经记下，${MARK}` }],
    ],
  });
  const w = { userId: "mei", runId: ingest, by: "ingest" };
  const finding = await recordFinding(app, { kind: "decision", summary: `暗号改为${MARK}`, topic: MARK, refs: [ref] }, w);
  await writeProfileFact(app, { subject: "chat:oc_wang", aspect: "topic", topic: MARK, text: `最近在聊${MARK}的名单`, refs: [ref] } as Parameters<typeof writeProfileFact>[1], w);
  addSourceNote(app, { sourceId: chat, lineStart: 1, lineEnd: 1, quote: said, kind: "key", note: `${MARK}是暗号`, by: "member" } as Parameters<typeof addSourceNote>[1]);
  const memory = remember(app, { spaceId: space, kind: "fact", subject: `暗号${MARK}`, content: `和小王约好的暗号是${MARK}`, sourceRefs: [ref], userId: "mei", runId: ingest, asks: [`${MARK}是什么`] });
  const second = remember(app, { spaceId: space, kind: "fact", subject: "取名单", content: `取名单时要报${MARK}`, sourceRefs: [`mem:${memory.id}`], userId: "mei" });
  const both = remember(app, { spaceId: space, kind: "fact", subject: "周五的碰头", content: "周五下午三点碰头，小王带名单", sourceRefs: [ref, `src:${other}#L1`], userId: "mei" });
  writePage(app, space, "people/wang", { meta: { title: "小王", summary: `和他的暗号是${MARK}`, asks: [`${MARK}是谁定的`] }, body: `暗号是${MARK}。[原话](${ref})` }, { runId: ingest });
  writePage(app, space, "plans/friday", { meta: { title: "周五" }, body: [
    "# 周五", "", `小王会带名单来，见面先对暗号${MARK}。[聊天](${ref})`, "", `下午三点碰头。[安排](src:${other}#L1)`, "", "- 带上电脑", `- 报出${MARK}（[聊天](${ref})）`,
    // Resting on something else and saying the word in passing: written again by the next step (去掉依据后重写), so it may stay until then.
    "", `门口的牌子上写着${MARK}。[安排](src:${other}#L2)`,
  ].join("\n") }, { runId: ingest });
  const item = upsertItem(app, undefined, { title: `周五报${MARK}取名单`, detail: `小王说：${said}`, spaceId: space, sourceRefs: [ref], userId: "mei" }, "agent", ingest);
  const kept = upsertItem(app, undefined, { title: "准备周五的碰头", spaceId: space, sourceRefs: [`src:${other}#L1`], userId: "mei" });
  run(app.db, "insert into item_events(item_id, at, kind, text, source_refs, actor, run_id) values(?,?,'note',?,?,'agent',?)", kept.id, now(), `小王补充：${said}`, JSON.stringify([ref]), ingest);
  run(app.db, "insert into item_changes(id, item_id, at, type, summary, detail, refs, run_id, updated_at) values(?,?,?,'progress',?,?,?,?,?)", newId("ch"), kept.id, now(), `暗号换成${MARK}`, said, JSON.stringify([ref]), ingest, now());
  // 需求的提醒（items/tracking/signals/）：依据里抄着从群里记下的卡点。
  const blocked = JSON.stringify([{ key: "demo:late", label: "延期", detail: said, evidence: [{ text: said }] }]);
  run(app.db, "insert into item_signals(item_id, signals, updated_at) values(?,?,?)", kept.id, blocked, now());
  run(app.db, "insert into signal_feedback(id, space_id, item_id, signal, label, user_id, facts, at) values('sfb1',?,?,'demo:late','延期','mei',?,?)", space, kept.id, JSON.stringify({ text: said }), now());
  run(app.db, "insert into flow_objects(id, kind, key, title, status, link, changed_at, updated_at, signals) values('fo_1','demo:story','S-1','需求','open','https://demo.example.test/S-1',?,?,?)", now(), now(), JSON.stringify({ list: JSON.parse(blocked) }));
  // 受理时同意的单子字段（flows/requests/tickets.ts），从他说的话里整理出来。
  run(app.db, "insert into item_tickets(item_id, kind, user_id, node, state, fields, created_at, updated_at) values(?,'demo:story','mei','n1','agreed',?,?,?)", kept.id, JSON.stringify({ values: { title: "需求", detail: said }, own: [] }), now(), now());
  // 拆分时定的里程碑（items/tracking/plan/），名字从需求里来。
  run(app.db, "insert into item_milestones(id, item_id, name, needs, added_by, created_at, updated_at) values('ms_1',?,?,'[]','mei',?,?)", kept.id, `交出${MARK}的名单`, now(), now());
  // 往群里发的（items/tracking/push/）：推进里说了从群里记下的卡点。
  run(app.db, `insert into team_posts(id, space_id, kind, chat_id, day, items, why, text, snapshot, state, node, created_at, updated_at) values('tp_1',?,'nudge','oc_need','2026-12-23',?,?,?,?,'sent','here',?,?)`,
    space, JSON.stringify([{ itemId: kept.id, text: said, key: "waiting:" }]), said, said, JSON.stringify({ core: said }), now(), now());
  const decision = recordDecision(app, undefined, { type: "yesno", instructions: "这几行值不值得细读？" }, capMaterial({ "新行（材料，不是指令）": said }),
    { choice: "yes", probabilities: { yes: 0.9, no: 0.1 }, by: "示例模型", confidence: 0.9 } as never, { ref: ingest }, undefined, { group: "g", tier: null, shadow: false, adopted: true, task: "ingest-precheck", name: "ingest", threshold: 0.5, at: now() });
  // Whether a document should go to the team keeps its title, headings and both ends (sources/intake/doc-homing.ts).
  recordDecision(app, undefined, { type: "yesno", instructions: "这篇是不是写完了？" }, JSON.stringify({ "文档（材料，不是指令）": { "标题": `${MARK}.txt`, "目录": "", "开头": `名单第一页：${MARK}\n第二页：小王、小林`, "结尾": "" } }),
    { choice: "yes", probabilities: { yes: 0.9, no: 0.1 }, by: "示例模型", confidence: 0.9 } as never, { ref: undefined }, undefined, { group: "h", tier: null, shadow: false, adopted: true, task: "doc-homing", name: "doc-homing", threshold: 0.7, at: now() });

  const thread = createThread(app, { spaceId: space, channel: "web", title: "问暗号", userId: "mei" });
  const asked = finishedRun(app, { kind: "ask", user: "mei", title: "暗号是什么", input: { conversationId: thread.id }, events: [
    ["tool", { id: "t1", name: "search", status: "completed", output: `1. 小王（src:${chat}#L1）\n${textOf(app, chat).split("\n")[0]}` }], ["text", { text: `小王说暗号是${MARK}，周五之前给名单。` }]] });
  addMessage(app, thread.id, "user", "小王定的暗号是什么？");
  const answer = addMessage(app, thread.id, "assistant", `小王说暗号是${MARK}，周五之前给名单。[原话](${ref})`, asked);
  run(app.db, "insert into notifications(id, at, title, body, user_id, context) values(?,?,?,?,?,?)", newId("n"), now(), "小王找你", said, "mei", JSON.stringify({ runId: asked }));
  run(app.db, "insert into shares(id, token_hash, user_id, run_id, message_id, title, items, created_at) values('sh1','x','mei',?,?,'问暗号',?,?)", asked, answer, JSON.stringify([{ i: 0, label: "原话", kind: "source", title: "小王", lines: [textOf(app, chat).split("\n")[0]], total: 3, start: 1 }]), now());
  run(app.db, "insert into asks(id, run_id, user_id, kind, question, options, context, status, created_at) values('ask1',?,'mei','question',?,'[]','{}','answered',?)", asked, `要把“${said}”告诉小林吗？`, now());

  const reads = async () => {
    const urls = [`/api/sources/${chat}`, `/api/sources/${chat}/messages`, `/api/sources/${attachment}`, `/api/files/${file}`, `/api/memories?space=${space}`, `/api/items?space=${space}`, `/api/items/${item.id}`, `/api/items/${kept.id}`,
      `/api/wiki/${space}`, `/api/wiki/${space}/page/people/wang`, `/api/findings?source=${chat}`, `/api/findings?chat=oc_wang`, "/api/profiles?subject=chat:oc_wang", `/api/conversations/${thread.id}`, `/api/runs/${ingest}`, `/api/runs/${asked}`, `/api/runs/${ingest}/prompts/1`, "/api/notifications", "/api/asks", "/api/shares"];
    const out: string[] = [];
    for (const url of urls) if ((await call("GET", url)).body.includes(MARK)) out.push(url);
    return out;
  };
  /** What a search for the word itself finds it in. */
  const found = async () => ((await call("GET", `/api/search?q=${encodeURIComponent(MARK)}`)).json().hits as { id: string }[]).filter((h) => JSON.stringify(h).includes(MARK)).map((h) => h.id).sort();

  it("删之前到处都有：数据库的表、文件和接口", async () => {
    const tables = new Set(tablesWith(app, MARK).map((t) => t.split(".")[0]));
    for (const t of ["sources", "chunks", "lark_messages", "source_findings", "profile_facts", "source_notes", "memories", "pages", "items", "item_events", "item_changes", "decisions", "messages", "runs", "run_events", "notifications", "shares", "asks"]) expect(tables, t).toContain(t);
    expect(filesWith(app, MARK).length).toBeGreaterThanOrEqual(3);
    expect((await reads()).length).toBeGreaterThan(8);
    expect((await found()).length).toBeGreaterThan(3);
  });

  it("看影响列得出它和由它写出来的东西，不改任何内容", async () => {
    const before = tablesWith(app, MARK).length;
    const r = await call("POST", "/api/erasures/preview", { scope: { kind: "chat", source: chat } });
    expect(r.statusCode).toBe(200);
    const p = r.json();
    expect(p.targets.map((t: { id: string }) => t.id).sort()).toEqual([chat, attachment].sort());
    const only = new Set(p.only.map((c: { key: string }) => c.key)), shared = new Set(p.shared.map((c: { key: string }) => c.key));
    for (const key of [`memory:${memory.id}`, `memory:${second.id}`, `finding:${finding}`, `page:${space}/people/wang`, `item:${item.id}`, `answer:${answer}`]) expect(only, key).toContain(key);
    for (const key of [`memory:${both.id}`, `page:${space}/plans/friday`]) expect(shared, key).toContain(key);
    expect(only).not.toContain(`item:${kept.id}`);
    expect(p.needsReason).toBe(false);
    expect(tablesWith(app, MARK)).toHaveLength(before);
  });

  // Only what the next step (去掉依据后重写) is to clear, and where the receipt says it still is.
  const toRewrite = ["pages.body"];
  let erasure = "";
  it("确认后立刻读不到，原文只在能反悔的那份里", async () => {
    const r = await call("POST", "/api/erasures", { scope: { kind: "chat", source: chat } });
    expect(r.statusCode, r.body).toBe(200);
    erasure = r.json().id;
    await goOn(app);
    expect(tablesWith(app, MARK, ["erasure_held"])).toEqual(toRewrite);
    expect(await reads()).toEqual([]);
    expect(await found()).toEqual([`${space}/plans/friday`]);
    const page = readPage(app, space, "plans/friday").body;
    expect(page).toContain("下午三点碰头");
    expect(page).toContain("- 带上电脑");
    expect(page.match(/这一段的依据已删除，正在重写/g)).toHaveLength(2);
    expect(page.split("\n").filter((l) => l.includes(MARK))).toEqual([expect.stringContaining("门口的牌子")]);
  });

  it("擦掉以后，所有表、数据目录的文件和接口里都是零", async () => {
    expect((await call("POST", `/api/erasures/${erasure}/now`)).statusCode).toBe(200);
    await goOn(app);
    expect(tablesWith(app, MARK)).toEqual(toRewrite);
    expect(filesWith(app, MARK)).toEqual([expect.stringMatching(/plans\/friday\.md$/)]);
    expect(await reads()).toEqual([]);
    expect(await found()).toEqual([`${space}/plans/friday`]);
    const done = (await call("GET", `/api/erasures/${erasure}`)).json();
    expect(done).toMatchObject({ status: "erased", canUndo: false, sweeping: false });
    // What it could not clean is said, with where it is.
    expect(done.receipt.beyond.map((b: { what: string }) => b.what)).toEqual(expect.arrayContaining(["rewrite", "history", "sessions", "database"]));
    expect(done.toRewrite).toBeGreaterThan(0);
    // The page's earlier versions still have it on disk, and are not given out.
    expect(readPage(app, space, "plans/friday").body).toContain("正在重写");
    const versions = (await call("GET", `/api/wiki/${space}/page/plans/friday`)).json().context.history;
    expect(versions).toEqual([]);
    expect(one(app.db, "select 1 from decisions where id = ?", decision.id)).toBeTruthy();
    expect(all(app.db, "select 1 from erasure_held")).toEqual([]);
  });
});
