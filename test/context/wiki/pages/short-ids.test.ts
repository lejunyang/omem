import { readFileSync } from "node:fs";
import Fastify from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { enableDefinitions, testApp } from "../../../helpers.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { registerWikiRoutes } from "../../../../src/context/wiki/http/pages.ts";
import { insertEntry } from "../../../../src/context/sources/shared/entries.ts";
import { deleteSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { excerptSource, excerptText, shownText } from "../../../../src/context/shared/addresses/visibility.ts";
import { evidenceText } from "../../../../src/context/wiki/pages/links.ts";
import { pageFile } from "../../../../src/context/wiki/pages/storage.ts";
import { changeShelf } from "../../../../src/context/wiki/pages/shelved.ts";
import { publishDraft } from "../../../../src/context/wiki/pages/publish.ts";
import { checkPublished, draftOf, writeAndVerify } from "../../../../src/context/wiki/verify.ts";
import { readPage, writePage } from "../../../../src/context/wiki/store.ts";
import { FrozenPack } from "../../../../src/loops/improve/evals/frozen.ts";

/** 助手读 Wiki 时材料和口径的引用显示编号，存回文件仍是可读路径（docs/v2/context/wiki-portability.md“发布与引用”）。 */
const app = await testApp();
const server = Fastify();
const ctx = { app, spaceId: "team", userId: "writer", spaces: ["team", "other"], actor: "agent" as const, tools: null, runId: null, role: "wiki-writer" };
const payout = "omem://spaces/team/definitions/结算/出款.md";
let payoutId = "";
const at = (title: string, lines = "") => `omem://spaces/team/sources/文档/${title}.md${lines}`;
const doc = (title: string, text = "先核对渠道\n两天后到账\n周末顺延") => upsertSource(app, { spaceId: "team", kind: "doc", uri: title, title, text });
const rename = (id: string, title: string) => run(app.db, "update sources set title=? where id=?", title, id);
const meta = (slug: string) => ({ title: slug, summary: "", kind: "guide" });
const put = (slug: string, body: string) => writePage(app, "team", slug, { meta: meta(slug), body }, { commit: false, userId: "writer" });
/** 照原样写进文件，像手改或以前留下的页面。 */
const raw = (slug: string, body: string) => writePage(app, "team", slug, { meta: meta(slug), body }, { commit: false });
const file = (slug: string) => readFileSync(pageFile(app, "team", slug), "utf8");
const read = async (page: string, more: object = {}) => {
  const r = await callTool({ ...ctx, ...more }, "read_page", { page });
  expect(r.isError, r.text).toBe(false);
  return r.text;
};
const edit = async (page: string, edits: { old: string; new: string }[], more: object = {}) => {
  const r = await callTool({ ...ctx, ...more }, "write_page", { page, edits });
  expect(r.isError, r.text).toBe(false);
  return r.text;
};

beforeAll(async () => {
  for (const [id, name] of [["writer", "小王"], ["helper", "小林"]]) await createUser(app, { id, name });
  for (const id of ctx.spaces) {
    await createSpace(app, { id, name: id });
    await addMember(app, id, "writer", "editor");
  }
  await addMember(app, "team", "helper", "editor");
  await enableDefinitions(app, "team");
  payoutId = (await upsertSource(app, { spaceId: "team", kind: "work", title: "出款", uri: "work/数据/口径/结算/出款.md", text: "# 出款\n种类：指标" })).id;
  server.addHook("onRequest", async req => { (req as { userId?: string }).userId = "writer"; });
  registerWikiRoutes(server, app);
});
afterAll(async () => { await server.close(); await app.events.emit("close"); app.db.close(); });

it("助手读到的材料和口径引用是编号，行段照旧，按编号都打得开。网页和文件仍是路径，页链不换", async () => {
  const source = await doc("售后流程");
  const body = `两天后到账[依据](${at("售后流程", "#L2-L3")})，全文见[流程](${at("售后流程")})。口径是[出款](${payout}#L2)，例外看[规则](./规则.md)。`;
  await put("指南/退款", body);
  const text = await read("指南/退款");
  expect(text).toContain(body.replaceAll(at("售后流程"), `src:${source.id}`).replace(payout, `src:${payoutId}`));
  expect(text).not.toMatch(/omem:\/\/spaces\/[^)\s]*\/(sources|definitions)\//);
  expect(text).toMatch(/页面修订 p\w+/);
  const page = await server.inject({ url: "/api/wiki/team/page/" + encodeURI("指南/退款") });
  expect(page.json().body.trim()).toBe(body);
  expect(file("指南/退款")).toContain(body);
  const opened = await callTool(ctx, "read_source", { source: `src:${source.id}#L2-L3` });
  expect(opened.text).toContain("两天后到账\n");
  expect(opened.text).not.toContain("先核对渠道");
  expect(opened.text).not.toContain("omem://");
  expect((await callTool(ctx, "read_source", { source: `src:${payoutId}#L2` })).text).toContain("种类：指标");
});

it("读不到的引用不露编号和名字。因为权限藏掉东西的页面不给修订", async () => {
  const hidden = await doc("薪酬说明"), open = await doc("排班说明");
  await put("指南/排班", `两班倒[依据](${at("薪酬说明", "#L1")})，周末顺延[排班](${at("排班说明", "#L3")})。`);
  await setVisibility(app, hidden.id, "restricted", ["writer"]);
  const text = await read("指南/排班", { userId: "helper" });
  expect(text).toContain(`两班倒（引用已失效或本次不可见），周末顺延[排班](src:${open.id}#L3)。`);
  for (const secret of [hidden.id, "薪酬说明", "页面修订"]) expect(text).not.toContain(secret);
  expect(await read("指南/排班")).toMatch(/页面修订 p\w+/);
});

it("局部修改时原句写成编号或路径都找得到，只换地址、只换行段也行", async () => {
  const source = await doc("核对流程"), next = await doc("新版流程"), path = at("核对流程");
  await put("指南/核对", `先核对渠道[依据](${path}#L1)。\n\n- 两天后到账[依据](${path}#L2-L3)\n    - 周末顺延[依据](${path}#L3)`);
  const body = async () => (await readPage(app, "team", "指南/核对")).body;
  const was = await body();
  await edit("指南/核对", [{ old: `两天后到账[依据](src:${source.id}#L2-L3)\n    - 周末顺延[依据](src:${source.id}#L3)`, new: `三天后到账[依据](src:${source.id}#L2-L3)\n    - 周末顺延[依据](src:${source.id}#L3)` }]);
  expect(await body()).toBe(was.replace("两天", "三天"));
  await edit("指南/核对", [{ old: `三天后到账[依据](${path}#L2-L3)`, new: `两天后到账[依据](${path}#L2-L3)` }]);
  expect(await body()).toBe(was);
  await edit("指南/核对", [{ old: `src:${source.id}#L2-L3`, new: `src:${source.id}#L2` }, { old: `核对渠道[依据](src:${source.id}#L1)`, new: `核对渠道[依据](src:${next.id}#L1)` }]);
  expect(await body()).toBe(was.replace("#L2-L3", "#L2").replace(`${path}#L1`, at("新版流程", "#L1")));
  const twice = await callTool(ctx, "write_page", { page: "指南/核对", edits: [{ old: `[依据](src:${source.id}#L`, new: "x" }] });
  expect(twice.text).toContain("在页面里有 2 处");
});

it("读出来、改一个字、存回去，文件只差那一个字", async () => {
  const source = await doc("旧名"), shared = await upsertSource(app, { spaceId: "other", kind: "doc", uri: "terms", title: "术语", text: "术语说明" });
  await insertEntry(app, { spaceId: "team", sourceId: shared.id, proposalId: null, createdBy: "writer" });
  await raw("指南/杂项", [
    "# 杂项", "",
    `改名前引的说两天后到账[依据](${at("旧名", "#L2")})，也有旧编号[依据](src:${source.id}#L3)。`, "",
    `尖括号里的<${at("旧名", "#L1")}>和带说明的[流程](<${at("旧名", "#L1-L3")}> "说明")。`, "",
    "[[指南/核对|核对]]、[同级](核对.md)、[术语](omem://spaces/team/sources/共享/术语.md#L1)、[出款](omem://spaces/team/definitions/结算/出款.md)。",
  ].join("\n"));
  await rename(source.id, "新名");
  const before = file("指南/杂项"), text = await read("指南/杂项");
  expect(text).not.toMatch(/\/(sources|definitions)\//);
  expect(text).toContain(`[出款](src:${payoutId})`);
  expect(text).toContain(`尖括号里的<src:${source.id}#L1>和带说明的[流程](<src:${source.id}#L1-L3> "说明")`);
  for (const [was, now] of [["两天后", "三天后"], ["尖括号里的", "尖括号里头"], ["[出款]", "[出款额]"]]) {
    const old = text.split("\n").find(l => l.includes(was))!;
    await edit("指南/杂项", [{ old, new: old.replace(was, now) }]);
    expect(file("指南/杂项")).toBe(before.replace(was, now));
    await edit("指南/杂项", [{ old: old.replace(was, now), new: old }]);
    expect(file("指南/杂项")).toBe(before);
  }
});

it("写作草稿是编号，草稿里再改也认路径写法。发布后没碰到的引用还是文件里原来的写法", async () => {
  const source = await doc("补发旧名");
  await raw("指南/补发", `先核对渠道[依据](${at("补发旧名", "#L1")})。\n\n两天后到账[依据](${at("补发旧名", "#L2")})。\n\n口径见[出款](omem://spaces/team/definitions/结算/出款.md)。`);
  await rename(source.id, "补发新名");
  const before = file("指南/补发");
  const job = await createRun(app, { kind: "wiki-write", userId: "writer", spaceId: "team", title: "改补发", input: { brief: { slug: "指南/补发" } } });
  await run(app.db, "update runs set status='running' where id=?", job.id);
  const writing = { runId: job.id };
  await edit("指南/补发", [{ old: `两天后到账[依据](src:${source.id}#L2)`, new: `三天后到账[依据](src:${source.id}#L2)` }], writing);
  const draft = async () => (await draftOf(app, job.id))!;
  expect((await draft()).body).toContain(`先核对渠道[依据](src:${source.id}#L1)。\n\n三天后到账[依据](src:${source.id}#L2)。`);
  expect((await draft()).body).not.toContain("/sources/");
  expect(await read("指南/补发", writing)).toContain(`三天后到账[依据](src:${source.id}#L2)`);
  await edit("指南/补发", [{ old: `先核对渠道[依据](${at("补发旧名", "#L1")})`, new: `先查渠道[依据](${at("补发旧名", "#L1")})` }], writing);
  const publish = async () => publishDraft(app, { userId: "writer", runId: job.id, spaceId: "team", slug: "指南/补发", readSpaces: ctx.spaces, draft: await draft(), rounds: 1, open: 0 });
  await publish();
  expect(file("指南/补发")).toBe(before.replace("两天", "三天").replace("先核对", "先查"));
});

it("改几处的任务、草稿的核对和每晚抽检看到的也是编号和现在的行号", async () => {
  const source = await doc("改价流程"), path = at("改价流程");
  await put("指南/改价", `先核对渠道[依据](${path}#L1)。\n\n两天后到账[依据](${path}#L2)。`);
  await doc("改价流程", "前言\n先核对渠道\n两天后到账\n周末顺延");
  const tasks: string[] = [];
  const roles = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    tasks.push(input.task);
    if (input.role === "wiki-writer") await edit("指南/改价", [{ old: `两天后到账[依据](src:${source.id}#L3)`, new: `三天后到账[依据](src:${source.id}#L3)` }], { runId: input.runId });
    if (input.role === "wiki-checker") await setRunOutput(app, input.runId!, { pageCheck: { findings: [], summary: "没有问题" } });
    return { text: "改好了", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } } as never;
  });
  const job = async (kind: "wiki-write" | "quality-audit", input: Record<string, unknown> = {}) => {
    const { id } = await createRun(app, { kind, userId: "writer", spaceId: "team", title: "改价", input });
    await run(app.db, "update runs set status='running' where id=?", id);
    return { app, run: await getRun(app, id), signal: new AbortController().signal, event: () => {}, output: (d: Record<string, unknown>) => setRunOutput(app, id, d) } as never;
  };
  await writeAndVerify(await job("wiki-write", { edit: true, instructions: "天数写错了", readSpaces: ctx.spaces, brief: { slug: "指南/改价", title: "改价", kind: "guide", question: "几天到账" } }));
  const { meta, body } = await readPage(app, "team", "指南/改价");
  expect(body).toBe(`先核对渠道[依据](${path}#L1)。\n\n三天后到账[依据](${path}#L3)。\n`);
  await checkPublished(await job("quality-audit"), "team", { slug: "指南/改价", title: meta.title, summary: "", kind: "guide", body }, ctx.spaces);
  roles.mockRestore();
  expect(tasks).toHaveLength(3);
  for (const task of tasks) expect(task).not.toContain("/sources/");
  expect(tasks[0]).toContain(`先核对渠道[依据](src:${source.id}#L2)。\n\n两天后到账[依据](src:${source.id}#L3)。`);
  expect(tasks[1]).toContain(`三天后到账[依据](src:${source.id}#L3)。`);
  expect(tasks[2]).toContain(`先核对渠道[依据](src:${source.id}#L2)。\n\n三天后到账[依据](src:${source.id}#L3)。`);
});

