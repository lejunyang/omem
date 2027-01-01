import { existsSync } from "node:fs";
import { join } from "node:path";
import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { search } from "../../../../src/context/search/search.ts";
import { textIndex } from "../../../../src/context/search/text-index.ts";
import { confirm, eraseNow, erasure, goOn, undo } from "../../../../src/context/erasure/service.ts";
import { assignSources, homingOverview, returnSource } from "../../../../src/context/sources/intake/homing.ts";
import { saveArchiveRule, sourceRoute } from "../../../../src/context/sources/intake/archive.ts";
import { memberDocs, returnMemberDocs } from "../../../../src/context/sources/intake/member-moves.ts";
import { bringIn } from "../../../../src/context/sources/filter/intake.ts";
import { again, redoState, startRedo } from "../../../../src/context/sources/filter/redo.ts";
import { catchUpAll, fileSource } from "../../../../src/context/sources/filter/share.ts";
import { versionFile } from "../../../../src/context/sources/versions.ts";
import { getSource, sourceText } from "../../../../src/context/sources/store.ts";
import { sourceMessages } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { recallLarkMaterial } from "../../../../src/adapters/channels/lark/messages/recall-material.ts";
import { rollChatSource } from "../../../../src/adapters/channels/lark/messages/lark-chat-roll.ts";
import { storedFileReadable } from "../../../../src/kernel/identity/stored-files.ts";
import { MaterialHeld } from "../../../../src/kernel/identity/capture/screen.ts";
import { capture, lin, message, tablesWith, textOf, wang } from "../../erasure/fixture.ts";
import { testApp } from "../../../helpers.ts";
import { mysqlMode, pgMode } from "../../../test-database.ts";
import { addFilter, salary } from "./fixture.ts";

let app: App;
let filter: ReturnType<typeof addFilter>;
const by = { userId: "owner" };
const doc = (text: string, uri = "https://tenant.larkoffice.com/docx/plan") => bringIn(app, { spaceId: "personal", kind: "doc", uri, title: "调薪方案", text }, by);
const there = (uri: string) => one<{ id: string; text: string }>(app.db, "select id, text from sources where uri = ? and space_id = 'team' and deleted_at is null", uri);
const found = async (q: string, spaces: string[]) => JSON.stringify(await search(app, q, { userId: "owner", spaces, routes: { vector: false, asks: false } }));

beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  filter = addFilter(app, {});
});
afterEach(() => { filter.stop(); vi.restoreAllMocks(); app.db.close(); });

it("移到团队空间：个人那份留着原文，团队那份打码；原文改了跟着改，移回来团队那份就没了", async () => {
  const { id } = await doc("# 方案\n小王的月薪 30000，下月调整");
  const copy = await fileSource(app, id, "team", "本人指定空间");
  expect(copy.id).not.toBe(id);
  expect([await textOf(app, id), await textOf(app, copy.id)]).toEqual(["# 方案\n小王的月薪 30000，下月调整", "# 方案\n小王的月薪 ［已隐去：薪资］，下月调整"]);
  expect(await sourceRoute(app, id)).toMatchObject({ mode: "manual", pending: 0 });
  expect(await found("月薪", ["team"])).not.toContain("30000");
  expect(await found("月薪", ["personal"])).toContain("30000");
  await doc("# 方案\n小王的月薪 32000，下月调整\n另起一行");
  await catchUpAll(app);
  expect(await textOf(app, copy.id)).toBe("# 方案\n小王的月薪 ［已隐去：薪资］，下月调整\n另起一行");
  const looked = filter.seen.length;
  expect(await catchUpAll(app)).toEqual([]);
  expect(filter.seen.length).toBe(looked);
  expect((await returnSource(app, copy.id)).id).toBe(id);
  expect(await there("https://tenant.larkoffice.com/docx/plan")).toBeUndefined();
  await doc("# 方案\n再改");
  expect(await catchUpAll(app)).toEqual([]);
  expect(await all(app.db, "select 1 from sources where space_id = 'team' and deleted_at is null")).toEqual([]);
});

