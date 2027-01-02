import { seqMap } from "../../../src/core/seq.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { all, one, run, tx } from "../../../src/core/db.ts";
import { now } from "../../../src/core/util.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { recordFinding } from "../../../src/context/sources/findings.ts";
import { addSourceNote } from "../../../src/context/sources/intake/attention.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { confirm, erasure, eraseNow, goOn, preview, undo } from "../../../src/context/erasure/service.ts";
import { findByWords } from "../../../src/context/search/rows/words.ts";
import { textIndex } from "../../../src/context/search/text-index.ts";
import { terms } from "../../../src/context/search/tokenize.ts";
import { recordUses } from "../../../src/context/search/uses/uses.ts";
import { readPage, writePage } from "../../../src/context/wiki/store.ts";
import { liftBlock, listBlocks } from "../../../src/kernel/identity/capture/blocks.ts";
import { storedFileReadable } from "../../../src/kernel/identity/stored-files.ts";
import { sourceMessages } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { capturePolicyFor } from "../../../src/adapters/channels/lark/personal/chats.ts";
import { testApp } from "../../helpers.ts";
import { capture, finishedRun, lin, mei, member, message, storedFile, tablesWith, textOf, wang } from "./fixture.ts";

const apps: App[] = [];
const open = async (at?: string) => { const app = await testApp(at); apps.push(app); return app; };
afterEach(async () => {
  for (const app of apps.splice(0)) { try { await goOn(app); app.db.close(); } catch {} }
  vi.useRealTimers();
  await new Promise<void>((r) => setImmediate(r));
});
const sourceId = async (app: App, uri: string, space = "personal-mei") => (await one<{ id: string }>(app.db, "select id from sources where uri = ? and space_id = ?", uri, space))!.id;
const ERASED = "这条内容已删除";

async function group(app: App) {
  const messages = [
    message("oc_team", "g1", "今天先把登录页的方案定下来", wang),
    message("oc_team", "g2", "登录页用短信验证码，密码那套先不要", lin),
    message("oc_team", "g3", "同意，周四之前给初稿", mei, { reply_to: "om_g2" }),
    message("oc_team", "g4", "初稿发我一份", wang),
  ];
  const spaces = [await member(app, "mei", "小梅"), await member(app, "lin", "小林")];
  await capture(app, "mei", "oc_team", messages, "group");
  await capture(app, "lin", "oc_team", messages, "group");
  return { messages, mine: await sourceId(app, "lark:oc_team", spaces[0]), hers: await sourceId(app, "lark:oc_team", spaces[1]) };
}