it("整页重写照旧换成材料现在的路径", async () => {
  const source = await doc("整页旧名");
  await raw("指南/整页", `两天后到账[依据](${at("整页旧名", "#L2")})。`);
  await rename(source.id, "整页新名");
  const base = /页面修订 (p\w+)/.exec(await read("指南/整页"))![1];
  const r = await callTool(ctx, "write_page", { page: "指南/整页", title: "整页", summary: "到账要几天", base, body: `三天后到账[依据](src:${source.id}#L2)。` });
  expect(r.isError, r.text).toBe(false);
  expect((await readPage(app, "team", "指南/整页")).body).toBe(`三天后到账[依据](${at("整页新名", "#L2")})。\n`);
});

it("材料前面加了行，读到的是现在的行号，照着抄回来也改得中", async () => {
  const source = await doc("挪动流程"), path = at("挪动流程");
  await put("指南/挪动", `两天后到账[依据](${path}#L2)，周末顺延[依据](${path}#L3)。`);
  await doc("挪动流程", "前言\n先核对渠道\n两天后到账\n周末照常");
  const text = await read("指南/挪动");
  expect(text).toContain(`两天后到账[依据](src:${source.id}#L3)，周末顺延[依据](src:${source.id}#L3)（材料已改）。`);
  await edit("指南/挪动", [{ old: `周末顺延[依据](src:${source.id}#L3)（材料已改）。`, new: `周末照常[依据](src:${source.id}#L4)。` }]);
  expect((await readPage(app, "team", "指南/挪动")).body).toBe(`两天后到账[依据](${path}#L2)，周末照常[依据](${path}#L4)。\n`);
  await edit("指南/挪动", [{ old: `两天后到账[依据](src:${source.id}#L3)`, new: `隔天到账[依据](src:${source.id}#L3)` }]);
  expect((await readPage(app, "team", "指南/挪动")).body).toBe(`隔天到账[依据](${path}#L3)，周末照常[依据](${path}#L4)。\n`);
});

