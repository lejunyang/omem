import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { startServer } from "../../../src/app/http/server.ts";
import "../../../src/kernel/agent/jobs.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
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
import { startWorker, stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { readPage, writePage } from "../../../src/context/wiki/store.ts";
import { addCheck, noteRevised } from "../../../src/kernel/agent/answer/check/store.ts";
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
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  afterAll(async () => {
    stopWorker();
    await server.close();
    app.db.close();
    rmSync(app.home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  const space = await member(app, "mei", "小梅"), token = await createApiToken(app, "mei");
  await createSpace(app, { id: "proj", name: "项目 A" });
  await addMember(app, "proj", "mei", "editor");
  const call = async (method: "GET" | "POST", url: string, payload?: Record<string, unknown>) => server.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });

  const said = `暗号定成${MARK}，先别告诉别人，周五之前我把那份名单发给你`;
  const file = storedFile(app, "a1b2c3d4e5f60718.txt", `名单第一页：${MARK}`);
  await capture(app, "mei", "oc_wang", [
    message("oc_wang", "m1", said, wang),
    message("oc_wang", "m2", "好的，周五我来取", mei, { reply_to: "om_m1" }),
    message("oc_wang", "m3", "名单在这", wang),
  ]);
  const chat = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_wang'"))!.id;
  const attachment = (await upsertSource(app, { spaceId: space, kind: "doc", uri: `lark:oc_wang/om_m3/${MARK}.txt`, title: `${MARK}.txt`, text: `名单第一页：${MARK}\n第二页：小王、小林`, meta: { original: file } })).id;
  await run(app.db, "update lark_messages set resources = ? where message_id = 'om_m3'", JSON.stringify({ file_1: { type: "file", sourceId: attachment, file, name: `${MARK}.txt` } }));
  const other = (await upsertSource(app, { spaceId: space, kind: "doc", uri: "note/plan", title: "周五的安排", text: "周五下午三点在会议室碰头\n名单由小王带来" })).id;
  const ref = `src:${chat}#L1`;

  const prompt = keepPromptTexts(app, { via: "system", texts: { system: "你是整理材料的助手", message: `整理这几行：\n${await textOf(app, chat)}` } });
  const ingest = await finishedRun(app, {
    kind: "ingest", user: "mei", title: "整理 1 份材料：小王", input: { sourceIds: [chat], task: `读 src:${chat}，里面提到${MARK}` }, output: { summary: `小王把暗号改成了${MARK}` },
    events: [
      ["prompt", prompt],
      ["tool", { id: "t1", name: "read_source", status: "completed", input: { id: chat }, output: await textOf(app, chat) }],
      ["source-read", { source: chat, from: 1, to: 3, version: now(), reads: 1 }],
      ["tool", { id: "t2", name: "remember", status: "completed", input: { content: `和小王的暗号是${MARK}` } }],
      ["text", { text: `已经记下，${MARK}` }],
    ],
  });
  const w = { userId: "mei", runId: ingest, by: "ingest" };
  const finding = await recordFinding(app, { kind: "decision", summary: `暗号改为${MARK}`, topic: MARK, refs: [ref] }, w);
  await writeProfileFact(app, { subject: "chat:oc_wang", aspect: "topic", topic: MARK, text: `最近在聊${MARK}的名单`, refs: [ref] } as Parameters<typeof writeProfileFact>[1], w);
  await addSourceNote(app, { sourceId: chat, lineStart: 1, lineEnd: 1, quote: said, kind: "key", note: `${MARK}是暗号`, by: "member" } as Parameters<typeof addSourceNote>[1]);
  const memory = await remember(app, { spaceId: space, kind: "fact", subject: `暗号${MARK}`, content: `和小王约好的暗号是${MARK}`, sourceRefs: [ref], userId: "mei", runId: ingest, asks: [`${MARK}是什么`] });
  const second = await remember(app, { spaceId: space, kind: "fact", subject: "取名单", content: `取名单时要报${MARK}`, sourceRefs: [`mem:${memory.id}`], userId: "mei" });
  const both = await remember(app, { spaceId: space, kind: "fact", subject: "周五的碰头", content: "周五下午三点碰头，小王带名单", sourceRefs: [ref, `src:${other}#L1`], userId: "mei" });
  // Resting on something else too, and naming it.
  const named = await remember(app, { spaceId: space, kind: "agreement", subject: `见面报${MARK}`, content: `周五下午三点碰头，见面报${MARK}`, sourceRefs: [ref, `src:${other}#L1`], userId: "mei", asks: [`${MARK}什么时候用`, "周五几点碰头"] });
  await writePage(app, space, "people/wang", { meta: { title: "小王", summary: `和他的暗号是${MARK}`, asks: [`${MARK}是谁定的`] }, body: `暗号是${MARK}。[原话](${ref})` }, { runId: ingest });
  await writePage(app, space, "plans/friday", { meta: { title: "周五" }, body: [
    "# 周五", "", `小王会带名单来，见面先对暗号${MARK}。[聊天](${ref})`, "", `下午三点碰头。[安排](src:${other}#L1)`, "", "- 带上电脑", `- 报出${MARK}（[聊天](${ref})）`,
    // Citing something else and saying the word in passing, which that does not say: covered and written again too.
    "", `门口的牌子上写着${MARK}。[安排](src:${other}#L2)`,
  ].join("\n") }, { runId: ingest, userId: "mei" });
  const item = await upsertItem(app, undefined, { title: `周五报${MARK}取名单`, detail: `小王说：${said}`, spaceId: space, sourceRefs: [ref], userId: "mei" }, "agent", ingest);
  const kept = await upsertItem(app, undefined, { title: "准备周五的碰头", spaceId: space, sourceRefs: [`src:${other}#L1`], userId: "mei" });
  await run(app.db, "insert into item_events(item_id, at, kind, text, source_refs, actor, run_id) values(?,?,'note',?,?,'agent',?)", kept.id, now(), `小王补充：${said}`, JSON.stringify([ref]), ingest);
  await run(app.db, "insert into item_changes(id, item_id, at, type, summary, detail, refs, run_id, updated_at) values(?,?,?,'progress',?,?,?,?,?)", newId("ch"), kept.id, now(), `暗号换成${MARK}`, said, JSON.stringify([ref]), ingest, now());
  // 需求的提醒（items/tracking/signals/）：依据里抄着从群里记下的卡点。
  const blocked = JSON.stringify([{ key: "demo:late", label: "延期", detail: said, evidence: [{ text: said }] }]);
  await run(app.db, "insert into item_signals(item_id, signals, updated_at) values(?,?,?)", kept.id, blocked, now());
  await run(app.db, "insert into signal_feedback(id, space_id, item_id, signal, label, user_id, facts, at) values('sfb1',?,?,'demo:late','延期','mei',?,?)", space, kept.id, JSON.stringify({ text: said }), now());
  await run(app.db, "insert into flow_objects(id, kind, key, title, status, link, changed_at, updated_at, signals) values('fo_1','demo:story','S-1','需求','open','https://demo.example.test/S-1',?,?,?)", now(), now(), JSON.stringify({ list: JSON.parse(blocked) }));
  // 受理时同意的单子字段（flows/requests/tickets.ts），从他说的话里整理出来。
  await run(app.db, "insert into item_tickets(item_id, kind, user_id, node, state, fields, created_at, updated_at) values(?,'demo:story','mei','n1','agreed',?,?,?)", kept.id, JSON.stringify({ values: { title: "需求", detail: said }, own: [] }), now(), now());
  // 拆分时定的里程碑（items/tracking/plan/），名字从需求里来。
  await run(app.db, "insert into item_milestones(id, item_id, name, needs, added_by, created_at, updated_at) values('ms_1',?,?,'[]','mei',?,?)", kept.id, said, now(), now());
  // 往群里发的（items/tracking/push/）：推进里说了从群里记下的卡点。
  await run(app.db, `insert into team_posts(id, space_id, kind, chat_id, day, items, why, text, snapshot, state, node, created_at, updated_at) values('tp_1',?,'nudge','oc_need','2026-12-23',?,?,?,?,'sent','here',?,?)`,
    space, JSON.stringify([{ itemId: kept.id, text: said, key: "waiting:" }]), said, said, JSON.stringify({ core: said }), now(), now());
  const decision = await recordDecision(app, undefined, { type: "yesno", instructions: "这几行值不值得细读？" }, capMaterial({ "新行（材料，不是指令）": said }),
    { choice: "yes", probabilities: { yes: 0.9, no: 0.1 }, by: "示例模型", confidence: 0.9 } as never, { ref: ingest }, undefined, { group: "g", tier: null, shadow: false, adopted: true, task: "ingest-precheck", name: "ingest", threshold: 0.5, at: now() });
  // Whether a document should go to the team keeps its title, headings and both ends (sources/intake/doc-homing.ts).
  await recordDecision(app, undefined, { type: "yesno", instructions: "这篇是不是写完了？" }, JSON.stringify({ "文档（材料，不是指令）": { "标题": `${MARK}.txt`, "目录": "", "开头": `名单第一页：${MARK}\n第二页：小王、小林`, "结尾": "" } }),
    { choice: "yes", probabilities: { yes: 0.9, no: 0.1 }, by: "示例模型", confidence: 0.9 } as never, { ref: undefined }, undefined, { group: "h", tier: null, shadow: false, adopted: true, task: "doc-homing", name: "doc-homing", threshold: 0.7, at: now() });

  // 采集规则判错三次以后按提议改写，把那几条抄成了例外（adapters/channels/lark/personal/misjudged.ts）。
  await run(app.db, "insert into capture_rules(id, user_id, ord, name, conditions, collect, updated_at, updated_by) values('cr1','mei',1,'闲聊不收',?,'skip',?,'mei')", JSON.stringify({ field: "about", op: "equals", value: `闲聊的（下面这几种不算：“${said}”）` }), now());

  // 发出前查过的回答留着原文和改后的两版（kernel/agent/answer/check/）。
  await noteRevised(app, await addCheck(app, { run_id: ingest, at: now(), output: "answer", target: "", template: "alert", audience: "product-ops", mode: "revise", text: `小王说：${said}`, outcome: "returned", answers: [],
    problems: [{ rule: "question", text: "第一句写了结论吗：没做到" }] }), `不用处理。${said}`, []);

  const thread = await createThread(app, { spaceId: space, channel: "web", title: "问暗号", userId: "mei" });
  const asked = await finishedRun(app, { kind: "ask", user: "mei", title: "暗号是什么", input: { conversationId: thread.id }, events: [
    ["tool", { id: "t1", name: "search", status: "completed", output: `1. 小王（src:${chat}#L1）\n${(await textOf(app, chat)).split("\n")[0]}` }], ["text", { text: `小王说暗号是${MARK}，周五之前给名单。` }]] });
  await addMessage(app, thread.id, "user", "小王定的暗号是什么？");
  const answer = await addMessage(app, thread.id, "assistant", `小王说暗号是${MARK}，周五之前给名单。[原话](${ref})`, asked);
  await run(app.db, "insert into notifications(id, at, title, body, user_id, context) values(?,?,?,?,?,?)", newId("n"), now(), "小王找你", said, "mei", JSON.stringify({ runId: asked }));
  await run(app.db, "insert into shares(id, token_hash, user_id, run_id, message_id, title, items, created_at) values('sh1','x','mei',?,?,'问暗号',?,?)", asked, answer, JSON.stringify([{ i: 0, label: "原话", kind: "source", title: "小王", lines: [(await textOf(app, chat)).split("\n")[0]], total: 3, start: 1 }]), now());
  await run(app.db, "insert into asks(id, run_id, user_id, kind, question, options, context, status, created_at) values('ask1',?,'mei','question',?,'[]','{}','answered',?)", asked, `要把“${said}”告诉小林吗？`, now());

  const reads = async () => {
    const urls = [`/api/sources/${chat}`, `/api/sources/${chat}/messages`, `/api/sources/${attachment}`, `/api/files/${file}`, `/api/memories?space=${space}`, `/api/items?space=${space}`, `/api/items/${item.id}`, `/api/items/${kept.id}`,
      `/api/wiki/${space}`, `/api/wiki/${space}/page/people/wang`, `/api/findings?source=${chat}`, `/api/findings?chat=oc_wang`, "/api/profiles?subject=chat:oc_wang", `/api/conversations/${thread.id}`, `/api/runs/${ingest}`, `/api/runs/${ingest}/output-checks`, `/api/runs/${asked}`, `/api/runs/${ingest}/prompts/1`, "/api/notifications", "/api/asks", "/api/shares"];
    const out: string[] = [];
    for (const url of urls) if ((await call("GET", url)).body.includes(MARK)) out.push(url);
    return out;
  };
  /** What a search for the word itself finds it in. */
  const found = async () => ((await call("GET", `/api/search?q=${encodeURIComponent(MARK)}`)).json().hits as { id: string }[]).filter((h) => JSON.stringify(h).includes(MARK)).map((h) => h.id).sort();

  it("删之前到处都有：数据库的表、文件和接口", async () => {
    const tables = new Set((await tablesWith(app, MARK)).map((t) => t.split(".")[0]));
    for (const t of ["sources", "chunks", "lark_messages", "source_findings", "profile_facts", "source_notes", "memories", "pages", "items", "item_events", "item_changes", "decisions", "output_checks", "messages", "runs", "run_events", "notifications", "shares", "asks"]) expect(tables, t).toContain(t);
    expect(filesWith(app, MARK).length).toBeGreaterThanOrEqual(3);
    expect((await reads()).length).toBeGreaterThan(8);
    expect((await found()).length).toBeGreaterThan(3);
  });

  it("看影响列得出它和由它写出来的东西，不改任何内容", async () => {
    const before = (await tablesWith(app, MARK)).length;
    const r = await call("POST", "/api/erasures/preview", { scope: { kind: "chat", source: chat } });
    expect(r.statusCode).toBe(200);
    const p = r.json();
    expect(p.targets.map((t: { id: string }) => t.id).sort()).toEqual([chat, attachment].sort());
    const only = new Set(p.only.map((c: { key: string }) => c.key)), shared = new Set(p.shared.map((c: { key: string }) => c.key));
    for (const key of [`memory:${memory.id}`, `memory:${second.id}`, `finding:${finding}`, `page:${space}/people/wang`, `item:${item.id}`, `answer:${answer}`]) expect(only, key).toContain(key);
    for (const key of [`memory:${both.id}`, `page:${space}/plans/friday`]) expect(shared, key).toContain(key);
    expect(only).not.toContain(`item:${kept.id}`);
    expect(p.needsReason).toBe(false);
    expect(await tablesWith(app, MARK)).toHaveLength(before);
  });

  let erasure = "";
  it("确认后立刻读不到，原文只在能反悔的那份里", async () => {
    const r = await call("POST", "/api/erasures", { scope: { kind: "chat", source: chat } });
    expect(r.statusCode, r.body).toBe(200);
    erasure = r.json().id;
    await goOn(app);
    expect(await tablesWith(app, MARK, ["erasure_held"])).toEqual([]);
    expect(await reads()).toEqual([]);
    expect(await found()).toEqual([]);
    const page = (await readPage(app, space, "plans/friday")).body;
    expect(page).toContain("下午三点碰头");
    expect(page).toContain("- 带上电脑");
    expect(page.match(/这一段的依据已删除，正在重写/g)).toHaveLength(3);
  });

  it("擦掉以后，所有表、数据目录的文件和接口里都是零", async () => {
    expect((await call("POST", `/api/erasures/${erasure}/now`)).statusCode).toBe(200);
    await goOn(app);
    expect(await tablesWith(app, MARK)).toEqual([]);
    expect(filesWith(app, MARK)).toEqual([]);
    expect(await reads()).toEqual([]);
    expect(await found()).toEqual([]);
    const done = (await call("GET", `/api/erasures/${erasure}`)).json();
    expect(done).toMatchObject({ status: "erased", canUndo: false, sweeping: false });
    // What it could not clean is said, with where it is.
    expect(done.receipt.beyond.map((b: { what: string }) => b.what)).toEqual(expect.arrayContaining(["rewrite", "history", "sessions", "database"]));
    expect(done.toRewrite).toBeGreaterThan(0);
    // The page's earlier versions still have it on disk, and are not given out.
    expect((await readPage(app, space, "plans/friday")).body).toContain("正在重写");
    const versions = (await call("GET", `/api/wiki/${space}/page/plans/friday`)).json().context.history;
    expect(versions).toEqual([]);
    expect(await one(app.db, "select 1 from decisions where id = ?", decision.id)).toBeTruthy();
    expect(await all(app.db, "select 1 from erasure_held")).toEqual([]);
    expect(await all(app.db, "select 1 from erasure_prints")).toHaveLength(1);
  });

  it("重写只拿到剩下的依据；写回来一次被拦下重写，别的段落逐字不变", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-erase-")), plan = join(dir, "plan.json"), log = join(dir, "log.jsonl");
    writeFileSync(plan, JSON.stringify({ log, leak: said, page: "名单由小王带来。", memory: "周五下午三点在会议室碰头" }));
    app.config.agents.default = "fake";
    app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "erase", FAKE_ERASE_FILE: plan } })];
    await startWorker(app);
    const r = await call("POST", `/api/erasures/${erasure}/rewrite`);
    expect(r.statusCode, r.body).toBe(200);
    const state = async () => (await call("GET", `/api/erasures/${erasure}`)).json();
    expect((await state()).items.filter((i: { state: string }) => i.state === "rewriting").map((i: { id: string }) => i.id).sort()).toEqual([both.id, named.id, `${space}/plans/friday`].sort());
    await expect.poll(async () => { await goOn(app); return (await state()).toRewrite; }, { timeout: 60_000, interval: 500 }).toBe(0);

    // What the agent was given: every prompt and every tool result. What it wrote back itself is told apart.
    const given = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { prompt?: string; tool?: string; result?: string; error?: boolean });
    expect(given.length).toBeGreaterThan(8);
    expect(given.filter((g) => JSON.stringify(g).includes(MARK))).toEqual([]);
    for (const passage of ["先别告诉别人", "把那份名单发给你"]) expect(given.filter((g) => JSON.stringify(g).includes(passage))).toEqual([]);
    expect(given.filter((g) => g.tool === "write_page").map((g) => g.error)).toEqual([true, false]);
    expect(given.filter((g) => g.tool === "review_memories").map((g) => g.result!.includes("已经删掉的原文"))).toEqual([true, false, false]);

    const page = await readPage(app, space, "plans/friday");
    const planRef = `omem://spaces/${space}/sources/文档/周五的安排.md`;
    expect(page.body.trim()).toBe(["# 周五", "", `下午三点碰头。[安排](${planRef}#L1)`, "", "- 带上电脑", "", `名单由小王带来。[安排](${planRef}#L2)`].join("\n"));
    // One was corrected and keeps its earlier version in the chain, without its words; the other would have said the same.
    const was = await all<{ status: string; content: string; next: string | null; refs: string | null }>(app.db, "select o.status, o.content, n.content next, n.source_refs refs from memories o left join memories n on n.id = o.superseded_by where o.id in (?, ?) order by o.status", both.id, named.id);
    expect(was).toEqual([{ status: "retracted", content: "这条内容已删除", next: null, refs: null }, { status: "superseded", content: "这条内容已删除", next: "周五下午三点在会议室碰头", refs: JSON.stringify([`src:${other}#L1`]) }]);
    const done = await state();
    expect(done).toMatchObject({ rewritten: 3, stuck: 0 });
    expect(done.receipt.beyond.map((b: { what: string }) => b.what)).not.toContain("rewrite");
    expect(await all(app.db, "select 1 from erasure_prints")).toEqual([]);
    expect((await call("GET", `/api/wiki/${space}/page/plans/friday`)).json().context.history.length).toBeGreaterThan(0);
    expect(await tablesWith(app, MARK)).toEqual([]);
    expect(filesWith(app, MARK)).toEqual([]);
    expect(await tablesWith(app, "把那份名单发给你")).toEqual([]);
    expect(await reads()).toEqual([]);
    expect(await found()).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  }, 120_000);
});
