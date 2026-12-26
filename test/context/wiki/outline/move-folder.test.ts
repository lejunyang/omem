/** 目录改名后栏目跟着走（docs/v2/context/wiki-outline.md 第 1 节）：页面全搬到同一个新目录才改，搬一部分或搬散了不改；要么一起成，要么都不变。 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import type { App } from "../../../../src/core/app.ts";
import { all } from "../../../../src/core/db.ts";
import { commitLibrary, git } from "../../../../src/core/git.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { planSections } from "../../../../src/context/wiki/outline/planning.ts";
import { listSections, saveSection } from "../../../../src/context/wiki/outline/sections.ts";
import { listPages, movePages, readPage, writePage } from "../../../../src/context/wiki/store.ts";
import * as permissions from "../../../../src/kernel/identity/permissions.ts";
import { testApp } from "../../../helpers.ts";

let app: App;
const section = (id: string, name: string, folder = id) =>
  saveSection(app, "shop", id, { name, answers: `${name}是怎么定的`, when: name, folder, body: "## 结论\n\n（一句话）" }, "owner");
const page = (slug: string, title: string, extra: Record<string, unknown> = {}, body = "正文") =>
  writePage(app, "shop", slug, { meta: { title, summary: title, kind: "guide", ...extra }, body }, { commit: false });
const folders = () => Object.fromEntries(listSections(app, "shop").map(s => [s.id, s.folder]));
const slugs = async () => (await listPages(app, "shop")).map(p => p.slug);
const move = (...moves: [string, string][]) => movePages(app, "shop", moves.map(([from, to]) => ({ from, to })), { actor: "test" });
const log = () => git(app.libraryDir, ["log", "--format=%s"]).stdout.trim().split("\n");

beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: "shop", name: "示例商城" });
  await section("rules", "退款规则");
  await section("cases", "排查案例");
  await page("rules/refund", "七天内退款", { section: "rules" });
  await page("rules/vip/limit", "会员额度", { section: "rules" });
  await page("rules/index", "规则目录", { kind: "index" });
  await page("cases/failed", "退款失败", { section: "cases" }, "看[[rules/refund]]");
  commitLibrary(app.libraryDir, "test: pages");
});
// 用例之间让出事件循环：这份文件的同步部分多，占住太久会让测试进程回不了话。
afterEach(async () => { vi.restoreAllMocks(); app.db.close(); await new Promise<void>(r => setImmediate(r)); });

describe("全部搬到同一个新目录，栏目跟着改", () => {
  it("整个目录改名：规划按新目录写，和页面在同一个提交里，留下审计", async () => {
    const before = log().length;
    expect((await move(["rules/", "规则/"])).sections).toEqual([{ id: "rules", name: "退款规则", from: "rules", to: "规则" }]);
    expect(await slugs()).toEqual(["cases/failed", "规则/index", "规则/refund", "规则/vip/limit"]);
    expect(folders()).toEqual({ rules: "规则", cases: "cases" });
    expect(await planSections(app, "shop")).toContain("放在 规则/ 下");
    expect(await planSections(app, "shop")).not.toContain("放在 rules/ 下");
    expect(log()).toHaveLength(before + 1);
    expect(log()[0]).toContain("栏目「退款规则」的目录跟着改成 规则/");
    expect((await all<{ actor: string; detail: string }>(app.db, "select actor, detail from audit_events where action = 'wiki.outline' order by id")).at(-1)).toMatchObject({ actor: "test", detail: expect.stringContaining("rules") });
  });

  it("一页一页列出来、上级目录改名、放进更深的目录，都一样；栏目文件里带斜杠也认", async () => {
    await move(["rules/refund", "规则/七天"], ["rules/vip/limit", "规则/vip/limit"], ["rules/index", "规则/index"]);
    expect(folders().rules).toBe("规则");
    await move(["规则/", "客服/规则/"]);
    expect(folders().rules).toBe("客服/规则");
    await move(["客服/", "售后/"]);
    expect(folders()).toEqual({ rules: "售后/规则", cases: "cases" });
    const file = join(app.libraryDir, "shop", "sections", "rules.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("folder: 售后/规则", "folder: 售后/规则/"));
    await move(["售后/规则/", "规则/"]);
    expect(folders().rules).toBe("规则");
  });

  it("分几次搬到同一个目录：最后一批搬完才改", async () => {
    await move(["rules/refund", "规则/refund"]);
    await move(["rules/vip/", "规则/会员/"]);
    expect(folders().rules).toBe("rules");
    await move(["rules/index", "规则/index"]);
    expect(folders().rules).toBe("规则");
  });

  it("早先有一页挪去了别处，之后整个目录改名，照样跟着改", async () => {
    await move(["rules/vip/limit", "会员/limit"]);
    await move(["rules/", "规则/"]);
    expect(folders().rules).toBe("规则");
  });

  it("move_page 的回执写明改了哪个栏目，没改的不提", async () => {
    const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop", spaces: null, tools: null, actor: "agent" };
    expect((await callTool(ctx, "move_page", { moves: [{ from: "rules/", to: "规则/" }] })).text).toContain("栏目「退款规则」的目录跟着从 rules/ 改成 规则/");
    expect((await callTool(ctx, "move_page", { moves: [{ from: "规则/refund", to: "指南/refund" }] })).text).not.toContain("栏目");
  });
});

describe("只搬一部分、搬散了，栏目不变", () => {
  const file = () => readFileSync(join(app.libraryDir, "shop", "sections", "rules.md"), "utf8");
  it.each<[string, [string, string][][]]>([
    ["只搬走一部分", [[["rules/refund", "规则/refund"]]]],
    ["一次分到几个目录", [[["rules/refund", "退款/refund"], ["rules/vip/limit", "会员/limit"], ["rules/index", "退款/index"]]]],
    ["分几次搬到几个目录", [[["rules/refund", "退款/refund"]], [["rules/index", "会员/index"], ["rules/vip/limit", "会员/limit"]]]],
    ["搬进自己的子目录", [[["rules/", "rules/退款/"]]]],
    ["搬到顶层", [[["rules/refund", "refund"], ["rules/index", "rules-index"], ["rules/vip/limit", "limit"]]]],
    ["搬空的同时有别的页搬进来", [[["rules/", "规则/"], ["cases/failed", "rules/failed"]]]],
    ["名字只是开头一样的目录", [[["cases/failed", "rules-old/failed"]], [["rules-old/", "旧规则/"]]]],
  ])("%s", async (_name, batches) => {
    const before = file();
    for (const moves of batches) await move(...moves);
    expect(file()).toBe(before);
  });

  it("以前就搬空了的旧目录不自动改", async () => {
    await section("rules", "退款规则", "规则草稿");
    await move(["rules/", "规则/"]);
    expect(folders().rules).toBe("规则草稿");
  });
});

describe("要么一起成，要么都不变", () => {
  /** 知识库里的全部文件，和页面、别名、链接的索引。 */
  const state = async () => {
    const root = join(app.libraryDir, "shop");
    return {
      files: Object.fromEntries((readdirSync(root, { recursive: true, withFileTypes: true })).filter(e => e.isFile())
        .map(e => join(e.parentPath, e.name)).sort().map(f => [f.slice(root.length), readFileSync(f, "utf8")])),
      dirs: readdirSync(join(root, "wiki"), { recursive: true, withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort(),
      pages: await all(app.db, "select id, hash, updated_at from pages order by id"), aliases: await all(app.db, "select * from page_aliases order by alias"), links: await all(app.db, "select * from page_links order by from_id, to_id"),
      audits: await all(app.db, "select id from audit_events"), log: log(), dirty: git(app.libraryDir, ["status", "--porcelain"]).stdout,
    };
  };

  it("写到最后一步出错：页面、索引、链接、栏目都是原样，再来一次能成", async () => {
    const before = await state();
    vi.spyOn(permissions, "audit").mockImplementationOnce(() => { throw new Error("写不进去"); });
    await expect(() => move(["rules/", "规则/"])).rejects.toThrow("写不进去");
    expect(await state()).toEqual(before);
    await move(["rules/", "规则/"]);
    expect(folders().rules).toBe("规则");
    expect((await readPage(app, "shop", "cases/failed")).body).toContain("[[规则/refund]]");
  });

  it("目标已有页面，或者新目录写不进栏目：什么都不动", async () => {
    await page("规则/refund", "已有的一页");
    commitLibrary(app.libraryDir, "test: more");
    const before = await state();
    await expect(() => move(["rules/", "规则/"])).rejects.toThrow(/目标已有页面/);
    await expect(() => move(["rules/", `${"长".repeat(201)}/`])).rejects.toThrow(/没有移动：栏目「退款规则」/);
    expect(await state()).toEqual(before);
  });
});