it("经分享入口引的材料显示入口编号，改完仍指向入口", async () => {
  const original = await upsertSource(app, { spaceId: "other", kind: "doc", uri: "shared-rule", title: "共用规则", text: "先核对渠道\n两天后到账" });
  const entry = await insertEntry(app, { spaceId: "team", sourceId: original.id, proposalId: null, createdBy: "writer" });
  const href = "omem://spaces/team/sources/共享/共用规则.md#L2";
  await put("指南/共用", `两天后到账[依据](${href})。`);
  const text = await read("指南/共用", { userId: "helper" });
  expect(text).toContain(`两天后到账[依据](src:${entry.id}#L2)。`);
  expect(text).not.toContain(original.id);
  await edit("指南/共用", [{ old: `两天后到账[依据](src:${entry.id}#L2)`, new: `两天内到账[依据](src:${entry.id}#L2)` }], { userId: "helper" });
  expect((await readPage(app, "team", "指南/共用")).body).toBe(`两天内到账[依据](${href})。\n`);
});

it("一页引用再多，查编号的次数也不跟着涨", async () => {
  const body = async (slug: string, n: number) => {
    const titles = Array.from({ length: n }, (_, i) => `${slug}材料${i}`);
    for (const t of titles) await doc(t);
    return (await put(slug, titles.map(t => `两天后到账[依据](${at(t, "#L2")})。`).join("\n\n"))).body;
  };
  const few = await body("少", 2), many = await body("多", 24);
  const statements = async (work: () => Promise<unknown>) => { const spy = vi.spyOn(app.db, "prepare"); await work(); const n = spy.mock.calls.length; spy.mockRestore(); return n; };
  const shown = (text: string) => shownText(app, text, ["writer"], ctx.spaces);
  expect((await shown(many)).text.match(/src:/g)).toHaveLength(24);
  expect(await statements(() => shown(many))).toBe(await statements(() => shown(few)));
  for (const audience of [undefined, { readers: ["writer"], spaces: ctx.spaces }])
    expect(await statements(() => evidenceText(app, many, audience))).toBe(await statements(() => evidenceText(app, few, audience)));
});

