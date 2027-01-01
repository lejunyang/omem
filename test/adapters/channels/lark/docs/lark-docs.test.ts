import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { asLarkUser } from "../../../../../src/adapters/channels/lark/auth/lark-user.ts";
import { scopesFor } from "../../../../../src/kernel/identity/features.ts";
import { deleteConnection, storeConnection } from "../../../../../src/kernel/identity/vault.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { notificationCard } from "../../../../../src/adapters/channels/lark/cards/notification-cards.ts";
import { checkLarkDocs, continueRefresh, csvToTable, docDue, ignoreMissingDocs, importLarkDocument, missingDocs, refreshLarkDocs, retryMissingDocs, startRefresh } from "../../../../../src/adapters/channels/lark/docs/lark-docs.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { listNotifications } from "../../../../../src/kernel/asks/notify.ts";
import { addMember, createUser, personalSpaceId } from "../../../../../src/core/users.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { getSource, upsertSource } from "../../../../../src/context/sources/store.ts";
import { directLines } from "../../../../../src/context/sources/intake/direct-lines.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const ORIGIN = "https://example.feishu.cn";
const OWNER_QUEUE = "lark_doc_missing:reader:owner";

/** A fake lark-cli: docs by token, media downloads written into the cwd it was given. */
function fakeCli(docs: Record<string, { title: string; content: string; revision?: number; edited?: number } | "denied">, record?: (args: string[], reader?: string) => void) {
  const calls: string[][] = [];
  setLarkCliForTests(async (args, cwd, reader) => {
    calls.push(args);
    record?.(args, reader);
    const flag = (name: string) => args[args.indexOf(name) + 1];
    if (args[0] === "wiki" && args[1] === "+node-get") throw new Error("131014 not mounted in wiki");
    if (args[0] === "docs" && args[1] === "+fetch") {
      const token = flag("--doc").split("/").pop()!;
      if (args.includes("--scope")) return { ok: true, data: { document: { content: `<fragment>同步块正文 ![](${ORIGIN}/file/IMGSYNC)</fragment>`, revision_id: 1 } } };
      const d = docs[token];
      if (!d) throw new Error("not found");
      if (d === "denied") throw new Error("permission denied: no access to this document");
      return { ok: true, data: { document: { document_id: `doc_${token}`, revision_id: d.revision ?? 1, content: `<title>${d.title}</title>\n${d.content}` } } };
    }
    if (args[0] === "docs" && (args[1] === "+media-download" || args[1] === "+media-preview")) {
      // Tokens starting with NODL can be previewed but not downloaded; NONE can do neither.
      if (flag("--token").startsWith("NONE") || (args[1] === "+media-download" && flag("--token").startsWith("NODL"))) throw new Error("飞书 CLI：api_error 403 forbidden");
      writeFileSync(join(cwd!, flag("--output")), Buffer.concat([PNG, Buffer.from(flag("--token"))]));
      return { ok: true, data: {} };
    }
    if (args[0] === "drive" && args[1] === "metas") {
      const req = JSON.parse(flag("--data")).request_docs as { doc_token: string }[];
      return { ok: true, data: { metas: req.map((r) => ({ doc_token: r.doc_token, latest_modify_time: String((docs[r.doc_token] as { edited?: number })?.edited ?? 0) })).filter((m) => m.latest_modify_time !== "0") } };
    }
    if (args[0] === "sheets" && args[1] === "+csv-get") return { ok: true, data: { csv: '名称,数量\n苹果,3\n"梨,大",5\n' } };
    throw new Error(`unexpected ${args.join(" ")}`);
  });
  return calls;
}

afterEach(() => setLarkCliForTests(null));

