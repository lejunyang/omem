import { afterEach, expect, it } from "vitest";
import "../../../../src/main.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { settleContextState } from "../../../../src/kernel/modules/context-state.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writePage, type PageMeta } from "../../../../src/context/wiki/pages/storage.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.db.close();
});

async function fixture(spaceId = "team") {
  const app = await testApp();
  apps.push(app);
  if (spaceId !== "personal") await createSpace(app, { id: spaceId, name: "项目 A", kind: "project" });
  const page = (slug: string, meta: PageMeta, body = "仅正文出现的描述") =>
    writePage(app, spaceId, slug, { meta, body }, { commit: false });
  const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId, spaces: [spaceId], tools: null, actor: "agent" };
  const call = (args: object, opts?: Partial<ToolContext>) => callTool({ ...ctx, ...opts }, "list_pages", args);
  const list = async (args: object, opts?: Partial<ToolContext>) => {
    const r = await call(args, opts);
    expect(r.isError, r.text).toBe(false);
    return r.text;
  };
  return { app, page, list, call };
}

it("大库目录与顶层页分别翻页，末尾目录和页可达，点名问法能直接找到深层页", async () => {
  const { page, list, call } = await fixture();
  for (let i = 1; i <= 22; i++) await page("top" + String(i).padStart(2, "0"), { title: `顶层条目 ${i}` });
  for (let i = 1; i <= 61; i++) {
    const folder = "f" + String(i).padStart(2, "0");
    await page(folder + "/guide", { title: `流程 ${i}`, summary: "一般问法" });
  }
  await page("f01/index", { title: "业务手册", kind: "index" });
  await page("f61/rules/arrival", { title: "到账时限", summary: "近期变更", asks: ["回执什么时候来"], section: "rules" });
  const first = await list({});
  expect(first).toContain("共 85 页");
  expect(first).toContain("f01/「业务手册」 共 1 页");
  expect(first).toContain("f60/");
  expect(first).toContain("另有 2 个目录");
  expect(first).not.toContain("f61/");
  expect(first).toContain("…还有 2 页（direct=true，offset=20）");
  expect(first).not.toContain("top21");
  const next = await list({ folder_offset: Number(first.match(/folder_offset=(\d+)/)?.[1]) });
  expect(next).toContain("f61/ 共 2 页（直接 1）");
  expect(next).toContain("f61/rules/ 共 1 页");
  expect(next).not.toContain("top01");
  expect(next).not.toContain("f60/");
  expect(await list({ folder_offset: 62 })).toContain("已到目录末尾");
  expect((await call({ folder_offset: 1, direct: true })).isError).toBe(true);
  expect(await list({ direct: true, offset: 20 })).toBe("- top21「顶层条目 21」\n- top22「顶层条目 22」");
  expect(await list({ direct: true, offset: 22 })).toContain("已到末尾");
  expect(await list({ folder: "/f61/", direct: true })).not.toContain("arrival");
  expect(await list({ folder: "/f61/" })).toContain("arrival");
  expect(await list({ folder: "", limit: 2 })).toContain("…还有 83 页（offset=2）");
  for (const query of ["F61/RULES", "f61/rules/arrival.md", "到账时限", "近期变更", "回执什么时候来？"]) {
    expect(await list({ query, detail: "compact" })).toBe("- f61/rules/arrival「到账时限」");
  }
  expect(await list({ section: "rules", folder: "f61" })).toContain("arrival");
  expect(await list({ section: "other", query: "回执" })).toContain("去掉 section");
  expect(await list({ query: "仅正文出现" })).toContain("没有匹配的页面");
});