it.each(["skip", "mine", "private"] as const)("插件要求 %s，团队副本不接收这次文档更新", async verdict => {
  filter.stop();
  filter = addFilter(app, { moments: ["share"], check: ({ text }) => {
    if (!text.includes("未公开")) return {};
    return verdict === "skip" ? { keep: "skip" } : { scope: verdict };
  } });
  const { id } = await doc("已经公开的版本");
  const copy = await fileSource(app, id, "team", "本人指定空间");
  await doc("未公开的修订");
  await catchUpAll(app);
  expect(await textOf(app, id)).toBe("未公开的修订");
  expect(await textOf(app, copy.id)).toBe("已经公开的版本");
  expect(await catchUpAll(app)).toEqual([]);
  await doc("新的公开版本");
  expect(await catchUpAll(app)).toEqual([copy.id]);
  expect(await textOf(app, copy.id)).toBe("新的公开版本");
});

it.each(["原件", "副本"])("从%s重新处理，团队副本不再保留打码前的旧版", async target => {
  filter.stop();
  filter = addFilter(app, { moments: ["share"], check: () => ({}) });
  const { id } = await doc("第一稿，月薪 30000");
  const copy = await fileSource(app, id, "team", "本人指定空间");
  await doc("第二稿，月薪 32000");
  await catchUpAll(app);
  const versions = (source: string) => all(app.db, "select hash from source_versions where source_id = ?", source);
  expect(await versions(copy.id)).toHaveLength(1);
  expect(await textOf(app, copy.id)).toContain("32000");

  // 只换了解析器或标题，副本同步这些信息，保留正文历史。
  await bringIn(app, { spaceId: "personal", kind: "doc", uri: copy.uri, title: "方案修订", text: "第二稿，月薪 32000", meta: { parser: "v2" } }, by);
  await again(app, copy.id);
  const current = await getSource(app, copy.id);
  expect(current).toMatchObject({ title: "方案修订", meta: { parser: "v2" } });
  expect(await versions(copy.id)).toHaveLength(1);

  filter.stop();
  filter = addFilter(app, { moments: ["share"] });
  await again(app, target === "原件" ? id : copy.id);
  expect(await textOf(app, copy.id)).toBe("第二稿，月薪 ［已隐去：薪资］");
  expect(await versions(copy.id)).toEqual([]);
  expect(existsSync(join(app.home, versionFile(current.hash)))).toBe(false);
  expect(await textOf(app, id)).toContain("32000");
  expect(await versions(id)).toHaveLength(1);
});

it("按归档规则收进来就归团队的，也是两份；清单里能看到，能移回", async () => {
  await saveArchiveRule(app, { name: "方案归项目 A", enabled: true, target: "team", conditions: { field: "title", op: "contains", value: "方案" } });
  const r = await bringIn(app, { archive: true, spaceId: "personal", kind: "doc", uri: "https://tenant.larkoffice.com/docx/x", title: "调薪方案", text: "月薪 30000" }, by);
  expect((await getSource(app, r.id)).spaceId).toBe("team");
  expect(await textOf(app, r.id)).toBe("月薪 ［已隐去：薪资］");
  const own = (await one<{ id: string }>(app.db, "select id from sources where space_id = 'personal'"))!.id;
  await bringIn(app, { archive: true, spaceId: "personal", kind: "doc", uri: "https://tenant.larkoffice.com/docx/x", title: "调薪方案", text: "月薪 31000" }, by);
  expect(await textOf(app, own)).toBe("月薪 31000");
  expect((await memberDocs(app, "owner", { limit: 10, offset: 0 })).items.map((d) => d.id)).toEqual([r.id]);
  expect((await returnMemberDocs(app, "owner", [r.id])).results).toEqual([{ id: r.id, ok: true }]);
  expect((await getSource(app, own)).deletedAt).toBeNull();
  expect((await getSource(app, r.id)).deletedAt).not.toBeNull();
});

