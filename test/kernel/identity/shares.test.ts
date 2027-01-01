import { seqMap } from "../../../src/core/seq.ts";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { all, one, run, tx } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, removeMember } from "../../../src/core/users.ts";
import { createRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { listShares, prepareShare, readShare, revokeShare } from "../../../src/kernel/identity/shares.ts";
import { assignRun, releaseAssignment } from "../../../src/kernel/identity/run-subjects.ts";
import { citationLabel, resolveCardCitations, resolveCitations, resolveCitationsNow, restoreWorkFileLinks } from "../../../src/kernel/channels/citations.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { viewCard } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { larkCardMarkdown } from "../../../src/adapters/channels/lark/cards/lark-markdown.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(async () => {
  setLarkCliForTests(null);
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

const CHAT = "oc_demo1";
const tokenOf = (md: string) => /#\/share\/([A-Za-z0-9_-]{43})/.exec(md)?.[1] ?? null;

async function fixture() {
  const app = await testApp();
  apps.push(app);
  app.config.webUrl = "https://omem.example.test/";
  // A copy anyone with the link opens is made of a shared space's content only; the personal space's opens after a login.
  await createSpace(app, { id: "lib", name: "公共资料" });
  const code = await upsertSource(app, { spaceId: "lib", kind: "code", uri: "src/refund.ts", title: "src/refund.ts", text: Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") });
  const work = await upsertSource(app, { spaceId: "lib", kind: "work", uri: "work/investigations/refund", title: "退款排查", text: "# 退款排查\n结论见下\n| 时间 | 状态 |\n| --- | --- |\n| 10:00 | 失败 |\n| 10:05 | 成功 |\n依据 [原话](src:abc123def#L1) 和 mem:m0abcdefgh" });
  const doc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://tenant.larkoffice.com/docx/Guide", title: "退款说明", text: "申请后需确认" });
  const chat = await upsertSource(app, { spaceId: "lib", kind: "chat", uri: `lark:${CHAT}`, title: "退款改造群", text: "[2026-10-29 09:00] 小王: 退款失败了 (om_a1)\n[2026-10-29 09:01] 小李: 我看看 (om_a2)" });
  await run(app.db, "insert into lark_messages(message_id, chat_id, content, create_ms, source_id, line, position) values('om_a1', ?, '退款失败了', 1, ?, 1, 41)", CHAT, chat.id);
  await run(app.db, "insert into lark_messages(message_id, chat_id, content, create_ms, source_id, line) values('om_a2', ?, '我看看', 2, ?, 2)", CHAT, chat.id);
  const mem = await remember(app, { spaceId: "lib", kind: "fact", content: "退款失败多半是渠道超时，见 [记录](src:abc123def#L2)", sourceRefs: [] });
  await run(app.db, "insert into runs(id, kind, space_id, status, title, created_at, user_id) values('r_owner', 'ask', 'personal', 'done', '问答', '2026-10-29T10:00:00Z', 'owner')");
  return { app, code, work, doc, chat, mem };
}

describe("citations in messages sent outside omem", () => {
  it("只还原这次运行写的工作文件链接，保留行号、示例和代码块", async () => {
    const { app, work } = await fixture();
    const draft = await upsertSource(app, { spaceId: "personal", kind: "work", uri: "work/draft", title: "草稿", text: "初稿", meta: { runId: "r_owner" } });
    const link = `[草稿](src:${draft.id}#L1-L2)`;
    const examples = ["`src:" + draft.id + "`", "`引用 " + link + "`", "`[旧稿](src:" + work.id + ")`", "```md\n`" + link + "`\n```"].join("\n");
    const md = "看 `" + link + "`。\n" + examples;
    expect(await restoreWorkFileLinks(app, "r_owner", md)).toBe("看 " + link + "。\n" + examples);
    expect(await restoreWorkFileLinks(app, "r_other", md)).toBe(md);
  });

  it("links words that are part of the sentence and turns trailing references into numbers", async () => {
    const { app, code, work, doc, chat, mem } = await fixture();
    const md = [
      `按[退款说明](src:${doc.id}#L1)处理。[日志摘录](src:${work.id}#L3-L5)`,
      `代码在这里。[实现](src:${code.id}#L10-L12) [记录](mem:${mem.id})`,
      `小王说的。[原话](src:${chat.id}#L1-L1) [回复](src:${chat.id}#L2)`,
      "`[不动](src:x)` 和 ```\n[也不动](src:y)\n```",
    ].join("\n");
    const [out] = await resolveCitationsNow(app, [md], { runId: "r_owner", chatId: CHAT });
    const token = tokenOf(out)!;
    expect(token).toBeTruthy();
    const lines = out.split("\n");
    expect(lines[0]).toBe(`按[退款说明](https://tenant.larkoffice.com/docx/Guide)处理。[(1)](https://omem.example.test/#/share/${token}/0)`);
    expect(lines[1]).toBe(`代码在这里。[(2)](https://omem.example.test/#/share/${token}/1) [(3)](https://omem.example.test/#/share/${token}/2)`);
    // Feishu messages open in Feishu at the message when its position is known; without one, the chat
    // the answer goes to is where the reader already is, so the line is copied instead.
    expect(lines[2]).toBe(`小王说的。[(4)](https://applink.feishu.cn/client/chat/open?openChatId=${CHAT}&position=41) [(5)](https://omem.example.test/#/share/${token}/3)`);
    expect(out).toContain("`[不动](src:x)`");
    expect(out).toContain("[也不动](src:y)");
    expect(out).not.toContain("(mem:");

    // Only the hash is stored; the share holds copies of what was cited and nothing else.
    expect(await one(app.db, "select count(*) n from shares where token_hash = ?", token)).toEqual({ n: 0 });
    const share = (await readShare(app, token))!;
    expect(share.items.map((i) => [i.kind, i.label, i.mark])).toEqual([["source", "日志摘录", 1], ["source", "实现", 2], ["memory", "记录", 3], ["source", "回复", 5]]);
    const log = share.items[0] as Extract<typeof share.items[number], { kind: "source" }>;
    // Cited lines 3-5 of a table: starts at the table header, a few lines of context after.
    expect(log.start).toBe(1);
    expect(log.lines.at(-1)).toBe("依据 原话 和 ");
    const impl = share.items[1] as Extract<typeof share.items[number], { kind: "source" }>;
    expect([impl.start, impl.lines.length, impl.from, impl.to, impl.format, impl.path]).toEqual([7, 9, 10, 12, "code", "src/refund.ts"]);
    expect((share.items[2] as { text: string }).text).toBe("退款失败多半是渠道超时，见 记录");
    expect((await listShares(app, "owner"))[0]).toMatchObject({ runId: "r_owner", origin: "飞书 · 退款改造群", labels: ["日志摘录", "实现", "记录", "回复"], views: 1 });
  });

  it("without a web address or a run, leaves out what it cannot link and keeps inline words", async () => {
    const { app, code, mem } = await fixture();
    const md = `改动在[退款实现](src:${code.id}#L3)里。[记录](mem:${mem.id}) [[flows/refund|退款流程]] mem:${mem.id}`;
    expect((await resolveCitationsNow(app, [md], {}))[0]).toBe("改动在退款实现里。");
    app.config.webUrl = "";
    expect((await resolveCitationsNow(app, [md], { runId: "r_owner" }))[0]).toBe("改动在退款实现里。");
    expect(await all(app.db, "select id from shares")).toHaveLength(0);
  });

  it("shares wiki pages and sections, but never what the run could not read", async () => {
    const { app, mem } = await fixture();
    await createSpace(app, { id: "proj", name: "项目 A" });
    await writePage(app, "proj", "flows/refund", { meta: { title: "退款流程" } as never, body: "# 退款流程\n\n## 申请\n先提交。\n\n## 审核\n客服审核，见 [[other]]。" }, { commit: false });
    // A guest answer read only the project space: the personal memory is not copied.
    await run(app.db, "insert into runs(id, kind, space_id, status, title, input, created_at) values('r_guest', 'guest', 'proj', 'done', '访客', ?, '2026-10-29T10:00:00Z')", JSON.stringify({ spaces: ["proj"] }));
    const [out] = await resolveCitationsNow(app, [`流程见[[proj:flows/refund#审核|审核这一步]]。[记录](mem:${mem.id})`], { runId: "r_guest" });
    const token = tokenOf(out)!;
    expect(out).toBe(`流程见[审核这一步](https://omem.example.test/#/share/${token}/0)。`);
    const share = (await readShare(app, token))!;
    expect(share.items).toHaveLength(1);
    expect(share.items[0]).toMatchObject({ kind: "page", title: "退款流程", section: "审核", markdown: "## 审核\n客服审核，见 other。" });
  });

  it("分享旧页别名时只复制所选小节和链接文字，保留网页链接，不带出 Wiki 路径或跨空间地址", async () => {
    const { app } = await fixture();
    const links = '[流程](../目录/流程.md#说明 "标题")、[条款](<./条款.md>)、[补充](说明/补充.md)、[依据](omem://spaces/personal/sources/目录/说明.md#L1)、[其他](omem://spaces/personal/wiki/目录/其他.md)';
    const site = "[网页](https://example.org/guide.md)";
    await writePage(app, "lib", "规则/说明", { meta: { title: "[规则](../目录/入口.md)", aliases: ["旧址"] },
      body: ["## 公开", links, "<omem://spaces/personal/wiki/目录/附注.md>", site, "## 其他章节", "未选择"].join("\n") }, { commit: false });
    const [out] = await resolveCitationsNow(app, ["见[[lib:旧址#公开|规则]]。"], { runId: "r_owner" });
    const share = await readShare(app, tokenOf(out)!);
    expect(share?.items).toEqual([expect.objectContaining({ kind: "page", title: "规则", section: "公开",
      markdown: ["## 公开", "流程、条款、补充、依据、其他", "（内部引用）", site].join("\n") })]);
    expect(citationLabel(links)).toBe("流程、条款、补充、依据、其他");
    await run(app.db, "insert into kv(key,value) values(?,?)", "merged-page/old-team/旧址", JSON.stringify({ space: "lib", slug: "规则/说明" }));
    await run(app.db, "update runs set input=? where id=?", JSON.stringify({ spaces: ["old-team"] }), "r_owner");
    expect(await prepareShare(app, { runId: "r_owner", refs: [{ ref: "wiki:old-team:旧址", label: "规则" }] })).toBeNull();
    expect(await all(app.db, "select id from shares")).toHaveLength(1);
  });

  it("numbers a card's blocks together in one share and leaves callback values alone", async () => {
    const { app, code, work } = await fixture();
    const callback = { tag: "markdown", content: `[x](src:${code.id})` };
    const card = { body: { elements: [{ tag: "markdown", content: `第一段。[a](src:${code.id}#L1)` }, { tag: "markdown", content: `第二段。[b](src:${work.id}#L2)` }, { tag: "button", behaviors: [{ value: callback }] }] } };
    const out = (await resolveCardCitations(app, card, { runId: "r_owner" })) as typeof card;
    expect(out.body.elements[0].content).toMatch(/^第一段。\[\(1\)\]\(https:\/\/omem\.example\.test\/#\/share\/[\w-]+\/0\)$/);
    expect(out.body.elements[1].content).toMatch(/^第二段。\[\(2\)\]\(https:\/\/omem\.example\.test\/#\/share\/[\w-]+\/1\)$/);
    expect(out.body.elements[2].behaviors![0].value).toEqual(callback);
    expect(await all(app.db, "select id from shares")).toHaveLength(1);
  });

  it("resolves links in view tables and structured labels together, respecting the run's scope", async () => {
    const { app, code, doc } = await fixture();
    const link = `[依据](src:${doc.id}#L1)`;
    const src = `[实现](src:${code.id}#L1-L2)`;
    const card = await viewCard(app, { id: "uv_links", runId: "r_owner", title: link, components: [
      { type: "callout", tone: "info", text: link },
      { type: "table", columns: ["项目", "依据", "数量"], rows: [
        ["A", `[说明](https://example.org/a?x=1&y=2) ${link} ${src}`, 2],
        ["B", "<at id=all></at> **文字**", 3],
      ], note: link },
      { type: "timeline", items: [{ time: "周一", title: "上线", text: link }] },
      { type: "fields", items: [{ label: "修改", value: src }] },
      { type: "compare", items: [{ id: "a", title: "灰度", summary: link, pros: [link], cons: [] }] },
      { type: "metric", items: [{ label: "数量", value: 5 }], note: link },
    ] });
    const els = (card.body as { elements: any[] }).elements;
    const table = els.find(e => e.tag === "table");
    expect(table.columns.map((c: any) => c.data_type)).toEqual(["text", "lark_md", "number"]);
    expect(table.rows[0].c1).toContain("[说明](https://example.org/a?x=1&y=2) [依据](https://tenant.larkoffice.com/docx/Guide) [实现](https://omem.example.test/#/share/");
    expect(table.rows[1].c1).not.toContain("<at");
    expect(table.rows[1].c2).toBe(3);
    expect(JSON.stringify(card)).not.toContain("src:");
    expect(JSON.stringify(els).split("[依据](https://tenant.larkoffice.com/docx/Guide)")).toHaveLength(8);
    expect(await all(app.db, "select id from shares")).toHaveLength(1);
    expect(larkCardMarkdown(card)).toEqual(card);

    await run(app.db, "update runs set input=? where id='r_owner'", JSON.stringify({ spaces: [] }));
    const blocked = await viewCard(app, { id: "uv_block", runId: "r_owner", title: "结果", components: [
      { type: "table", columns: ["材料"], rows: [[link], [src]] },
    ] });
    expect(JSON.stringify(blocked)).not.toMatch(/src:|tenant\.larkoffice|#\/share/);
    expect(await all(app.db, "select id from shares")).toHaveLength(1);
  });

  it("never shares references hidden by the view layout", async () => {
    const { app, code } = await fixture();
    const ref = `[实现](src:${code.id}#L1-L2)`;
    const card = await viewCard(app, { id: "uv_hidden", runId: "r_owner", title: "结果", components: [
      { type: "table", columns: ["项目"], rows: [["A", ref]] },
      { type: "list", items: [{ title: ref, url: "https://example.org/guide" }] },
      { type: "markdown", text: "说明".repeat(1600) + ref },
    ] });
    expect(JSON.stringify(card)).toContain("[实现](https://example.org/guide)");
    expect(await all(app.db, "select id from shares")).toHaveLength(0);
  });

  it("handles raw card text and Markdown columns named value without touching action payloads", async () => {
    const { app, doc } = await fixture();
    const ref = `[文档](src:${doc.id}#L1)`;
    const table = { tag: "table", columns: [{ name: "value" }, { name: "md", data_type: "markdown" }], rows: [{ value: ref, md: ref }] };
    const card = { body: { elements: [table] }, behaviors: [{ value: table }] };
    const sent = larkCardMarkdown(await resolveCardCitations(app, card, { runId: "r_owner" })) as typeof card;
    const expected = "[文档](https://tenant.larkoffice.com/docx/Guide)";
    expect(sent.body.elements[0].rows[0]).toEqual({ value: expected, md: expected });
    expect(sent.body.elements[0].columns.map(c => c.data_type)).toEqual(["lark_md", "markdown"]);
    expect(sent.behaviors[0].value.rows[0].value).toBe(ref);
    expect(table.rows[0].md).toBe(ref);
  });

  it("reads a missing message position once with lark-cli before sending", async () => {
    const { app, chat } = await fixture();
    const calls: string[][] = [];
    setLarkCliForTests(async (args) => {
      calls.push(args);
      return { ok: true, data: { messages: [{ message_id: "om_a2", message_position: "42" }] } };
    });
    const out = await resolveCitations(app, `他回了。[回复](src:${chat.id}#L2)`, {});
    expect(out).toBe(`他回了。[(1)](https://applink.feishu.cn/client/chat/open?openChatId=${CHAT}&position=42)`);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(expect.arrayContaining(["+messages-mget", "om_a2", "--as", "user"]));
    await resolveCitations(app, `再看。[回复](src:${chat.id}#L2)`, {});
    expect(calls).toHaveLength(1);
  });

  it("links a message that came from Feishu to that message", async () => {
    const { app } = await fixture();
    await run(app.db, "insert into conversations(id, space_id, channel, title, external_id, created_at, updated_at) values('c1', 'personal', 'lark', '群', ?, 'x', 'x')", `${CHAT}#omt_1`);
    await run(app.db, "insert into messages(id, conversation_id, role, text, meta, created_at) values('msg0abcdefgh', 'c1', 'user', '帮我查一下', ?, 'x')", JSON.stringify({ externalId: "om_a1" }));
    expect((await resolveCitationsNow(app, ["你让我查的。msg:msg0abcdefgh"], {}))[0]).toBe(`你让我查的。[(1)](https://applink.feishu.cn/client/chat/open?openChatId=${CHAT}&position=41)`);
  });

  it("opens earlier messages of the owner's chat with the bot at them, or as a copy when Feishu has no place for them", async () => {
    const { app } = await fixture();
    // The bot's private chat is not captured: no lark_messages rows, only omem's own messages.
    const DM = "oc_botdm";
    await run(app.db, "insert into conversations(id, space_id, channel, title, external_id, created_at, updated_at) values('c2', 'personal', 'lark', '私聊', ?, 'x', 'x')", DM);
    const add = (id: string, role: string, text: string, meta: object) => run(app.db, "insert into messages(id, conversation_id, role, text, meta, created_at) values(?, 'c2', ?, ?, ?, 'x')", id, role, text, JSON.stringify(meta));
    await add("msg0asked0001", "user", "直播卡片查不到", { externalId: "om_q1" });
    await add("msg0record001", "assistant", "编码交办第 4 轮已结束", { record: true });
    await add("msg0nopos0001", "user", "再看看", { externalId: "om_q2" });
    const calls: string[][] = [];
    setLarkCliForTests(async (args) => {
      calls.push(args);
      return { ok: true, data: { messages: [{ message_id: "om_q1", message_position: "7" }] } };
    });
    const md = "你问过。[原话](msg:msg0asked0001)\n结论在这。[记录](msg:msg0record001)\n后来又问。[原话](msg:msg0nopos0001)";
    const out = (await resolveCitations(app, md, { chatId: DM, runId: "r_owner" })).split("\n");
    expect(out[0]).toBe(`你问过。[(1)](https://applink.feishu.cn/client/chat/open?openChatId=${DM}&position=7)`);
    // Never sent to Feishu as a message, or no position known: not a link to the chat the reader is in, and what was
    // said in a personal space is not copied for anyone with the link: the conversation's own page, after a login.
    expect(out[1]).toBe("结论在这。[(2)](https://omem.example.test/#/ask/c2)");
    expect(out[2]).toBe("后来又问。[(3)](https://omem.example.test/#/ask/c2)");
    expect(await all(app.db, "select id from shares")).toHaveLength(0);
    // The position is kept on the message: the next answer citing it reads nothing.
    await resolveCitations(app, "你问过。[原话](msg:msg0asked0001)", { chatId: DM });
    expect(calls).toHaveLength(1);
    // From another chat, the bot's chat itself is still the place to look.
    expect((await resolveCitationsNow(app, ["后来又问。[原话](msg:msg0nopos0001)"], { chatId: CHAT }))[0]).toBe(`后来又问。[(1)](https://applink.feishu.cn/client/chat/open?openChatId=${DM})`);
  });
});

describe("share links", () => {
  it("keeps a member's share within the initial spaces, including direct links and position lookups", async () => {
    const { app, doc, chat, mem } = await fixture();
    const userId = (await createUser(app, { id: "editor", name: "编辑成员" })).id;
    await createSpace(app, { id: "proj", name: "项目 A" });
    await createSpace(app, { id: "later", name: "项目 B" });
    await addMember(app, "proj", userId, "editor");
    const runId = (await createRun(app, { kind: "ask", userId, spaceId: "proj", title: "说明" })).id;
    await addMember(app, "later", userId);
    const add = async (spaceId: string) => (await upsertSource(app, { spaceId, kind: "work", uri: "work/guide", title: "说明", text: spaceId })).id;
    const local = await add("proj"), later = await add("later");
    await run(app.db, "insert into conversations(id,space_id,channel,title,external_id,created_at,updated_at) values('c3','later','lark','项目 B',?,'x','x')", CHAT);
    await run(app.db, "insert into messages(id,conversation_id,role,text,meta,created_at) values('m_later','c3','user','消息',?,'x')", JSON.stringify({ externalId: "om_a1" }));
    const calls: string[][] = [];
    setLarkCliForTests(async args => { calls.push(args); return {}; });
    const md = `依据。[甲](src:${local}) [乙](src:${later}) [丙](src:${doc.id}) [丁](src:${chat.id}#L2) [戊](msg:m_later) [己](mem:${mem.id})`;
    const out = await resolveCitations(app, md, { runId });
    const token = tokenOf(out)!;
    expect(out).toBe(`依据。[(1)](https://omem.example.test/#/share/${token}/0)`);
    expect((await readShare(app, token))?.items).toMatchObject([{ kind: "source", lines: ["proj"] }]);
    expect(calls).toEqual([]);
    expect(await listShares(app, "owner")).toEqual([]);
    const [share] = await listShares(app, userId);
    expect(share.runId).toBe(runId);
    await expect(() => revokeShare(app, share.id, "owner")).rejects.toThrow("分享不存在");
    const pending = (await prepareShare(app, { runId, refs: [{ ref: `src:${local}`, label: "甲" }] }))!;
    await removeMember(app, "proj", userId);
    await expect(() => pending.save()).rejects.toThrow("权限已变更");
    expect(await resolveCitations(app, md, { runId })).toBe("依据。");
    expect(await resolveCitations(app, md, { runId: "missing" })).toBe("依据。");
    await revokeShare(app, share.id, userId);
    expect(await readShare(app, token)).toBeNull();
  });

  it("records the beneficiary, distinguishes a borrowed login and cannot replay a released grant", async () => {
    const { app, code } = await fixture();
    const userId = (await createUser(app, { id: "editor", name: "编辑成员" })).id;
    await createSpace(app, { id: "proj", name: "项目 A" });
    await addMember(app, "proj", userId);
    const item = await upsertSource(app, { spaceId: "proj", kind: "work", uri: "work/guide", title: "说明", text: "说明" });
    const md = [`依据。[甲](src:${item.id}) [乙](src:${code.id})`];
    const runId = "r_owner";
    try {
      await assignRun(app, runId, userId);
      await resolveCitationsNow(app, md, { runId });
      await assignRun(app, runId, userId, true);
      await resolveCitationsNow(app, md, { runId });
      expect((await listShares(app, "owner")).map(s => s.labels)).toEqual([["甲", "乙"]]);
      expect((await listShares(app, userId)).map(s => s.labels)).toEqual([["甲"]]);
      const pending = (await prepareShare(app, { runId, refs: [{ ref: `src:${item.id}`, label: "甲" }] }))!;
      await assignRun(app, runId, userId, true);
      await expect(() => pending.save()).rejects.toThrow("权限已变更");
    } finally { releaseAssignment(runId); }
    expect(await resolveCitationsNow(app, md, { runId })).toEqual(["依据。"]);
  });

  it("revokes and expires: the link stops working and the copy is dropped", async () => {
    const { app, code } = await fixture();
    const token = tokenOf((await resolveCitationsNow(app, [`见此。[a](src:${code.id}#L1)`], { runId: "r_owner" }))[0])!;
    const id = (await listShares(app, "owner"))[0].id;
    await revokeShare(app, id, "owner");
    expect(await readShare(app, token)).toBeNull();
    expect(await one<{ items: string; revoked_at: string }>(app.db, "select items, revoked_at from shares where id = ?", id)).toMatchObject({ items: "[]" });
    app.config.shares.expiryDays = 7;
    const t2 = tokenOf((await resolveCitationsNow(app, [`见此。[a](src:${code.id}#L1)`], { runId: "r_owner" }))[0])!;
    expect(await readShare(app, t2)).not.toBeNull();
    await run(app.db, "update shares set expires_at = '2000-01-01T00:00:00Z' where expires_at is not null");
    expect(await readShare(app, t2)).toBeNull();
    expect((await listShares(app, "owner")).find((s) => s.expiresAt)?.expired).toBe(true);
  });

  it("is the only route another machine can read without a token, and returns only the snapshot", async () => {
    const { app, code } = await fixture();
    const token = tokenOf((await resolveCitationsNow(app, [`见此。[a](src:${code.id}#L1)`], { runId: "r_owner" }))[0])!;
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const remote = { remoteAddress: "192.0.2.7" };
      const ok = await server.inject({ url: `/api/share/${token}`, ...remote });
      expect(ok.statusCode).toBe(200);
      expect(ok.headers["cache-control"]).toBe("no-store");
      const body = ok.json();
      expect(Object.keys(body).sort()).toEqual(["createdAt", "expiresAt", "items", "timezone", "title"]);
      expect(JSON.stringify(body)).not.toMatch(/r_owner|token_hash|personal/);
      expect((await server.inject({ url: `/api/share/${"A".repeat(43)}`, ...remote })).statusCode).toBe(404);
      // Anything else still needs a token from another machine: other paths, queries, the owner's list.
      for (const url of [`/api/share/${token}?x=1`, `/api/share/${token}/0`, "/api/shares", `/api/sources/${code.id}`, `/api/share/${token.slice(1)}`])
        expect((await server.inject({ url, ...remote })).statusCode, url).toBe(401);
      expect((await server.inject({ method: "DELETE", url: `/api/shares/${(await listShares(app, "owner"))[0].id}`, ...remote })).statusCode).toBe(401);
      // The owner lists and revokes them.
      const list = (await server.inject({ url: "/api/shares" })).json();
      expect(list.shares).toHaveLength(1);
      expect(list).toMatchObject({ hasMore: false, nextCursor: null });
      expect(JSON.stringify(list)).not.toContain(token);
      await checkSharePages(app, server, list.shares[0].id);
      expect((await server.inject({ method: "DELETE", url: `/api/shares/${list.shares[0].id}` })).statusCode).toBe(200);
      expect((await server.inject({ url: `/api/share/${token}`, ...remote })).statusCode).toBe(404);
    } finally {
      await server.close();
    }
  });
});

/** Reuse the HTTP server above. A member has more than one page at the very same time. */
async function checkSharePages(app: Awaited<ReturnType<typeof testApp>>, server: Awaited<ReturnType<typeof startServer>>, ownerShare: string) {
  const user = await createUser(app, { id: "writer", name: "小林" });
  const headers = { authorization: `Bearer ${await createApiToken(app, user.id)}` };
  const page = (cursor?: string) => server.inject({ url: "/api/shares" + (cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`), headers });
  const remove = (id: string) => server.inject({ method: "DELETE", url: `/api/shares/${id}`, headers });
  const add = (id: string, day = 2) => run(app.db, "insert into shares(id,token_hash,user_id,items,created_at) values(?,?,?,?,?)",
    id, "test-hash-" + id, user.id, JSON.stringify([{ label: "退款说明", text: "只在快照里" }]), `2026-12-0${day}T10:00:00.000Z`);
  const ids = Array.from({ length: 201 }, (_, i) => `sh${String(i).padStart(3, "0")}`);
  await tx(app.db, async () => {
    for (const id of ids.slice(1)) await add(id);
  });
  expect((await page()).json()).toMatchObject({ hasMore: false, nextCursor: null });
  await add(ids[0]);
  await add("sh-old", 1);
  const first = (await page()).json();
  expect(first.shares.map((s: { id: string }) => s.id)).toEqual(ids.slice(1).reverse());
  expect(first.shares[0].labels).toEqual(["退款说明"]);
  expect(first.hasMore).toBe(true);
  expect(first.nextCursor).toBeTruthy();
  expect(JSON.stringify(first)).not.toMatch(/test-hash|只在快照里|token_hash/);
  expect((await page(ownerShare)).statusCode).toBe(400);
  expect((await server.inject({ url: `/api/shares?cursor=${first.nextCursor}` })).statusCode).toBe(400);
  expect((await page("")).statusCode).toBe(400);
  expect((await remove(ownerShare)).statusCode).toBe(404);
  expect((await server.inject({ url: "/api/shares" })).json().shares).toHaveLength(1);

  // Newer shares and revoking the boundary row do not change where the next page starts.
  await add("sh-new", 3);
  expect((await remove(first.shares.at(-1).id)).statusCode).toBe(200);
  const next = (await page(first.nextCursor)).json();
  expect(next).toMatchObject({ hasMore: false, nextCursor: null, webUrl: true, expiryDays: 0 });
  expect(next.shares.map((s: { id: string }) => s.id)).toEqual(["sh000", "sh-old"]);
  expect((await server.inject({ method: "DELETE", url: "/api/shares/sh-old" })).statusCode).toBe(404);
  expect((await remove("sh-old")).statusCode).toBe(200);
  expect((await page(first.nextCursor)).json().shares[1]).toMatchObject({ id: "sh-old", labels: [], revokedAt: expect.any(String) });
}

describe("sharing a review's conclusion", () => {
  it("limits a member's review to the evidence available to both the round and the sharing task", async () => {
    const { app } = await fixture();
    const { recordReview } = await import("../../../src/loops/coding/review/review.ts");
    const { shareReview } = await import("../../../src/kernel/identity/shares.ts");
    const userId = (await createUser(app, { id: "editor", name: "编辑成员" })).id;
    const ids = ["proj", "outside", "later"];
    const refs = await seqMap(ids, async id => {
      await createSpace(app, { id, name: id });
      await addMember(app, id, userId, "editor");
      const source = await upsertSource(app, { spaceId: id, kind: "work", uri: "work/guide", title: id, text: id });
      return `[${id}](src:${source.id})`;
    });
    const review = await createRun(app, { kind: "code", userId, spaceId: "proj", title: "评审", input: { spaces: ["proj", "outside"] } });
    await recordReview(app, { codeRunId: review.id, round: 1, check: "correctness", verdict: "changes_requested", summary: "评审", findings: [
      { severity: "major", title: "重试", detail: refs.join(" "), suggestion: "", evidence: [], confidence: "high" },
    ] });
    const sharing = () => shareReview(app, review.id, userId, ["proj", "later"]);
    const shared = await sharing();
    expect((await readShare(app, tokenOf(shared.url)!))?.items).toMatchObject([{ kind: "review" }, { title: "proj" }]);
    expect((await listShares(app, userId)).map(s => s.id)).toEqual([shared.id]);
    const pending = sharing();
    await removeMember(app, "proj", userId);
    await expect(pending).rejects.toThrow(/权限已变更|看不了这次运行/);
    expect(await listShares(app, userId)).toHaveLength(1);
  });

  it("全部失败、点名项等待补审或补审仍在排队时，不生成通过的分享链接", async () => {
    const { app } = await fixture();
    const { recordReview } = await import("../../../src/loops/coding/review/review.ts");
    const { shareReview } = await import("../../../src/kernel/identity/shares.ts");
    const review = await createRun(app, { kind: "code", userId: "owner", spaceId: "lib", title: "退款评审", input: {} });
    const share = () => shareReview(app, review.id, "owner");
    await recordReview(app, { codeRunId: review.id, round: 1, check: "review-business", verdict: "failed", summary: "没有交结果", findings: [] });
    await expect(share()).rejects.toMatchObject({ status: 409 });
    await recordReview(app, { codeRunId: review.id, round: 1, check: "reviewer", verdict: "approved", summary: "通过", findings: [] });
    await setRunOutput(app, review.id, { verdict: "awaiting-review", reviewStage: "incomplete", pendingReview: { codeRunId: review.id, checks: ["review-business"] } });
    await expect(share()).rejects.toMatchObject({ status: 409 });
    await setRunOutput(app, review.id, { verdict: null, reviewStage: "queued" });
    await expect(share()).rejects.toMatchObject({ status: 409 });
    expect(await listShares(app, "owner")).toHaveLength(0);
    for (const summary of ["业务评审未完成，发起人已放行本轮缺项。", "可选的业务评审未完成。"]) {
      await setRunOutput(app, review.id, { verdict: "approved", reviewStage: "done", pendingReview: null, reviewLead: { summary } });
      const result = await share();
      expect((await readShare(app, tokenOf(result.url)!))?.items[0]).toMatchObject({ kind: "review", verdict: "approved", summary });
    }
  });

  it("copies the verdict, the standing findings and the owner's decisions, and nothing of the run", async () => {
    const { app, mem } = await fixture();
    const { recordReview } = await import("../../../src/loops/coding/review/review.ts");
    const { shareReview } = await import("../../../src/kernel/identity/shares.ts");
    await run(app.db, "insert into runs(id, kind, space_id, status, title, input, output, created_at, user_id) values('r_rev', 'code', 'lib', 'done', '评审退款分支', ?, ?, '2026-10-29T10:00:00Z', 'owner')",
      JSON.stringify({ branches: { shop: { branch: "origin/feat/refund", base: "origin/main" } }, readSpaces: ["lib"] }), JSON.stringify({ verdict: "awaiting-owner", reviewLead: { summary: "两处要改，见 [原话](src:abc123def#L1)" } }));
    await recordReview(app, { codeRunId: "r_rev", round: 1, check: "correctness", verdict: "changes_requested", summary: "过程里的长篇推理", findings: [
      { severity: "minor", title: "日志太多", detail: "每次都打", suggestion: "", evidence: [], confidence: "medium" },
      { severity: "major", file: "src/refund.ts", line: 12, title: "超时没重试", detail: `渠道超时直接失败 [refund.ts](src/refund.ts:12-13)，团队约定见 [记忆](mem:${mem.id})，[看不到的](src:nosuchsrc01#L2)`, suggestion: "加一次重试", evidence: ["src/refund.ts:12"], confidence: "high" },
    ] });
    await run(app.db, "update review_findings set decision = 'wontfix', decision_note = '本期不管' where title = '日志太多'");
    const s = await shareReview(app, "r_rev", "owner");
    const userId = (await createUser(app, { id: "reader", name: "项目成员" })).id;
    await expect(shareReview(app, "r_rev", userId)).rejects.toThrow("看不了这次运行");
    await expect(shareReview(app, "r_rev", "owner", [])).rejects.toThrow("本次任务不能分享这次评审");
    const token = tokenOf(s.url)!;
    // Each finding has its own link, by the number it has on the page.
    const ids = Object.fromEntries((await all<{ id: number; title: string }>(app.db, "select id, title from review_findings")).map((f) => [f.title, f.id]));
    expect([s.links.get(ids["超时没重试"]), s.links.get(ids["日志太多"])]).toEqual([`${s.url}/f1`, `${s.url}/f2`]);
    const got = (await readShare(app, token))!;
    expect(got.title).toBe("评审：评审退款分支");
    const it = got.items[0] as Extract<(typeof got.items)[number], { kind: "review" }>;
    expect(it.kind).toBe("review");
    expect(it.verdict).toBe("changes-requested");
    expect(it.summary).not.toContain("src:");
    expect(it.branches).toEqual([{ repo: "shop", branch: "origin/feat/refund", base: "origin/main" }]);
    expect(it.findings.map((f) => [f.n, f.title, f.decision])).toEqual([[1, "超时没重试", "fix"], [2, "日志太多", "wontfix"]]);
    expect(it.findings[0]).toMatchObject({ file: "src/refund.ts", line: 12, suggestion: "加一次重试" });
    // What the finding cites is copied and linked: the code lines around 12-13, the memory; what cannot be read keeps its words.
    const ev = (n: number) => got.items.find((x) => x.i === n)!;
    const code = /\[refund\.ts\]\(#ev-(\d+)\)/.exec(it.findings[0].detail)!;
    expect(ev(Number(code[1]))).toMatchObject({ kind: "source", sourceKind: "code", from: 12, to: 13, start: 1 });
    expect((ev(Number(code[1])) as { lines: string[] }).lines).toContain("line 12");
    expect(ev(it.findings[0].at!)).toMatchObject({ kind: "source", from: 12, to: 12 });
    const m = /\[记忆\]\(#ev-(\d+)\)/.exec(it.findings[0].detail)!;
    expect(ev(Number(m[1]))).toMatchObject({ kind: "memory" });
    expect(it.findings[0].detail).toContain("，看不到的");
    expect(it.findings[0].detail).not.toContain("nosuchsrc01");
    expect(JSON.stringify(got)).not.toContain("过程里的长篇推理");
    expect((await listShares(app, "owner"))[0]).toMatchObject({ runId: "r_rev", origin: "review" });
    await revokeShare(app, s.id, "owner");
    expect(await readShare(app, token)).toBeNull();
  });
});