it("摘要长短不改变顺序、重名提示和引用时效，改用紧凑列表后仍可补读", async () => {
  const { app, page, list } = await fixture();
  const original = { spaceId: "team", kind: "doc" as const, uri: "proof.md", title: "凭据" };
  const source = await upsertSource(app, { ...original, text: "之前的规则" });
  const summary = "甲".repeat(29) + "乙".repeat(70) + "丙丁";
  await page("a/time", { title: "到账", summary }, `[凭据](src:${source.id}#L1-L1)`);
  await page("b/time", { title: "到账", summary: "另一个项目" });
  await upsertSource(app, { ...original, text: "变更后的规则" });
  expect(await list({})).toBe(await list({ detail: "full" }));
  const compact = await list({ detail: "compact" }), brief = await list({ detail: "brief" }), full = await list({ detail: "full" });
  for (const text of [compact, brief, full]) {
    expect(text.match(/^- [^「]+/gm)).toEqual(["- a/time", "- b/time"]);
    expect(text).toContain("同名 2 页");
    expect(text).toContain("1 个引用材料已变化");
  }
  expect(compact).not.toMatch(/甲|另一个/);
  expect(brief).toContain("甲".repeat(29) + "…");
  expect(brief).not.toContain("乙");
  expect(full).toContain("乙".repeat(70) + "…");
  expect(full).not.toContain("丙");
  expect(await list({ limit: 1 })).toContain("同名 2 页");
});

it("筛选和目录计数不透出其他空间、私密页、待擦除页、停用的案例或回放时不可用的元数据", async () => {
  const { app, page, list, call } = await fixture();
  await createUser(app, { id: "reader", name: "小林" });
  await addMember(app, "team", "reader", "reader");
  const member = { userId: "reader" };
  await page("flows/current", { title: "公开进度", asks: ["哪天关闭申请"] });
  await page("cases/alert", { title: "停用案例", kind: "case", asks: ["哪天收到报警"], section: "cases" });
  await page("draft/mine", { title: "个人草稿", asks: ["哪天做试验"], section: "cases" });
  await page("archive/redacted", { title: "应隐藏", asks: ["哪天的旧记录"], section: "cases" });
  await run(app.db, "update pages set visibility='private' where id='team/draft/mine'");
  await run(app.db, "insert into erasure_items(erasure_id,kind,ref,class,space_id,state,updated_at) values(?,?,?,?,?,?,?)",
    "e1", "page", "team/archive/redacted", "shared", "team", "masked", new Date().toISOString());
  try {
    settleContextState({ modules: [], off: [], disabled: ["cases"] });
    expect(await list({ query: "哪天" }, member)).toBe("- flows/current「公开进度」");
    expect(await list({ section: "cases" }, member)).toContain("没有匹配的页面");
    expect(await list({ folder_offset: 0 }, member)).toContain("共 1 个目录");
    expect((await call({ space: "personal", query: "哪天" }, member)).isError).toBe(true);
  } finally {
    settleContextState({ modules: [], off: [], disabled: [] });
  }
  const asOf = "2026-05-01T00:00:00.000Z";
  await run(app.db, "update pages set created_at=?, updated_at=? where id='team/flows/current'", "2026-04-30", "2026-05-02");
  await run(app.db, "update pages set created_at=? where id='team/cases/alert'", "2026-05-02");
  const replay = { view: { asOf } };
  const visible = await list({}, replay);
  expect(visible).toContain("flows/current");
  expect(visible).toContain("提问之后改过");
  expect(visible).not.toMatch(/公开进度|cases|停用案例|个人草稿|应隐藏/);
  expect((await call({ query: "哪天" }, replay)).isError).toBe(true);
  expect((await call({ section: "cases" }, replay)).isError).toBe(true);
  expect(await list({ query: "哪天" }, { view: { noPages: true } })).toBe("（这次不看 Wiki 页面）");
});

it("私下可以按问法看到自己的私密页，访客和群聊入口不显示", async () => {
  const { app, page, list } = await fixture("personal");
  await page("private/mine", { title: "草稿", asks: ["什么时候再看"] });
  await page("public/read", { title: "指南", asks: ["什么时候再看"] });
  await run(app.db, "update pages set visibility='private' where id='personal/private/mine'");
  const query = "什么时候再看";
  expect(await list({ query })).toContain("private/mine");
  for (const role of ["guest", "gatekeeper"] as const) {
    expect(await list({ query }, { role })).toBe("- public/read「指南」");
  }
});