it("只贴标签的不拆成两份，和原来一样移过去", async () => {
  filter.stop();
  filter = addFilter(app, { can: ["tags"], moments: ["share"], check: () => ({ tags: ["团队用"] }) });
  const { id } = await doc("月薪 30000");
  expect((await fileSource(app, id, "team", "本人指定空间")).id).toBe(id);
  expect(await getSource(app, id)).toMatchObject({ spaceId: "team", meta: { labels: ["团队用"] } });
});

it("插件说不放、只留给自己的，留在原处；没响应时先不移", async () => {
  filter.stop();
  filter = addFilter(app, { check: ({ text }, b) => (b.moment === "share" && text.includes("内部") ? { scope: "mine" } : b.moment === "share" && text.includes("别带走") ? { keep: "skip", reason: "写着别带走" } : {}) });
  const a = await doc("内部讨论"), b = await doc("别带走", "https://tenant.larkoffice.com/docx/b");
  await expect(fileSource(app, a.id, "team", "归档", "ai")).rejects.toThrow("个人空间");
  await expect(fileSource(app, b.id, "team", "归档", "ai")).rejects.toThrow("写着别带走");
  filter.state.fails = new Error("坏了");
  await expect(fileSource(app, a.id, "team", "归档")).rejects.toBeInstanceOf(MaterialHeld);
  expect(await all(app.db, "select 1 from sources where space_id = 'team'")).toEqual([]);
});

it("账号密码设成“移到团队前问我”：自动归的先停下等本人，点头以后移过去", async () => {
  filter.stop();
  app.config.materials.filters = {};
  app.config.materials.secrets.rules = [{ spaces: ["team"], from: [], kinds: [], do: "ask", before: false }];
  const { id } = await doc("正式库密码：Pr0d-9988"), plain = await doc("没有密码", "https://tenant.larkoffice.com/docx/p");
  await expect(fileSource(app, id, "team", "归档", "ai")).rejects.toThrow("先问你");
  expect((await homingOverview(app)).undecided).toMatchObject([{ id, verdict: "proposed", suggested: ["team"], reason: expect.stringContaining("含账号或密钥") }]);
  expect((await fileSource(app, plain.id, "team", "归档", "ai")).spaceId).toBe("team");
  expect(await assignSources(app, [id], "team")).toEqual([{ id, ok: true }]);
  expect(await textOf(app, id)).toContain("Pr0d-9988");
});

it("账号密码设成打码：只打团队那份；例外的文档不打", async () => {
  filter.stop();
  app.config.materials.filters = {};
  app.config.materials.secrets.rules = [{ spaces: [], from: ["lark"], kinds: ["doc"], do: "mask", before: false }];
  app.config.materials.secrets.except.sources = ["https://tenant.larkoffice.com/docx/open"];
  const meta = { documentId: "d1" };
  const put = (uri: string) => bringIn(app, { spaceId: "personal", kind: "doc", uri, title: "接入说明", text: "密码：Pr0d-9988", meta }, by);
  const a = await put("https://tenant.larkoffice.com/docx/a"), b = await put("https://tenant.larkoffice.com/docx/open");
  expect(await textOf(app, (await fileSource(app, a.id, "team", "归")).id)).toBe("密码：［已隐去：密码］");
  expect(await textOf(app, a.id)).toBe("密码：Pr0d-9988");
  expect(await textOf(app, (await fileSource(app, b.id, "team", "归")).id)).toBe("密码：Pr0d-9988");
});

// ---- 聊天 ----

const CHAT = "oc_team";
const say = (id: string, text: string, from = wang, more = {}) => message(CHAT, id, text, from, more);
async function sharedChat(messages = [say("1", "方案发了"), say("2", "我的月薪 30000", wang), say("3", "知道了", lin, { parent_id: "om_2" })]) {
  const { id } = await capture(app, "owner", CHAT, messages, "group");
  return { id: id!, copy: (await fileSource(app, id!, "team", "归到项目 A", "ai")).id };
}