describe("主动删除", () => {
  it("两人都采的群，一人删掉自己那份，另一人照常读得到；都删了才清那几行", async () => {
    const app = await open(), { mine, hers } = await group(app);
    const before = { text: await textOf(app, hers), messages: await sourceMessages(app, hers) };
    const impact = await preview(app, "mei", { kind: "chat", source: mine });
    expect(impact.beyond).toContainEqual(expect.objectContaining({ what: "copies", n: 1 }));
    await confirm(app, "mei", { scope: { kind: "chat", source: mine }, now: true });
    await goOn(app);
    expect(await sourceMessages(app, mine)).toEqual({ messages: [], quoted: {} });
    expect(await textOf(app, mine)).toBe("");
    expect({ text: await textOf(app, hers), messages: await sourceMessages(app, hers) }).toEqual(before);
    // The shared row goes on as hers.
    expect(await one(app.db, "select content, source_id from lark_messages where message_id = 'om_g2'")).toEqual({ content: "登录页用短信验证码，密码那套先不要", source_id: hers });
    // She goes on collecting; mei does not.
    await capture(app, "lin", "oc_team", [message("oc_team", "g5", "初稿已经发了", mei)], "group");
    await capture(app, "mei", "oc_team", [message("oc_team", "g5", "初稿已经发了", mei)], "group");
    expect(await textOf(app, hers)).toContain("初稿已经发了");
    expect(await textOf(app, mine)).toBe("");

    await confirm(app, "lin", { scope: { kind: "chat", source: hers }, now: true });
    await goOn(app);
    expect(await tablesWith(app, "短信验证码")).toEqual([]);
  });

  it("反悔后逐项恢复原样，别再收也一起撤掉", async () => {
    const app = await open(), space = await member(app, "mei", "小梅");
    const file = storedFile(app, "00112233445566aa.txt", "附件里的名单");
    await capture(app, "mei", "oc_wang", [message("oc_wang", "u1", "仓库的钥匙放在前台第二个抽屉里", wang), message("oc_wang", "u2", "收到，我明天去拿钥匙开门", mei, { reply_to: "om_u1" })]);
    const chat = await sourceId(app, "lark:oc_wang"), plan = (await upsertSource(app, { spaceId: space, kind: "doc", uri: "note/move", title: "搬仓库", text: "周六上午搬\n要两辆车" })).id;
    const attachment = (await upsertSource(app, { spaceId: space, kind: "doc", uri: "lark:oc_wang/om_u1/名单.txt", title: "名单.txt", text: "附件里的名单，一共十二个人", meta: { original: file } })).id;
    const read = await finishedRun(app, { kind: "ingest", user: "mei", title: "整理聊天", input: { sourceIds: [chat] }, output: { summary: "记下了钥匙放在哪" }, events: [["tool", { id: "t", name: "read_source", output: await textOf(app, chat) }], ["text", { text: "钥匙在前台第二个抽屉" }]] });
    const memory = await remember(app, { spaceId: space, kind: "fact", subject: "仓库钥匙", content: "仓库钥匙在前台第二个抽屉", sourceRefs: [`src:${chat}#L1`], userId: "mei", runId: read });
    await addSourceNote(app, { sourceId: chat, lineStart: 1, lineEnd: 1, quote: "钥匙放在前台", kind: "key", note: "搬家那天要用", by: "member" } as Parameters<typeof addSourceNote>[1]);
    await writePage(app, space, "keys", { meta: { title: "钥匙" }, body: `钥匙在前台第二个抽屉。[聊天](src:${chat}#L1)` });
    await writePage(app, space, "move", { meta: { title: "搬仓库" }, body: `# 搬仓库\n\n周六上午搬。[安排](src:${plan}#L1)\n\n先去前台第二个抽屉拿钥匙。[聊天](src:${chat}#L1)` });
    const item = await upsertItem(app, undefined, { title: "拿仓库钥匙", spaceId: space, sourceRefs: [`src:${chat}#L1`], userId: "mei" });
    await run(app.db, "insert into notifications(id, at, title, body, user_id, context) values('n1',?,'小王','仓库的钥匙放在前台第二个抽屉里','mei','{}')", now());
    // What was noted of it and what was asked say it too, and the rows search finds all of them by repeat what they say.
    await recordFinding(app, { kind: "result", topic: "仓库钥匙", summary: "钥匙放在前台第二个抽屉", refs: [`src:${chat}#L1`] }, { userId: "mei", runId: null, by: "ingest" });
    await recordUses(app, { runId: read, userId: "mei", conversationId: null, texts: ["仓库的钥匙放在前台第二个抽屉里吗"], cited: [chat], opened: [] });
    expect((await all<{ kind: string }>(app.db, "select distinct kind from search_rows where text like '%第二个抽屉%' order by kind")).map((r) => r.kind)).toEqual(["findings", "memory", "pages", "uses"]);
    // Everything but what a change always touches (the time it was changed, and the indexes rebuilt from the rest).
    const TIMES = /^(updated_at|sync_updated_at|checked_at)$/, REBUILT = ["chunks", "change_log", "vector_log", "erasures", "erasure_items", "erasure_held", "audit_events", "page_writes"];
    const snapshot = async () => Object.fromEntries(await seqMap((await all<{ name: string }>(app.db, "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '%fts%' order by name"))
      .filter((t) => !REBUILT.includes(t.name)), async (t) => {
        let sql = `select * from "${t.name}"`;
        // 各库建的全文索引和安装记录表按实际列名读取。
        if (t.name === "search_rows") {
          // 重建的行换了编号、版本和页面的改动时间，向量要重新算，其余一字不差。
          sql = "select kind,item,part,space_id,section,live,case kind when 'memory' then at end at,title,also,text,place from search_rows";
        } else if (/^(chunks|rows)_bm25_df$/.test(t.name)) {
          // 分片由编号决定，重建后按词核对各分片合计的文档数。
          sql = `select term,sum(documents) documents from ${t.name} group by term`;
        } else if (/^(chunks|rows)_bm25_stats$/.test(t.name)) {
          sql = `select count(*) shards,sum(documents) documents,sum(total_length) total_length from ${t.name}`;
        } else if (t.name.endsWith("_text") || t.name.includes("_bm25") || t.name === "text_index_state" || t.name.startsWith("omem_")) {
          const columns = (await all<{ name: string }>(app.db, `select name from pragma_table_info('${t.name}')`)).sort((x, y) => x.name < y.name ? -1 : 1);
          // 重建会分配新编号。片段按材料和段序，行按条目和原文，逐项核对索引的归属和内容。
          const of = /^(chunks|rows)_(?:text|bm25|bm25_terms)$/.exec(t.name)?.[1];
          const fields = columns.map(c => of && c.name === "id" ? of === "chunks" ? "x.source_id,x.ord" : "x.item,x.part,x.text" : `t."${c.name}"`);
          sql = `select ${fields.join(",")} from "${t.name}" t${of ? ` left join ${of === "chunks" ? "chunks" : "search_rows"} x on x.id=t.id` : ""}`;
        }
        return [t.name, (await all(app.db, sql)).map((r) => JSON.stringify(Object.fromEntries(Object.entries(r as object).filter(([k]) => !TIMES.test(k))))).sort()];
      }));
    const pages = () => seqMap(["keys", "move"], async (p) => { const { meta, body } = await readPage(app, space, p); return { meta: { ...meta, updated: null }, body }; });
    // What search has of them, by its own index.
    const indexed = async () => {
      const q = { terms: terms("仓库钥匙"), spaces: [space], limit: 20 };
      const passages = (await (await textIndex(app)).query("chunk", q)).map((m) => m.data.text).sort();
      return [passages, ...await seqMap(["memory", "pages"], async (kind) => (await findByWords(app, { ...q, visibility: { rowKinds: [kind] } })).map((h) => h.item).sort())];
    };
    const was = await snapshot(), written = await pages(), passages = await indexed();
    expect(passages.map((p) => p.length)).toEqual([2, 1, 2]);

    const e = await confirm(app, "mei", { scope: { kind: "chat", source: chat } });
    await goOn(app);
    expect(await tablesWith(app, "第二个抽屉", ["erasure_held"])).toEqual([]);
    expect((await indexed()).map((p) => p.length)).toEqual([1, 0, 1]);
    expect(existsSync(join(app.filesDir, file))).toBe(true);
    expect(await storedFileReadable(app, "mei", file)).toBe(false);
    expect(await storedFileReadable(app, "owner", file)).toBe(false);
    await expect(() => readPage(app, space, "keys")).rejects.toThrow(/不存在/);
    expect(await one(app.db, "select title, status from items where id = ?", item.id)).toEqual({ title: "已删除的事项", status: "cancelled" });
    // While it can be taken back, the person sees which was which.
    expect((await erasure(app, "mei", e.id)).items.find((i) => i.id === memory.id)?.title).toBe("仓库钥匙");
    await expect(async () => liftBlock(app, "mei", (await listBlocks(app, "mei", { limit: 10, offset: 0 })).items[0].id)).rejects.toThrow(/先反悔/);

    await undo(app, "mei", e.id);
    expect(await pages()).toEqual(written);
    expect(await snapshot()).toEqual(was);
    expect(await all(app.db, "select 1 from erasure_held")).toEqual([]);
    expect(await storedFileReadable(app, "mei", file)).toBe(true);
    expect(await indexed()).toEqual(passages);
    await expect(() => undo(app, "mei", e.id)).rejects.toThrow(/已经撤回/);
    expect(attachment).toBeTruthy();
  });

  it("删一条消息：行号不变，回复里的引文一起遮住，再采到也不回来", async () => {
    const app = await open(), space = await member(app, "mei", "小梅");
    const messages = [message("oc_wang", "s1", "上午十点开会", wang), message("oc_wang", "s2", "我的体检报告有两项不太好，先别跟别人说", wang), message("oc_wang", "s3", "好的，注意休息", mei, { reply_to: "om_s2" }), message("oc_wang", "s4", "会议室改到三楼", wang)];
    await capture(app, "mei", "oc_wang", messages);
    const chat = await sourceId(app, "lark:oc_wang"), was = (await textOf(app, chat)).split("\n");
    const room = await remember(app, { spaceId: space, kind: "fact", subject: "会议室", content: "会议室在三楼", sourceRefs: [`src:${chat}#L4`], userId: "mei" });
    const health = await remember(app, { spaceId: space, kind: "fact", subject: "小王体检", content: "小王体检有两项异常", sourceRefs: [`src:${chat}#L2`], userId: "mei" });
    const near = await remember(app, { spaceId: space, kind: "fact", subject: "上午的事", content: "上午开会，小王身体不舒服", sourceRefs: [`src:${chat}#L1-L2`], userId: "mei" });
    const impact = await preview(app, "mei", { kind: "messages", source: chat, messages: ["om_s2"] });
    expect(impact.targets).toEqual([expect.objectContaining({ id: chat, lines: 1 })]);
    expect(impact.only.map((o) => o.key)).toEqual([`memory:${health.id}`]);
    expect(impact.shared.map((o) => o.key)).toEqual([`memory:${near.id}`]);

    await confirm(app, "mei", { scope: { kind: "messages", source: chat, messages: ["om_s2"] }, now: true });
    await goOn(app);
    const is = (await textOf(app, chat)).split("\n");
    expect(is).toHaveLength(4);
    expect([is[0], is[3]]).toEqual([was[0], was[3]]);
    expect(is[1]).toBe(`${ERASED} (om_s2)`);
    expect(is[2]).toContain(`↩ 回复「${ERASED}」: 好的，注意休息`);
    expect((await sourceMessages(app, chat)).messages.map((m) => m.id)).toEqual(["om_s1", "om_s3", "om_s4"]);
    expect(JSON.stringify(await sourceMessages(app, chat))).not.toContain("体检");
    expect(await one(app.db, "select status, source_refs from memories where id = ?", room.id)).toEqual({ status: "active", source_refs: JSON.stringify([`src:${chat}#L4`]) });
    // Read again by the next pass, or replied to later: neither brings it back.
    await capture(app, "mei", "oc_wang", [messages[1], message("oc_wang", "s5", "晚上一起吃饭", wang, { reply_to: "om_s2" })]);
    const after = (await textOf(app, chat)).split("\n");
    expect(after).toHaveLength(5);
    expect(after[1]).toBe(is[1]);
    expect(await tablesWith(app, "体检报告")).toEqual([]);
  });

  it("删过的会话，之后的采集不收回来；解除以后能收", async () => {
    const app = await open();
    await member(app, "mei", "小梅");
    await capture(app, "mei", "oc_wang", [message("oc_wang", "b1", "这段聊天不想留着", wang)]);
    const chat = await sourceId(app, "lark:oc_wang"), listed = { chatId: "oc_wang", kind: "p2p" as const, muted: false };
    expect(await capturePolicyFor(app, listed, "mei")).toBe("ingest");
    await confirm(app, "mei", { scope: { kind: "chat", source: chat }, now: true });
    await goOn(app);
    // Feishu is not asked for it; what comes another way is dropped too.
    expect(await capturePolicyFor(app, listed, "mei")).toBe("skip");
    expect(await capture(app, "mei", "oc_wang", [message("oc_wang", "b2", "十分钟后又来了一句", wang)])).toMatchObject({ status: "unchanged", written: [] });
    expect(await textOf(app, chat)).toBe("");
    expect(await tablesWith(app, "十分钟后")).toEqual([]);
    const doc = await upsertSource(app, { archive: true, spaceId: "personal-mei", captureUserId: "mei", kind: "doc", uri: "https://tenant.larkoffice.com/docx/abc", title: "周报", text: "这周做了三件事，都写在这里", meta: { documentId: "abc", capturedBy: "mei" } });
    await confirm(app, "mei", { scope: { kind: "sources", sources: [{ id: doc.id }] }, now: true });
    await goOn(app);
    expect(await upsertSource(app, { archive: true, spaceId: "personal-mei", captureUserId: "mei", kind: "doc", uri: "https://tenant.larkoffice.com/wiki/xyz", title: "周报", text: "这周做了三件事，都写在这里", meta: { documentId: "abc", capturedBy: "mei" } })).toEqual({ id: doc.id, status: "unchanged" });

    const blocks = await listBlocks(app, "mei", { limit: 10, offset: 0 });
    expect(blocks.items.map((b) => b.ref).sort()).toEqual(["lark:doc:abc", "lark:oc_wang"]);
    await liftBlock(app, "mei", blocks.items.find((b) => b.kind === "chat")!.id);
    expect(await capturePolicyFor(app, listed, "mei")).toBe("ingest");
    await capture(app, "mei", "oc_wang", [message("oc_wang", "b3", "重新开始收了", wang)]);
    expect(await textOf(app, chat)).toContain("重新开始收了");
    expect(await textOf(app, chat)).not.toContain("不想留着");
  });

  it("按时间和按人：只取那几行，和他的私聊整段取", async () => {
    const app = await open(), { mine } = await group(app);
    await capture(app, "mei", "oc_wang", [message("oc_wang", "p1", "晚上有空吗", wang), message("oc_wang", "p2", "有空", mei)]);
    const person = await preview(app, "mei", { kind: "person", person: "小王" });
    expect(person.targets.map((t) => [t.id, t.lines]).sort()).toEqual([[mine, 2], [await sourceId(app, "lark:oc_wang"), undefined]].sort());
    const times = (await all<{ ms: number }>(app.db, "select create_ms ms from lark_messages where chat_id = 'oc_team' order by create_ms")).map((r) => new Date(r.ms).toISOString());
    const period = await preview(app, "mei", { kind: "period", chat: mine, from: times[1], to: times[2] });
    expect(period.targets).toEqual([expect.objectContaining({ id: mine, lines: 2 })]);
  });

  it("断电后接着擦：重新打开时从停下的那一页继续", async () => {
    const app = await open();
    await member(app, "mei", "小梅");
    await capture(app, "mei", "oc_wang", [message("oc_wang", "c1", "保险柜的密码写在蓝色本子最后一页", wang)]);
    const chat = await sourceId(app, "lark:oc_wang");
    for (let i = 0; i < 45; i++) await finishedRun(app, { kind: "ask", user: "mei", title: `第 ${i} 次提问`, input: {}, events: [["text", { text: "保险柜的密码写在蓝色本子最后一页" }]] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await confirm(app, "mei", { scope: { kind: "chat", source: chat }, now: true });
    await new Promise<void>((r) => setImmediate(r));
    app.db.close();
    apps.length = 0;
    await new Promise<void>((r) => setTimeout(r, 20));
    warn.mockRestore();
    const again = await open(app.home);
    expect(await one(again.db, "select status from erasures")).toEqual({ status: "hidden" });
    expect((await tablesWith(again, "蓝色本子")).length).toBeGreaterThan(0);
    await goOn(again);
    expect(await one(again.db, "select status, sweep from erasures")).toEqual({ status: "erased", sweep: null });
    expect(await tablesWith(again, "蓝色本子")).toEqual([]);
  });

  it("飞书另存的也一起：文档订阅的快照、会议逐句记录、并掉的重复文档、消息里的图片", async () => {
    const app = await open(), space = await member(app, "mei", "小梅");
    const doc = (await upsertSource(app, { spaceId: space, kind: "doc", uri: "https://tenant.larkoffice.com/docx/plan", title: "调薪方案", text: "调薪方案分三档，名单另附", meta: { documentId: "plan", capturedBy: "mei" } })).id;
    const merged = (await upsertSource(app, { spaceId: space, kind: "doc", uri: "https://tenant.larkoffice.com/wiki/plan2", title: "调薪方案", text: "调薪方案分三档，这是并掉的那份" })).id;
    await run(app.db, "update sources set deleted_at = ? where id = ?", now(), merged);
    await run(app.db, "insert into source_aliases(alias_id, source_id, reason, detail, created_at) values(?,?,'docx-wiki',?,?)", merged, doc, JSON.stringify({ docx: { title: "调薪方案" } }), now());
    await run(app.db, "insert into lark_doc_subscriptions(file_token, file_type, link, title, source_id, space_id, status, snapshot, attempted_at) values('plan','docx','https://tenant.larkoffice.com/docx/plan','调薪方案',?,?,'ok','调薪方案分三档，名单另附',?)", doc, space, now());
    const meeting = (await upsertSource(app, { spaceId: space, kind: "meeting", uri: "lark:meeting:m1", title: "会议：调薪方案", text: "小王：调薪方案按三档走" })).id;
    await run(app.db, "insert into lark_meetings(meeting_id, topic, status, source_id, space_id, plan, started_at, updated_at) values('m1','调薪方案','ended',?,?,'先讲调薪方案',?,?)", meeting, space, now(), now());
    await run(app.db, "insert into lark_meeting_lines(meeting_id, key, seq, at_ms, kind, speaker, text) values('m1','k1',1,1,'transcript','小王','调薪方案按三档走')");
    const picture = storedFile(app, "cccccccccccccccc.png", "图片");
    await capture(app, "mei", "oc_wang", [message("oc_wang", "i1", "![Image](img_a) 调薪方案的截图", wang)]);
    await run(app.db, "insert into kv(key, value) values('lark_res:om_i1/img_a', ?)", picture);
    const scope = { kind: "sources" as const, sources: [{ id: doc }, { id: meeting }, { id: await sourceId(app, "lark:oc_wang") }] };
    const had = (await tablesWith(app, "调薪方案")).sort();
    await undo(app, "mei", (await confirm(app, "mei", { scope })).id);
    expect((await tablesWith(app, "调薪方案")).sort()).toEqual(had);
    const e = await confirm(app, "mei", { scope, now: true });
    await goOn(app);
    expect(await tablesWith(app, "调薪方案")).toEqual([]);
    expect((await erasure(app, "mei", e.id)).status).toBe("erased");
    expect(existsSync(join(app.filesDir, picture))).toBe(false);
  });

  it("到了时间才擦；附件只有没有别处用时才删文件", async () => {
    const app = await open(), space = await member(app, "mei", "小梅");
    const lone = storedFile(app, "aaaaaaaaaaaaaaaa.txt", "只有这一处"), shared = storedFile(app, "bbbbbbbbbbbbbbbb.txt", "两处都用");
    const one_ = (await upsertSource(app, { spaceId: space, kind: "doc", uri: "a.txt", title: "a.txt", text: "只有这一处用的文件", meta: { original: lone } })).id;
    const two = (await upsertSource(app, { spaceId: space, kind: "doc", uri: "b.txt", title: "b.txt", text: "两处都用的文件，第一份", meta: { original: shared } })).id;
    await upsertSource(app, { spaceId: space, kind: "doc", uri: "c.txt", title: "c.txt", text: "两处都用的文件，第二份", meta: { original: shared } });
    const e = await confirm(app, "mei", { scope: { kind: "sources", sources: [{ id: one_ }, { id: two }] } });
    await goOn(app);
    expect(e).toMatchObject({ status: "hidden", canUndo: true });
    expect(Date.parse(e.eraseAt) - Date.parse(e.hiddenAt)).toBe(24 * 3600_000);
    expect(existsSync(join(app.filesDir, lone))).toBe(true);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * 3600_000 });
    await goOn(app);
    expect(await erasure(app, "mei", e.id)).toMatchObject({ status: "erased", receipt: { files: 1 } });
    expect([lone, shared].map((f) => existsSync(join(app.filesDir, f)))).toEqual([false, true]);
    expect(await storedFileReadable(app, "mei", shared)).toBe(true);
    await expect(() => eraseNow(app, "mei", e.id)).rejects.toThrow(/已经擦掉/);
  });

  it("去掉勾选的不动；还在跑的整理停下", async () => {
    const app = await open(), space = await member(app, "mei", "小梅");
    await capture(app, "mei", "oc_wang", [message("oc_wang", "k1", "电话会改到下午四点", wang)]);
    const chat = await sourceId(app, "lark:oc_wang");
    const memory = await remember(app, { spaceId: space, kind: "fact", subject: "电话会", content: "电话会在下午四点", sourceRefs: [`src:${chat}#L1`], userId: "mei" });
    await run(app.db, "insert into runs(id, kind, space_id, status, title, input, user_id, created_at) values('r_wait','ingest',?,'queued','整理',?,'mei',?)", space, JSON.stringify({ sourceIds: [chat] }), now());
    await confirm(app, "mei", { scope: { kind: "chat", source: chat }, except: [`memory:${memory.id}`], now: true });
    await goOn(app);
    expect(await one(app.db, "select content, status from memories where id = ?", memory.id)).toEqual({ content: "电话会在下午四点", status: "active" });
    expect(await one(app.db, "select status from runs where id = 'r_wait'")).toEqual({ status: "cancelled" });
  });

  it("几万行的会话，几秒内算完影响", async () => {
    const app = await open(), space = await member(app, "mei", "小梅");
    const lines = Array.from({ length: 20_000 }, (_, i) => `[2026-11-01 08:00] 小王: 第 ${i} 条，说的是项目 A 的第 ${i % 97} 件事 (om_big${i})`);
    const chat = (await upsertSource(app, { spaceId: space, kind: "chat", uri: "lark:oc_big", title: "大群", text: lines.join("\n"), meta: { chatId: "oc_big", chatMode: "group" } })).id;
    await tx(app.db, async () => {
      for (let start = 0; start < lines.length; start += 10_000) {
        await run(app.db, `with recursive n(i) as (values(${start}) union all select i+1 from n where i<${start + 9_999})
          insert into lark_messages(message_id, chat_id, sender_id, sender_name, sender_kind, msg_type, content, create_ms, source_id, line, resources, reactions, mentions)
          select 'om_big'||i,'oc_big',case when i%3=0 then 'ou_lin' else 'ou_wang' end,case when i%3=0 then '小林' else '小王' end,
            'user','text','第 '||i||' 条',1793520000000+i*1000,?,i+1,'{}','[]','[]' from n`, chat);
      }
      await run(app.db, `insert into lark_message_lines(source_id, message_id, line)
        select source_id, message_id, line from lark_messages where source_id=? order by line`, chat);
      const memories = Array(100).fill("(?,?,'fact',?,?,'active',?,?,?)").join(",");
      for (let start = 0; start < 1000; start += 100) {
        const batch = Array.from({ length: 100 }, (_, i) => start + i);
        await run(app.db, `insert into memories(id, space_id, kind, subject, content, status, source_refs, created_at, updated_at) values${memories}`,
          ...batch.flatMap(i => [`m_big${i}`, space, `第 ${i} 条`, `记下第 ${i} 条`, JSON.stringify([`src:${chat}#L${i * 20 + 1}`]), now(), now()]));
      }
    });
    const timed = async <T>(work: () => T | Promise<T>) => { const at = performance.now(); return { value: await work(), ms: performance.now() - at }; };
    const whole = await timed(() => preview(app, "mei", { kind: "chat", source: chat }));
    expect(whole.value.only).toHaveLength(1000);
    const byPerson = await timed(() => preview(app, "mei", { kind: "person", person: "小林" }));
    expect(byPerson.value.targets).toEqual([expect.objectContaining({ id: chat, lines: 6_667 })]);
    expect(whole.ms).toBeLessThan(5000);
    expect(byPerson.ms).toBeLessThan(5000);
  });
});