it("收起的页和评测冻结的页也是编号，冻结包里留了副本的材料仍能按编号打开", async () => {
  const live = await doc("现行流程"), gone = await doc("作废流程");
  const body = `两天后到账[依据](${at("现行流程", "#L2")})，以前要三天[旧依据](${at("作废流程", "#L1")})。`;
  await put("归档/流程", body);
  await changeShelf(app, "writer", "team", { slugs: ["归档/流程"], why: "新版已发布" });
  expect(await read("归档/流程")).toContain(body.replace(at("现行流程"), `src:${live.id}`).replace(at("作废流程"), `src:${gone.id}`));
  await deleteSource(app, gone.id);
  const day = "2026-12-01T00:00:00.000Z";
  const frozen = new FrozenPack({
    pages: [{ id: "team/归档/流程", spaceId: "team", slug: "归档/流程", title: "流程", summary: "", body, hash: "旧版", updatedAt: day, role: "cited" }],
    sources: [{ id: gone.id, spaceId: "team", uri: "作废流程", title: "作废流程", kind: "doc", hash: "旧版", updatedAt: day, capturedAt: day, lines: 1, role: "cited", ranges: [[1, 1]], segments: [{ from: 1, text: "以前要三天" }], whole: true }],
  });
  const text = await read("归档/流程", { view: { frozen } });
  expect(text).toContain(`两天后到账[依据](src:${live.id}#L2)，以前要三天[旧依据](src:${gone.id}#L1)。`);
  expect((await callTool({ ...ctx, view: { frozen } }, "read_source", { source: `src:${gone.id}#L1` })).text).toContain("以前要三天");
  expect(await read("归档/流程", { view: { frozen: new FrozenPack({ pages: [...frozen.pages.values()] }) } })).toContain("以前要三天（引用已失效或本次不可见）。");
});