describe("feishu docs as originals", () => {
  it("keeps media local, reads sheets and synced blocks, and imports linked docs", async () => {
    const app = await testApp();
    const calls = fakeCli({
      Main: {
        title: "项目 A 方案",
        content: [
          "按申请单统计，退款另列。",
          `![架构图](${ORIGIN}/file/IMG1)`,
          `<img name="1.jpg" alt="截图：报销流程" mime="image/jpeg" src="IMG2"/>`,
          `<whiteboard token="WB1"></whiteboard>`,
          `<figure><source name="演示.mp4" mime="video/mp4" size="1024" token="VID1"/></figure>`,
          `<figure><source name="讲解.mp4" mime="video/mp4" size="62914560" token="VID3"/></figure>`,
          `<figure><source name="长录屏.mov" mime="video/quicktime" size="115365413" token="VID2"/></figure>`,
          `<sheet sheet-id="s1" token="SHT1"></sheet>`,
          `<bitable table-id="tbl1" token="BT1"></bitable>`,
          `<synced_reference src-block-id="blk1" src-token="SYNC1"></synced_reference>`,
          `详见 <cite doc-id="Linked1" file-type="wiki" title="《差旅报销制度》" type="doc"></cite>，以及 ${ORIGIN}/docx/Linked2?from=x 和 <cite doc-id="Secret" file-type="docx" title="内部文档" type="doc"></cite>`,
          `负责人 <cite type="user" user-id="ou_1" user-name="小王"></cite>`,
        ].join("\n\n"),
      },
      Linked1: { title: "差旅报销制度", content: `正文，回到 ${ORIGIN}/docx/Main` },
      Linked2: { title: "附录", content: `![](${ORIGIN}/file/IMG3) 另见 ${ORIGIN}/wiki/Deep 和 ${ORIGIN}/docx/Secret2` },
      Deep: { title: "第二层", content: `再往下 ${ORIGIN}/wiki/Deeper` },
      Secret2: "denied",
      Deeper: { title: "第三层", content: "不读" },
      Secret: "denied",
    });
    const r = await importLarkDocument(app, "personal", `${ORIGIN}/docx/Main?from=chat`);
    expect(r.status).toBe("created");
    const src = (await one<{ text: string; uri: string; meta: string }>(app.db, "select text, uri, meta from sources where id = ?", r.id))!;
    expect(src.uri).toBe(`${ORIGIN}/docx/Main`);
    const files = [...src.text.matchAll(/omem-file:([\w.]+)/g)].map((m) => m[1]);
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const f of files) expect(existsSync(join(app.filesDir, f))).toBe(true);
    expect(src.text).toMatch(/!\[架构图\]\(omem-file:[a-f0-9]{16}\.png\)/);
    // DocxXML images, whiteboards and videos become HTML: they often sit inside tables.
    expect(src.text).toMatch(/<img src="omem-file:[a-f0-9]{16}\.png" alt="截图：报销流程" \/>/);
    expect(src.text).toMatch(/<img src="omem-file:[\w.]+" alt="画板" \/>/);
    expect(src.text).toMatch(/<video src="omem-file:[\w.]+" controls preload="metadata" title="演示.mp4"><\/video>/);
    // 60 MB is under the default 100 MB limit; 110 MB is not.
    expect(src.text).toContain('title="讲解.mp4"');
    expect(src.text).toContain(`<a href="${ORIGIN}/docx/Main">视频：长录屏.mov（110 MB，未下载，在飞书中查看）</a>`);
    expect(src.text).toContain("| 梨,大 | 5 |");
    const direct = await directLines(app, await getSource(app, r.id), src.text);
    const at = (name: string) => src.text.split("\n").findIndex(l => l.includes(name)) + 1;
    expect(direct?.(at("按申请单统计"))).toBe(true);
    for (const inline of ["梨,大", "同步块正文"]) {
      expect(at(inline)).toBeGreaterThan(0);
      expect(direct?.(at(inline))).toBe(false);
    }
    expect(src.text).toContain(`<a href="${ORIGIN}/base/BT1?table=tbl1">多维表格</a>`);
    expect(src.text).toContain("同步块正文");
    expect(src.text).toContain("@小王");
    expect(src.text).not.toMatch(/feishu\.cn\/file\//);
    expect(src.text).not.toMatch(/<(whiteboard|source|sheet|cite)\b|<img(?! src="omem-file:)/);

    // Linked docs: imported, linked locally; the one without permission stays a Feishu link and is recorded.
    // Two levels by default: Main → Linked1, Linked2 → Deep; Deeper is not read.
    expect(r.related).toHaveLength(3);
    expect(await one(app.db, "select id from sources where uri = ?", `${ORIGIN}/wiki/Deeper`)).toBeUndefined();
    const deep = (await one<{ id: string; text: string }>(app.db, "select id, text from sources where uri = ?", `${ORIGIN}/wiki/Deep`))!;
    expect(deep.text).toContain(`${ORIGIN}/wiki/Deeper`);
    const linked1 = (await one<{ id: string; text: string }>(app.db, "select id, text from sources where uri = ?", `${ORIGIN}/wiki/Linked1`))!;
    const linked2 = (await one<{ id: string; text: string }>(app.db, "select id, text from sources where uri = ?", `${ORIGIN}/docx/Linked2`))!;
    expect(src.text).toContain(`<a href="src:${linked1.id}">《差旅报销制度》</a>`);
    expect(src.text).toContain(`(src:${linked2.id})`);
    expect(src.text).toContain(`<a href="${ORIGIN}/docx/Secret">内部文档</a>`);
    // A link back to the doc being imported is filled in once it is saved.
    expect(linked1.text).toContain(`(src:${r.id})`);
    expect(linked2.text).toContain("omem-file:");
    expect(linked2.text).toContain(`(src:${deep.id})`);
    expect(r.missing.map((m) => m.url)).toEqual([`${ORIGIN}/docx/Secret`, `${ORIGIN}/docx/Secret2`]);
    expect(await missingDocs(app)).toMatchObject([{ url: `${ORIGIN}/docx/Secret2`, parents: [linked2.id] }, { url: `${ORIGIN}/docx/Secret`, parents: [r.id] }]);
    // What happened to this document is a record on the web only; the docs the owner could ask access for
    // are told once, with the day's other progress.
    expect(await all(app.db, "select title, json_extract(context,'$.urgency') urgency from notifications order by rowid")).toEqual([
      { title: "《项目 A 方案》：链接的飞书文档中有 2 篇读不到", urgency: "silent" },
      { title: "有 2 篇链接的飞书文档没有权限读", urgency: "later" },
    ]);
    // One reason for the lot, not the same long error after every doc.
    const notice = (await listNotifications(app, "owner")).find((n) => n.title.startsWith("《项目 A 方案》"))!;
    expect(notice.body).toMatch(/^没有权限：\n- \[/);
    expect(notice.body).not.toMatch(/permission denied|docs-missing/);
    const denied = (await listNotifications(app, "owner")).find((n) => n.title.startsWith("有 2 篇"))!;
    expect(denied.body).toMatch(/^想读的打开链接申请权限/);
    expect(denied.body).toContain(`[内部文档](${ORIGIN}/docx/Secret)（在《项目 A 方案》里）`);
    expect(denied.body).not.toMatch(/permission denied|docs-missing/);
    expect(notice.link).toBe(`${ORIGIN}/docx/Main`);
    expect(JSON.stringify(await notificationCard(app, { ...notice, userId: "owner" }))).toContain(`"default_url":"${ORIGIN}/docx/Main"`);

    // Seven media in all (including the synced block's and a linked doc's); Main is read once despite the link back.
    expect(calls.filter((c) => c[1] === "+media-download")).toHaveLength(7);
    expect(calls.filter((c) => c[1] === "+fetch" && c[3].endsWith("/Main"))).toHaveLength(1);
    // Read again: cached media are not downloaded again, linked docs read today are not read again.
    const second = fakeCli({ Main: { title: "项目 A 方案", content: `![架构图](${ORIGIN}/file/IMG1) <cite doc-id="Linked1" file-type="wiki" title="制度" type="doc"></cite>`, revision: 2 } });
    const again = await importLarkDocument(app, "personal", `${ORIGIN}/docx/Main`);
    expect(again).toMatchObject({ id: r.id, status: "updated", related: [] });
    expect(second.map((c) => c[1])).toEqual(["+fetch", "+node-get"]);
  });

  it("飞书文档换成本地链接时保留后面的正文，回链只匹配完整的文档标识", async ({ onTestFinished }) => {
    const app = await testApp();
    onTestFinished(() => app.db.close());
    const root = "https://tenant.larkoffice.com/docx/Main";
    const first = "https://tenant.larkoffice.com/docx/A";
    const second = "https://tenant.larkoffice.com/docx/B";
    const other = `${root}2`;
    const untouched = `另见${other}。还有[说明](${other})和<a href="${other}">附件</a>。`;
    fakeCli({
      Main: { title: "周报", content: `请看${first}/?from=chat，另有${second}?from=chat&amp;lang=en。周五确认。\n${first}?filters=a,b,${second}` },
      A: { title: "进度", content: `回到${root}/?from=chat&amp;lang=en#section，${untouched}` },
      B: { title: "计划", content: "安排联调" },
    });
    const result = await importLarkDocument(app, "personal", root, { depth: 1 });
    const doc = (uri: string) => one<{ id: string; text: string }>(app.db, "select id, text from sources where uri = ?", uri);
    const a = await doc(first), b = await doc(second);
    expect(result.related).toHaveLength(2);
    expect((await doc(root))!.text).toBe(`请看[进度](src:${a!.id})，另有[计划](src:${b!.id})。周五确认。\n[进度](src:${a!.id}),[计划](src:${b!.id})`);
    expect(a!.text).toBe(`回到[周报](src:${result.id})，${untouched}`);
  });

  it("retries docs without permission and only rewrites the link in the parent", async () => {
    const app = await testApp();
    fakeCli({ Main: { title: "周报", content: `见 <cite doc-id="Secret" file-type="docx" title="内部文档" type="doc"></cite>` }, Secret: "denied" });
    const r = await importLarkDocument(app, "personal", `${ORIGIN}/docx/Main`);
    expect(r.missing).toHaveLength(1);
    // Throttled to every 6 hours unless forced.
    expect((await retryMissingDocs(app)).tried).toBe(0);
    fakeCli({ Secret: { title: "内部文档", content: "现在能读了" } });
    const retried = await retryMissingDocs(app, { force: true });
    expect(retried.imported).toHaveLength(1);
    const secret = retried.imported[0].id;
    const parent = (await one<{ text: string; meta: string }>(app.db, "select text, meta from sources where id = ?", r.id))!;
    expect(parent.text).toBe(`见 <a href="src:${secret}">内部文档</a>`);
    expect(JSON.parse(parent.meta).missing).toEqual({});
    expect(await missingDocs(app)).toEqual([]);
  });

  it("keeps linked-document failures and retries separate by reader, even in a shared space", async () => {
    const app = await testApp();
    testLarkConfig(app).appId = "cli_test";
    const reader = await createUser(app, { id: "member", name: "小王" });
    const connect = () => storeConnection(app, { userId: reader.id, provider: "lark", accountId: "member_lark", accountName: reader.name, scopes: scopesFor("lark", ["docs"]), accessToken: "test-token" });
    const connection = await connect();
    const space = await createSpace(app, { id: "project-a", name: "项目 A" });
    await addMember(app, space.id, reader.id, "editor");
    const linked = `${ORIGIN}/docx/Linked`;
    const memberReads: (string | undefined)[] = [];
    fakeCli({ Member: { title: "成员周报", content: linked }, Owner: { title: "本人周报", content: linked }, Linked: "denied" },
      (args, actor) => { if (args[1] === "+fetch") memberReads.push(actor); });
    const member = await asLarkUser(app, reader.id, () => importLarkDocument(app, space.id, `${ORIGIN}/docx/Member`));
    expect(memberReads).toEqual([reader.id, reader.id]);
    expect(await all(app.db, "select id from notifications")).toEqual([]);
    const owner = await importLarkDocument(app, space.id, `${ORIGIN}/docx/Owner`);
    expect(await all(app.db, "select title, user_id from notifications order by rowid")).toEqual([{ title: "《本人周报》：链接的飞书文档中有 1 篇读不到", user_id: "owner" }, { title: "有 1 篇链接的飞书文档没有权限读", user_id: "owner" }]);
    expect((await missingDocs(app)).map((m) => m.parents)).toEqual(expect.arrayContaining([[member.id], [owner.id]]));

    const retries: (string | undefined)[] = [];
    fakeCli({ Linked: { title: "附录", content: "正文" } }, (args, actor) => { if (args[1] === "+fetch") retries.push(actor); });
    await deleteConnection(app, connection.id);
    expect(await retryMissingDocs(app, { force: true })).toMatchObject({ tried: 1 });
    expect(retries).toEqual([undefined]);
    expect(await missingDocs(app)).toMatchObject([{ parents: [member.id], tries: 0 }]);
    expect(await one(app.db, "select text from sources where id = ?", member.id)).toEqual({ text: linked });
    await connect();
    expect(await retryMissingDocs(app, { force: true })).toMatchObject({ tried: 1 });
    expect(retries).toEqual([undefined, reader.id]);
    expect(await missingDocs(app)).toEqual([]);
  });

  it("forces retries only for failures with a recorded reader", async () => {
    const app = await testApp();
    testLarkConfig(app).appId = "cli_test";
    const member = await createUser(app, { id: "member", name: "小王" });
    await storeConnection(app, { userId: member.id, provider: "lark", accountId: "member_lark", accountName: member.name, scopes: scopesFor("lark", ["docs"]), accessToken: "test-token" });
    const personal = personalSpaceId(member.id);
    const parent = async (spaceId: string, capturedBy: string) => (await upsertSource(app, { spaceId, kind: "doc", uri: `${ORIGIN}/docx/${capturedBy}`, title: "周报", text: "原文", meta: { capturedBy } })).id;
    const memberParent = await parent(personal, member.id);
    const ownerParent = await parent("personal", "owner");
    const entry = (token: string, spaceId: string, parents: string[]) => ({ url: `${ORIGIN}/docx/${token}`, spaceId, parents, error: "没有权限", since: new Date().toISOString(), tries: 0, lastTry: 0 });
    await run(app.db, "insert into kv(key,value) values(?, ?)", "lark_doc_missing:reader:" + member.id, JSON.stringify([entry("MemberLink", personal, [memberParent])]));
    await run(app.db, "insert into kv(key,value) values(?, ?)", OWNER_QUEUE, JSON.stringify([entry("OwnerLink", "personal", [ownerParent])]));
    await run(app.db, "insert into kv(key,value) values('lark_doc_missing:unattributed', ?)", JSON.stringify([
      { ...entry("MixedLink", personal, [memberParent, ownerParent]), gaveUp: "reader" },
    ]));
    const reads: [string, string | undefined][] = [];
    fakeCli({ MemberLink: "denied", OwnerLink: "denied", MixedLink: "denied" }, (args, reader) => {
      if (args[1] === "+fetch") reads.push([args[args.indexOf("--doc") + 1], reader]);
    });
    expect(await retryMissingDocs(app, { force: true })).toEqual({ tried: 2, imported: [] });
    expect(reads).toEqual(expect.arrayContaining([[`${ORIGIN}/docx/MemberLink`, member.id], [`${ORIGIN}/docx/OwnerLink`, undefined]]));
    expect((await missingDocs(app, { all: true })).find((m) => m.url.endsWith("/MixedLink"))).toMatchObject({ gaveUp: "reader", tries: 0 });
  });

  it("uses the stored reader for update checks and refreshes of member documents", async () => {
    const app = await testApp();
    testLarkConfig(app).appId = "cli_test";
    const member = await createUser(app, { id: "member", name: "小王" });
    const connection = await storeConnection(app, { userId: member.id, provider: "lark", accountId: "member_lark", accountName: member.name, scopes: scopesFor("lark", ["docs"]), accessToken: "test-token" });
    const spaceId = personalSpaceId(member.id);
    const uri = `${ORIGIN}/docx/Member`;
    await upsertSource(app, { spaceId, kind: "doc", uri, title: "周报", text: "旧内容", meta: { via: "lark-cli", capturedBy: member.id, revision: "1", fetchedAt: "2026-01-01T00:00:00Z" } });
    const tokens: [string, string | undefined][] = [];
    fakeCli({ Member: { title: "周报", content: "新内容", revision: 2, edited: Math.floor(Date.now() / 1000) } }, (args, reader) => {
      if (args[1] === "metas" || args[1] === "+fetch") tokens.push([args[1], reader]);
    });
    expect(await checkLarkDocs(app, { force: true })).toMatchObject({ checked: 1, edited: 1 });
    await run(app.db, "update sources set meta = json_set(meta, '$.fetchedAt', ?) where uri = ?", "2026-01-01T00:00:00Z", uri);
    expect(await refreshLarkDocs(app, { space: spaceId })).toMatchObject({ done: 1 });
    expect(tokens).toEqual([["metas", member.id], ["+fetch", member.id], ["+fetch", member.id]]);
    await deleteConnection(app, connection.id);
    expect(await checkLarkDocs(app, { force: true })).toMatchObject({ checked: 0 });
    expect(await refreshLarkDocs(app, { space: spaceId })).toMatchObject({ skipped: 1 });
    expect(tokens).toHaveLength(3);
  });

  it("refreshes old copies without handing unchanged content to ingest", async () => {
    const app = await testApp();
    await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `${ORIGIN}/wiki/Old`, title: "旧文档", text: `![](${ORIGIN}/file/IMG9)`, meta: { url: `${ORIGIN}/wiki/Old`, via: "lark-cli", depth: 2 } });
    fakeCli({ Old: { title: "旧文档", content: `![](${ORIGIN}/file/IMG9)\n\n${ORIGIN}/docx/New` }, New: { title: "新链接的文档", content: "新内容" } });
    const r = await refreshLarkDocs(app);
    expect(r).toMatchObject({ total: 1, done: 1, failed: 0 });
    const old = (await one<{ id: string; text: string }>(app.db, "select id, text from sources where uri = ?", `${ORIGIN}/wiki/Old`))!;
    expect(old.text).toContain("omem-file:");
    const added = (await one<{ id: string }>(app.db, "select id from sources where uri = ?", `${ORIGIN}/docx/New`))!;
    // Only the newly linked doc is new material; the old one only had its media made local.
    expect(r.changed).toEqual([{ spaceId: "personal", ids: [added.id] }]);
  });

  it("turns DocxXML layout blocks into HTML whose Markdown still renders", async () => {
    const app = await testApp();
    fakeCli({
      Main: {
        title: "周报",
        content: [
          `<grid>\n<column width-ratio="0.500000">\n![图示 uiMaps\\[i\\] 映射](${ORIGIN}/file/IMGA)\n</column>\n<column width-ratio="0.500000">\n**右栏**\n</column>\n</grid>`,
          `<callout emoji="💡"><p>提示</p></callout>`,
          `<table><tr><td><img alt="表里的图" src="IMGB"/></td><td><cite doc-id="Sub" file-type="docx" title="子文档" type="doc"></cite></td></tr></table>`,
          `<button action="OpenLink" src="https://example.com/x">观看回放</button>`,
          `<bookmark name="工单" href="https://example.com/t?a=1&amp;b=2"></bookmark>`,
          `<checkbox done="true">已完成</checkbox> <checkbox done="false">未完成</checkbox>`,
          `<sub-page-list wiki-token="W"><sub-page doc-id="Page1" file-type="docx" title="子页面"/></sub-page-list>`,
          `<chat_card name="项目群" chat-id="oc_x"></chat_card>`,
        ].join("\n\n"),
      },
      Sub: { title: "子文档", content: "x" },
      Page1: { title: "子页面", content: "y" },
    });
    const r = await importLarkDocument(app, "personal", `${ORIGIN}/docx/Main`);
    const text = (await one<{ text: string }>(app.db, "select text from sources where id = ?", r.id))!.text;
    expect(text).toMatch(/<div class="doc-grid">\n\n+<div class="doc-col" style="flex-grow: 50">\n\n!\[图示 uiMaps\\\[i\\\] 映射\]\(omem-file:/);
    expect(text).toContain('<blockquote class="doc-callout">\n\n💡 <p>提示</p>');
    expect(text).toMatch(/<td><img src="omem-file:[\w.]+" alt="表里的图" \/><\/td><td><a href="src:s\w+">子文档<\/a><\/td>/);
    expect(text).toContain('<a href="https://example.com/x">观看回放</a>');
    expect(text).toContain('<a href="https://example.com/t?a=1&amp;b=2">工单</a>');
    expect(text).toContain("☑ 已完成 ☐ 未完成");
    expect(text).toMatch(/- <a href="src:s\w+">子页面<\/a>/);
    expect(text).toContain("［群：项目群］");
    expect(text).not.toMatch(/<(grid|column|callout|button|bookmark|checkbox|sub-page|chat_card)\b/);
    expect(r.related).toHaveLength(2);
  });

  it("falls back to the preview when media cannot be downloaded", async () => {
    const app = await testApp();
    const calls = fakeCli({ Main: { title: "周报", content: `![可预览](${ORIGIN}/file/NODL1)\n\n![都不行](${ORIGIN}/file/NONE1)` } });
    const r = await importLarkDocument(app, "personal", `${ORIGIN}/docx/Main`);
    const src = (await one<{ text: string; meta: string }>(app.db, "select text, meta from sources where id = ?", r.id))!;
    expect(src.text).toMatch(/!\[可预览\]\(omem-file:/);
    expect(src.text).toContain(`![都不行](${ORIGIN}/file/NONE1)`);
    expect(JSON.parse(src.meta).media.NONE1).toBe("");
    expect(calls.filter((c) => c[1] === "+media-preview").map((c) => c[3])).toEqual(["NODL1", "NONE1"]);
  });

  it("takes the media size limit and link depth from the config", async () => {
    const app = await testApp();
    testLarkConfig(app).capture = { ...testLarkConfig(app).capture, docMediaMaxMB: 1, docLinkDepth: 0 };
    fakeCli({ Main: { title: "周报", content: `<source name="a.mp4" mime="video/mp4" size="2097152" token="V"/> ${ORIGIN}/docx/Other` }, Other: { title: "另一篇", content: "x" } });
    const r = await importLarkDocument(app, "personal", `${ORIGIN}/docx/Main`);
    const text = (await one<{ text: string }>(app.db, "select text from sources where id = ?", r.id))!.text;
    expect(text).toContain("（2.0 MB，未下载，在飞书中查看）");
    expect(r.related).toEqual([]);
    expect(text).toContain(`${ORIGIN}/docx/Other`);
  });

  it("gives up on unreadable docs after the configured tries, or when told to", async () => {
    const app = await testApp();
    testLarkConfig(app).capture = { ...testLarkConfig(app).capture, docRetryMax: 2, docRetryHours: 1 };
    fakeCli({ Main: { title: "周报", content: `${ORIGIN}/docx/A ${ORIGIN}/docx/B` }, A: "denied", B: "denied" });
    await importLarkDocument(app, "personal", `${ORIGIN}/docx/Main`);
    expect(await missingDocs(app)).toHaveLength(2);
    for (const n of await all(app.db, "select body from notifications")) expect(n).toMatchObject({ body: expect.stringContaining("每 1 小时重试，最多 2 次") });
    // Not yet due; then due (an hour later) twice → given up, quietly.
    expect((await retryMissingDocs(app)).tried).toBe(0);
    const later = () => run(app.db, "update kv set value = replace(value, '\"lastTry\":', '\"lastTry\":-') where key = ?", OWNER_QUEUE);
    await later();
    expect((await retryMissingDocs(app)).tried).toBe(2);
    await later();
    expect((await retryMissingDocs(app)).tried).toBe(2);
    expect(await missingDocs(app)).toEqual([]);
    expect((await missingDocs(app, { all: true })).map((m) => m.gaveUp)).toEqual(["tries", "tries"]);
    await later();
    expect((await retryMissingDocs(app)).tried).toBe(0);
    // Seen again in another doc: no new notification.
    fakeCli({ Other: { title: "月报", content: `${ORIGIN}/docx/A` }, A: "denied" });
    await importLarkDocument(app, "personal", `${ORIGIN}/docx/Other`);
    expect(await all(app.db, "select id from notifications")).toHaveLength(2);
    // Asked explicitly: retried even after giving up, unless dismissed by the owner.
    const list = await missingDocs(app, { all: true });
    list.find((m) => m.url.endsWith("/B"))!.gaveUp = "owner";
    await run(app.db, "update kv set value = ? where key = ?", JSON.stringify(list), OWNER_QUEUE);
    fakeCli({ A: { title: "能读了", content: "x" }, B: { title: "也能读了", content: "y" } });
    const forced = await retryMissingDocs(app, { force: true });
    expect(forced).toMatchObject({ tried: 1, imported: [{ spaceId: "personal" }] });
    expect((await missingDocs(app, { all: true })).map((m) => m.url)).toEqual([`${ORIGIN}/docx/B`]);
  });

  it("gives up at once on deleted docs and links that are not docs, without telling", async () => {
    const app = await testApp();
    setLarkCliForTests(async (args) => {
      const token = args[args.indexOf("--doc") + 1].split("/").pop();
      if (token === "Main") return { ok: true, data: { document: { revision_id: 1, content: `<title>周报</title>\n${ORIGIN}/docx/Gone ${ORIGIN}/wiki/Sheet ${ORIGIN}/docx/Locked` } } };
      if (token === "Gone") throw new Error("飞书 CLI：api unknown 3380003 Document page has been deleted.");
      if (token === "Sheet") throw new Error("飞书 CLI：api unknown 3380002 Unsupported document type 'sheet'. Only docx is supported.");
      throw new Error("飞书 CLI：api unknown 3380004 No permission to operate on this document");
    });
    await importLarkDocument(app, "personal", `${ORIGIN}/docx/Main`);
    expect((await missingDocs(app)).map((m) => m.url)).toEqual([`${ORIGIN}/docx/Locked`]);
    expect((await missingDocs(app, { all: true })).filter((m) => m.gaveUp === "gone")).toHaveLength(2);
    expect((await all(app.db, "select title from notifications order by rowid")).map((n: any) => n.title)).toEqual(["《周报》：链接的飞书文档中有 1 篇读不到", "有 1 篇链接的飞书文档没有权限读"]);
  });

  it("tells docs without permission once a day, and nothing about ones the owner can do nothing for", async () => {
    const app = await testApp();
    const denied = "飞书 CLI：api unknown 3380004 No permission to operate on this document";
    setLarkCliForTests(async (args) => {
      const token = args[args.indexOf("--doc") + 1].split("/").pop()!;
      if (token === "Mon") return { ok: true, data: { document: { revision_id: 1, content: `<title>周一例会</title>\n${ORIGIN}/docx/Locked1 ${ORIGIN}/docx/Flaky` } } };
      if (token === "Tue") return { ok: true, data: { document: { revision_id: 1, content: `<title>周二例会</title>\n${ORIGIN}/docx/Locked2 ${ORIGIN}/docx/Locked3` } } };
      if (token === "Wed") return { ok: true, data: { document: { revision_id: 1, content: `<title>周三例会</title>\n${ORIGIN}/docx/Flaky2` } } };
      throw new Error(token.startsWith("Flaky") ? "飞书 CLI：network timeout" : denied);
    });
    const told = () => all<{ id: string; title: string; body: string; urgency: string; replaces: string | null; held: number | null }>(app.db,
      "select id, title, body, json_extract(context,'$.urgency') urgency, json_extract(context,'$.replaces') replaces, json_extract(context,'$.held') held from notifications where json_extract(context,'$.cause') = 'lark-docs:no-permission' order by rowid");
    await importLarkDocument(app, "personal", `${ORIGIN}/docx/Mon`);
    expect(await told()).toMatchObject([{ title: "有 1 篇链接的飞书文档没有权限读", urgency: "later", held: 1 }]);
    // More the same day: the same notification, now with all three; still waiting for its time of day, not sent on its own.
    await importLarkDocument(app, "personal", `${ORIGIN}/docx/Tue`);
    const [first, second] = await told();
    expect(second).toMatchObject({ title: "有 3 篇链接的飞书文档没有权限读", replaces: first.id, held: 1 });
    expect(second.body).toContain("Locked1");
    expect(second.body).toContain("Locked3");
    expect(second.body).not.toContain("Flaky");
    expect(await one(app.db, "select 1 from notifications where id = ? and read_at is not null", first.id)).toBeTruthy();
    // Only a network failure: retried by itself, nothing for the owner to do, so only the record on the web.
    await importLarkDocument(app, "personal", `${ORIGIN}/docx/Wed`);
    expect(await told()).toHaveLength(2);
    expect(await all(app.db, "select json_extract(context,'$.urgency') urgency from notifications where title like '《周三例会》%'")).toEqual([{ urgency: "silent" }]);
    // The next day it is told anew.
    await run(app.db, "update notifications set at = ?, context = json_set(context, '$.since', ?) where id = ?", new Date(Date.now() - 25 * 3600_000).toISOString(), new Date(Date.now() - 25 * 3600_000).toISOString(), second.id);
    setLarkCliForTests(async (args) => {
      const token = args[args.indexOf("--doc") + 1].split("/").pop()!;
      if (token === "Thu") return { ok: true, data: { document: { revision_id: 1, content: `<title>周四例会</title>\n${ORIGIN}/docx/Locked4` } } };
      throw new Error(denied);
    });
    await importLarkDocument(app, "personal", `${ORIGIN}/docx/Thu`);
    expect((await told()).at(-1)).toMatchObject({ title: "有 1 篇链接的飞书文档没有权限读", replaces: null });
  });

  it("dismisses unreadable docs on request", async () => {
    const app = await testApp();
    fakeCli({ Main: { title: "周报", content: `${ORIGIN}/docx/A ${ORIGIN}/docx/B` }, A: "denied", B: "denied" });
    await importLarkDocument(app, "personal", `${ORIGIN}/docx/Main`);
    expect(await ignoreMissingDocs(app, [`${ORIGIN}/docx/A`])).toBe(1);
    expect((await missingDocs(app)).map((m) => m.url)).toEqual([`${ORIGIN}/docx/B`]);
    expect(await ignoreMissingDocs(app, "all")).toBe(1);
    expect(await missingDocs(app)).toEqual([]);
    expect((await retryMissingDocs(app, { force: true })).tried).toBe(0);
  });

  it("resumes a refresh where it stopped and skips docs already read in it", async () => {
    const app = await testApp();
    for (const t of ["D1", "D2", "D3"])
      await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `${ORIGIN}/docx/${t}`, title: t, text: "旧", meta: { url: `${ORIGIN}/docx/${t}`, via: "lark-cli", depth: 2 } });
    // Read newest first (D1, D2, D3); D3 was read two days ago, so D1's link to it is followed.
    for (const [t, days] of [["D1", 0], ["D2", 1], ["D3", 2]] as const)
      await run(app.db, "update sources set updated_at = ? where uri = ?", new Date(Date.now() - days * 86400_000).toISOString(), `${ORIGIN}/docx/${t}`);
    const calls = fakeCli({ D1: { title: "D1", content: `链到 ${ORIGIN}/docx/D3` }, D2: { title: "D2", content: "二" }, D3: { title: "D3", content: "三" } });
    await startRefresh(app);
    // Interrupted after the first doc (as if the service restarted).
    let n = 0;
    await continueRefresh(app, { stop: () => n++ >= 1 });
    expect(JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = 'lark_docs_refresh'"))!.value).todo).toHaveLength(2);
    const s = (await continueRefresh(app))!;
    expect(s).toMatchObject({ total: 3, done: 2, skipped: 1, todo: [] });
    expect(await one(app.db, "select value from kv where key = 'lark_docs_refresh'")).toBeUndefined();
    // Every doc fetched once: D3 came in as D1's link and was not read again.
    const fetched = calls.filter((c) => c[1] === "+fetch").map((c) => c[3].split("/").pop());
    expect(fetched.sort()).toEqual(["D1", "D2", "D3"]);
  });

  it("checks for updates at growing intervals and reads again only what was edited", async () => {
    const app = await testApp();
    const day = 86400_000;
    const now = Date.now();
    const iso = (t: number) => new Date(t).toISOString();
    const steps = [7, 30, 90, 180, 365];
    expect(docDue({}, now, steps)).toBe(true);
    expect(docDue({ modifiedAt: iso(now - 3 * day), checkedAt: iso(now - day) }, now, steps)).toBe(false);
    expect(docDue({ modifiedAt: iso(now - 8 * day), checkedAt: iso(now - 5 * day) }, now, steps)).toBe(true);
    expect(docDue({ modifiedAt: iso(now - 8 * day), checkedAt: iso(now - day) }, now, steps)).toBe(false);
    expect(docDue({ modifiedAt: iso(now - 40 * day), checkedAt: iso(now - 20 * day) }, now, steps)).toBe(true);
    expect(docDue({ modifiedAt: iso(now - 400 * day), checkedAt: iso(now - 30 * day) }, now, steps)).toBe(false);

    fakeCli({ Same: { title: "没改", content: "一" }, Edited: { title: "改过", content: "旧" } });
    const same = await importLarkDocument(app, "personal", `${ORIGIN}/docx/Same`);
    const edited = await importLarkDocument(app, "personal", `${ORIGIN}/docx/Edited`);
    const past = Math.floor((now - 10 * day) / 1000);
    const calls = fakeCli({ Same: { title: "没改", content: "一", edited: past }, Edited: { title: "改过", content: "新内容", revision: 2, edited: Math.floor(now / 1000) + 60 } });
    const r = await checkLarkDocs(app);
    expect(r).toMatchObject({ checked: 2, edited: 1, changed: [{ spaceId: "personal", ids: [edited.id] }] });
    expect(calls.filter((c) => c[1] === "+fetch").map((c) => c[3].split("/").pop())).toEqual(["Edited"]);
    const meta = JSON.parse((await one<{ meta: string }>(app.db, "select meta from sources where id = ?", same.id))!.meta);
    expect(meta.modifiedAt).toBe(iso(past * 1000));
    expect(meta.checkedAt).toBeTruthy();
    // Checked just now: nothing is due.
    expect((await checkLarkDocs(app)).checked).toBe(0);
  });

  it("downloads a doc's media a few at a time", async () => {
    const app = await testApp();
    let running = 0;
    let peak = 0;
    const content = Array.from({ length: 10 }, (_, i) => `![图${i}](${ORIGIN}/file/IMG${i})`).join("\n\n");
    setLarkCliForTests(async (args, cwd) => {
      const flag = (n: string) => args[args.indexOf(n) + 1];
      if (args[1] === "+fetch") return { ok: true, data: { document: { revision_id: 1, content: `<title>图多</title>\n${content}` } } };
      if (args[0] === "wiki" && args[1] === "+node-get") throw new Error("131014 not mounted in wiki");
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(join(cwd!, flag("--output")), Buffer.concat([PNG, Buffer.from(flag("--token"))]));
      running--;
      return { ok: true, data: {} };
    });
    const r = await importLarkDocument(app, "personal", `${ORIGIN}/docx/Main`);
    const text = (await one<{ text: string }>(app.db, "select text from sources where id = ?", r.id))!.text;
    expect(text.match(/omem-file:/g)).toHaveLength(10);
    expect(peak).toBe(4);
  });

  it("keeps media downloads to a few at a time across docs read together", async () => {
    const app = await testApp();
    let running = 0;
    let peak = 0;
    // The doc's token is the last part of the link given to --doc.
    const content = (doc: string) => Array.from({ length: 8 }, (_, i) => `![图${i}](${ORIGIN}/file/${doc.split("/").pop()}IMG${i})`).join("\n\n");
    setLarkCliForTests(async (args, cwd) => {
      const flag = (n: string) => args[args.indexOf(n) + 1];
      if (args[1] === "+fetch") return { ok: true, data: { document: { revision_id: 1, content: `<title>${flag("--doc")}</title>\n${content(flag("--doc"))}` } } };
      if (args[0] === "wiki" && args[1] === "+node-get") throw new Error("131014 not mounted in wiki");
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 20));
      writeFileSync(join(cwd!, flag("--output")), Buffer.concat([PNG, Buffer.from(flag("--token"))]));
      running--;
      return { ok: true, data: {} };
    });
    const docs = await Promise.all(["DocA", "DocB", "DocC"].map((d) => importLarkDocument(app, "personal", `${ORIGIN}/docx/${d}`)));
    for (const r of docs) expect((await one<{ text: string }>(app.db, "select text from sources where id = ?", r.id))!.text.match(/omem-file:/g)).toHaveLength(8);
    expect(peak).toBe(4);
  });

  it("reading docs again follows only the levels each was reached with", async () => {
    const app = await testApp();
    // A given → B (its link) → C (link of a link) → D (not read).
    const calls = fakeCli({
      A: { title: "A", content: `${ORIGIN}/docx/B` },
      B: { title: "B", content: `${ORIGIN}/docx/C` },
      C: { title: "C", content: `${ORIGIN}/docx/D` },
      D: { title: "D", content: "不该读到" },
    });
    await importLarkDocument(app, "personal", `${ORIGIN}/docx/A`);
    const depthOf = async (t: string) => JSON.parse((await one<{ meta: string }>(app.db, "select meta from sources where uri = ?", `${ORIGIN}/docx/${t}`))!.meta).depth;
    expect([await depthOf("A"), await depthOf("B"), await depthOf("C")]).toEqual([2, 1, 0]);
    expect(await one(app.db, "select id from sources where uri = ?", `${ORIGIN}/docx/D`)).toBeUndefined();
    // Read everything again (as if a day later): C still does not reach D, B does not reach past C.
    await run(app.db, "update sources set updated_at = '2000-01-01T00:00:00Z'");
    calls.length = 0;
    await refreshLarkDocs(app);
    expect(await one(app.db, "select id from sources where uri = ?", `${ORIGIN}/docx/D`)).toBeUndefined();
    expect([await depthOf("A"), await depthOf("B"), await depthOf("C")]).toEqual([2, 1, 0]);
    // C given directly later: it may follow two levels now.
    await importLarkDocument(app, "personal", `${ORIGIN}/docx/C`);
    expect(await depthOf("C")).toBe(2);
    expect(await one(app.db, "select id from sources where uri = ?", `${ORIGIN}/docx/D`)).toBeTruthy();
  });

  it("turns CSV into a Markdown table", () => {
    expect(csvToTable('a,b\n1,"x|y"\n2\n')).toBe("| a | b |\n| --- | --- |\n| 1 | x\\|y |\n| 2 |  |");
    expect(csvToTable("h\n1\n2\n3", 2)).toContain("另有 1 行未展开");
  });
});

describe("bold in Feishu docs", () => {
  it("writes bold as HTML outside code", async () => {
    const { boldAsHtml } = await import("../../../../../src/adapters/channels/lark/docs/lark-docs.ts");
    expect(boldAsHtml("- **AI：**为开发提供 `a**b**c`\n\n```\nx = **y**\n```\n**右栏**")).toBe("- <b>AI：</b>为开发提供 `a**b**c`\n\n```\nx = **y**\n```\n<b>右栏</b>");
  });
});