it("聊天按行对应：引用里的也打码，之后的消息只看新的，团队那边撤得掉", async () => {
  const { id, copy } = await sharedChat();
  const lines = (await textOf(app, copy)).split("\n");
  expect(lines).toHaveLength(3);
  expect(lines[0]).toBe((await textOf(app, id)).split("\n")[0]);
  expect(lines[1]).toContain("月薪 ［已隐去：薪资］ (om_2)");
  expect(lines[2]).toContain("↩ 回复 小王「我的月薪 ［已隐去：薪资］」: 知道了 (om_3)");
  expect(await textOf(app, id)).toContain("30000");
  const mine = personalSpaceId("owner"), index = await textIndex(app);
  const hits = async (term: string, space: string) => (await index.query("chunk", { terms: [term], spaces: [space], limit: 10 })).map(h => h.data.source_id);
  expect(await hits("30000", mine)).toEqual([id]);
  expect(await hits("30000", "team")).toEqual([]);
  const columns = await tablesWith(app, "30000"), expected = ["chunks.text", "lark_messages.content", "sources.text"];
  // PostgreSQL 的 BM25 也把词项存在普通表里。它只能指向个人原件，文档数也必须对得上。
  if (pgMode) {
    const postings = await all(app.db, `select p.term, c.source_id, c.space_id, m.space_id index_space
      from chunks_bm25_terms p left join chunks_bm25 m on m.id = p.id left join chunks c on c.id = p.id where p.term like ?`, "%30000%");
    expect(postings).toEqual([{ term: "30000", source_id: id, space_id: mine, index_space: mine }]);
    const df = await all<{ term: string; n: number }>(app.db, "select term, sum(documents) n from chunks_bm25_df where term like ? group by term", "%30000%");
    expect(df.map(r => [r.term, Number(r.n)])).toEqual([["30000", postings.length]]);
    expected.push("chunks_bm25_terms.term", "chunks_bm25_df.term");
  }
  if (mysqlMode) expected.push("chunks_text.body", "text_df.term");
  expect(columns.sort()).toEqual(expected.sort());
  const before = filter.seen.length;
  await capture(app, "owner", CHAT, [say("4", "月薪 40000")], "group");
  expect(await catchUpAll(app)).toEqual([copy]);
  expect(filter.seen.slice(before).flatMap((b) => b.items.map((i) => i.text))).toEqual(["月薪 40000"]);
  expect((await textOf(app, copy)).split("\n")[3]).toContain("月薪 ［已隐去：薪资］ (om_4)");
  expect(await hits("40000", mine)).toEqual([id]);
  expect(await hits("40000", "team")).toEqual([]);
  await recallLarkMaterial(app, CHAT, "om_4");
  await catchUpAll(app);
  expect((await textOf(app, copy)).split("\n")[3]).toContain("已撤回");
  expect(await hits("40000", mine)).toEqual([]);
  expect(await hits("40000", "team")).toEqual([]);
});

it("网页上看团队那份也是打过码的；附件不给，图片照给", async () => {
  await createUser(app, { id: "mei", name: "小梅" });
  await addMember(app, "team", "mei");
  const { id, copy } = await sharedChat();
  await run(app.db, "update lark_messages set resources = ? where message_id = 'om_1'", JSON.stringify({ k: { type: "file", file: "aaaa.pdf", name: "工资表.pdf" } }));
  await run(app.db, "update lark_messages set resources = ? where message_id = 'om_3'", JSON.stringify({ i: { type: "image", file: "bbbb.png" } }));
  await startRedo(app, "owner", { source: copy });
  await vi.waitFor(async () => expect((await redoState(app))?.finishedAt).toBeTruthy());
  const shown = async (source: string) => (await sourceMessages(app, source)).messages.map((m) => [m.content, Object.keys(m.resources)]);
  expect(await shown(copy)).toEqual([["方案发了", []], ["我的月薪 ［已隐去：薪资］", []], ["知道了", ["i"]]]);
  expect(await shown(id)).toEqual([["方案发了", ["k"]], ["我的月薪 30000", []], ["知道了", ["i"]]]);
  // 只看最后一条时，它引用的那条也按这一份的说法来。
  expect(await seqMap([copy, id], async (s) => (await sourceMessages(app, s, 3, 3)).quoted.om_2?.content)).toEqual(["我的月薪 ［已隐去：薪资］", "我的月薪 30000"]);
  expect([await storedFileReadable(app, "mei", "aaaa.pdf"), await storedFileReadable(app, "mei", "bbbb.png")]).toEqual([false, true]);
});