it("检索给助手的页面摘录也带编号，读不到的和读整页时一样处理", async () => {
  const open = await doc("换货流程"), hidden = await doc("赔付标准");
  await put("指南/换货", `换货前先核对库存[依据](${at("换货流程", "#L1")})，赔付上限另有标准[标准](${at("赔付标准", "#L2")})。`);
  await setVisibility(app, hidden.id, "restricted", ["writer"]);
  const search = async (userId: string) => (await callTool({ ...ctx, userId }, "search", { query: "换货前先核对库存", kinds: ["pages"] })).text;
  expect(await search("writer")).toContain(`换货前先核对库存[依据](src:${open.id}#L1)，赔付上限另有标准[标准](src:${hidden.id}#L2)。`);
  const text = await search("helper");
  expect(text).toContain(`换货前先核对库存[依据](src:${open.id}#L1)，赔付上限另有标准（引用已失效或本次不可见）。`);
  for (const secret of [hidden.id, "赔付标准.md"]) expect(text).not.toContain(secret);
  // 摘录前面有摘要、两头有省略号，或者只截到半个链接。
  const body = `前言\n换货前先核对库存[依据](${at("换货流程", "#L1")})，再看[流程说明](${at("换货流程")})。`, plain = excerptText(body);
  expect(excerptSource(body, `怎么换货\n…${plain.slice(3, -3)}…`)).toBe(`怎么换货\n…换货前先核对库存[依据](${at("换货流程", "#L1")})，再看流程…`);
  expect(excerptSource(body, "怎么换货")).toBe("怎么换货");
});