it("换月以后新的那份也跟着过去，旧档的地址一起改", async () => {
  const { id, copy } = await sharedChat();
  const rolled = (await rollChatSource(app, id))!;
  await capture(app, "owner", CHAT, [say("9", "月薪 50000")], "group");
  await catchUpAll(app);
  expect((await getSource(app, copy)).uri).toBe(rolled.uri);
  expect((await there(`lark:${CHAT}`))?.text).toContain("月薪 ［已隐去：薪资］ (om_9)");
  expect(await textOf(app, rolled.live)).toContain("50000");
});

it("删掉个人那份，团队那份一起没；反悔了一起回来", async () => {
  const { id, copy } = await sharedChat();
  const { id: first } = await confirm(app, "owner", { scope: { kind: "chat", source: id } });
  await catchUpAll(app);
  expect([(await getSource(app, id)).deletedAt, (await getSource(app, copy)).deletedAt].every(Boolean)).toBe(true);
  await undo(app, "owner", first);
  await catchUpAll(app);
  expect(await textOf(app, copy)).toContain("［已隐去：薪资］");
  await confirm(app, "owner", { scope: { kind: "messages", source: id, messages: ["om_1"] } });
  await catchUpAll(app);
  expect((await textOf(app, copy)).split("\n")[0]).toContain("已删除");
  const { id: last } = await confirm(app, "owner", { scope: { kind: "chat", source: id } });
  await eraseNow(app, "owner", last);
  await goOn(app);
  expect((await erasure(app, "owner", last)).status).toBe("erased");
  await catchUpAll(app);
  expect(await sourceText(app, copy)).toBe("");
});

it("有人在团队空间把那份删了，不会又长出来", async () => {
  const { copy } = await sharedChat();
  const { deleteSource } = await import("../../../../src/context/sources/store.ts");
  await deleteSource(app, copy);
  await catchUpAll(app);
  await capture(app, "owner", CHAT, [say("5", "新消息")], "group");
  await catchUpAll(app);
  expect(await there(`lark:${CHAT}`)).toBeUndefined();
});

it("放宽以后重新处理：团队那份从原文重新做，恢复成没打码的", async () => {
  const { copy } = await sharedChat();
  filter.stop();
  filter = addFilter(app, { check: (i) => (i.text.includes("40000") ? salary(i) : {}) });
  expect(await startRedo(app, "owner", { space: "team" })).toMatchObject({ total: 1 });
  await vi.waitFor(async () => expect((await redoState(app))?.finishedAt).toBeTruthy());
  expect(await redoState(app)).toMatchObject({ done: 1, changed: 1, lost: [] });
  expect(await textOf(app, copy)).toContain("我的月薪 30000");
});

it("成员的私聊说了可以共享才会过去，过去的也是打过码的", async () => {
  await createUser(app, { id: "ann", name: "小安" });
  const { id } = await capture(app, "ann", "oc_dm", [message("oc_dm", "d1", "月薪 30000", wang)]);
  const copy = await fileSource(app, id!, "team", "归", "ai", undefined, undefined, { member: "ann" });
  expect(await textOf(app, copy.id)).toContain("［已隐去：薪资］");
  expect((await memberDocs(app, "ann", { limit: 10, offset: 0 })).items.map((d) => d.id)).toEqual([copy.id]);
  expect((await getSource(app, id!)).spaceId).toBe(personalSpaceId("ann"));
});
