import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { git } from "../../../src/core/git.ts";
import { deletePage, writePage, replacePageAsks } from "../../../src/context/wiki/pages/storage.ts";
import { saveSection, deleteSection } from "../../../src/context/wiki/outline/sections.ts";
import { writeSpaceGuide } from "../../../src/context/wiki/store.ts";
import { run } from "../../../src/core/db.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { findSpace, createSpace } from "../../../src/core/spaces.ts";
import { moveSource, sourceRoute } from "../../../src/context/sources/intake/archive.ts";
import { aliasTarget } from "../../../src/context/sources/links/duplicates.ts";
import { kbHome, kbStrays, rehomeKb, setDirHome, splitDirectory } from "../../../src/context/sources/intake/kb-home.ts";
import { getSource, upsertSource } from "../../../src/context/sources/store.ts";
import { treeChildren } from "../../../src/context/sources/catalog.ts";
import { testApp } from "../../helpers.ts";

const ORIGIN = "https://tenant.larkoffice.com";

/** A knowledge base filed under 项目 A, with a directory 结算 holding one page. */
async function setup() {
  const app = await testApp();
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
  await createSpace(app, { id: "project-b", name: "项目 B", kind: "project" });
  await run(app.db, "insert into wiki_spaces(id, name, status, target_space, discovered_at) values('kb1', '研发知识库', 'mapped', 'project-a', '2026-01-01')");
  await run(app.db, "insert into wiki_nodes(token, wiki_space_id, parent_token, title) values('dir1', 'kb1', null, '结算'), ('n1', 'kb1', 'dir1', '对账流程'), ('n2', 'kb1', null, '发布规范')");
  return app;
}
const doc = async (app: Awaited<ReturnType<typeof testApp>>, space: string, node: string, opts: { archive?: boolean; parent?: string; text?: string; docId?: string } = {}) =>
  (await upsertSource(app, {
    ...(opts.archive ? { archive: true } : {}), spaceId: space, kind: "doc", uri: `${ORIGIN}/wiki/${node}`, title: `文档 ${node}`, text: opts.text ?? `# ${node}\n正文`,
    meta: { via: "lark-cli", url: `${ORIGIN}/wiki/${node}`, wikiSpaceId: "kb1", wikiNodeToken: node, documentId: opts.docId ?? `d-${node}`, ...(opts.parent ? { wikiParentNodeToken: opts.parent } : {}) },
  })).id;

describe("a knowledge base's documents live in the space it is filed under", () => {
  it("automatic capture lands there whichever space it came through; a personal knowledge base has no such home", async () => {
    const app = await setup();
    // Linked in a chat of 项目 B, opened lately in the personal space: both go to 项目 A.
    const a = await doc(app, "project-b", "n2", { archive: true });
    expect((await getSource(app, a)).spaceId).toBe("project-a");
    expect(await sourceRoute(app, a)).toMatchObject({ mode: "binding", reason: expect.stringContaining("研发知识库") });
    const b = await doc(app, "personal", "n1", { archive: true, parent: "dir1" });
    expect((await getSource(app, b)).spaceId).toBe("project-a");
    // The same document captured again through the other space is the same source.
    expect(await doc(app, "personal", "n2", { archive: true, text: "# n2\n改过" })).toBe(a);

    await run(app.db, "update wiki_spaces set target_space = 'personal' where id = 'kb1'");
    expect(await kbHome(app, { wikiSpaceId: "kb1" })).toBeNull();
  });

  it("brings strays home: moves, merges into the copy already there, leaves what the owner moved by hand", async () => {
    const app = await setup();
    const home = await doc(app, "project-a", "n2");
    // Followed as a link from a document of 项目 B (stored without routing), before the rule existed.
    const dup = await doc(app, "project-b", "n2", { text: "# n2\n另一份" });
    const stray = await doc(app, "project-b", "n1", { parent: "dir1" });
    const mine = await doc(app, "personal", "n3");
    await moveSource(app, mine, "project-b", "这篇是项目 B 的");

    expect((await kbStrays(app)).map((s) => [s.id, s.action]).sort()).toEqual([[dup, "merge"], [mine, "keep"], [stray, "move"]].sort());
    expect(await rehomeKb(app)).toMatchObject({ dryRun: true, moved: 1, merged: 1, kept: 1 });
    expect((await getSource(app, stray)).spaceId).toBe("project-b");

    expect(await rehomeKb(app, { dryRun: false })).toMatchObject({ moved: 1, merged: 1, kept: 1, failed: [] });
    expect((await getSource(app, stray)).spaceId).toBe("project-a");
    expect(await aliasTarget(app, dup)).toBe(home);
    expect((await getSource(app, mine)).spaceId).toBe("project-b");
    expect((await kbStrays(app)).filter((s) => s.action !== "keep")).toEqual([]);
  });

  it("a directory filed under another space takes what is below it", async () => {
    const app = await setup();
    const under = await doc(app, "project-a", "n1", { parent: "dir1" });
    const other = await doc(app, "project-a", "n2");
    await setDirHome(app, "dir1", "project-b");
    expect(await kbHome(app, { wikiSpaceId: "kb1", wikiNodeToken: "n1", wikiParentNodeToken: "dir1" })).toMatchObject({ space: "project-b", dir: "dir1" });
    expect(await kbHome(app, { wikiSpaceId: "kb1", wikiNodeToken: "n2" })).toMatchObject({ space: "project-a" });
    await rehomeKb(app, { dryRun: false });
    expect((await getSource(app, under)).spaceId).toBe("project-b");
    expect((await getSource(app, other)).spaceId).toBe("project-a");
    // The tree shows where the directory is filed.
    const kb = (await treeChildren(app, "project-b", "wiki:kb1")).nodes;
    expect(kb.find((n) => n.key === "wn:dir1")).toMatchObject({ home: "project-b" });
    // Back to following the knowledge base.
    await setDirHome(app, "dir1", null);
    await rehomeKb(app, { dryRun: false });
    expect((await getSource(app, under)).spaceId).toBe("project-a");
    await expect(() => setDirHome(app, "dir1", "personal")).rejects.toThrow(/业务空间/);
  });
});

it("预览并拆出目录，保留手动归属、独立子目录和引用，不顺带收回同库其他材料", async () => {
  const app = await setup();
  try {
    await run(app.db, `insert into wiki_nodes(token,wiki_space_id,parent_token,title) values
      ('fixed','kb1','dir1','手动指定'),('other','kb1','dir1','独立目录'),('leaf','kb1','other','独立材料')`);
    const a = await doc(app, "project-a", "n1");
    const fixed = await doc(app, "project-b", "fixed");
    await moveSource(app, fixed, "project-a", "本人指定空间");
    const other = await doc(app, "project-b", "n2");
    await setDirHome(app, "other", "project-b");
    const leaf = await doc(app, "project-a", "leaf");
    await run(app.db, "insert into page_cites(page_id,source_id) values('project-a/guide',?)", a);
    await remember(app, { spaceId: "project-a", kind: "fact", subject: "对账", content: "项目 A 每周五核对已结算的订单。", sourceRefs: [`src:${a}#L1-L2`] });
    const input = { parent: "project-a", token: "dir1", name: "结算" };
    await expect(splitDirectory(app, input, "guest")).rejects.toThrow();
    await expect(splitDirectory(app, { ...input, parent: "project-b" }, "owner")).rejects.toThrow(/所属空间/);
    const before = await splitDirectory(app, input, "owner");
    expect(before).toMatchObject({ applied: false, move: 1, keep: 1, assigned: 1, pages: 1, memories: 1 });
    expect(await findSpace(app, before.id)).toBeNull();
    expect((await getSource(app, a)).spaceId).toBe("project-a");
    const root = await doc(app, "project-a", "dir1");
    await expect(splitDirectory(app, { ...input, preview: before.preview }, "owner")).rejects.toThrow(/重新预览/);
    expect(await findSpace(app, before.id)).toBeNull();
    const unlisted = await doc(app, "project-a", "early", { parent: "dir1" });
    const { preview, id } = await splitDirectory(app, input, "owner");
    // 已暂存的草稿与尚未提交的旧空间手改都不能混进拆分、写提纲或建页的版本。
    const dir = app.libraryDir;
    const changed = () => git(dir, ["status", "--porcelain", "-z"]).stdout;
    const only = (name: string) => {
      expect(git(dir, ["diff-tree", "--no-commit-id", "-r", "--name-only", "-z", "HEAD"]).stdout).toBe(name + "\0");
      expect(changed()).toBe(dirty);
    };
    writeFileSync(join(dir, "draft.md"), "未完成");
    expect(git(dir, ["add", "--", "draft.md"]).ok).toBe(true);
    writeFileSync(join(dir, "draft.md"), "继续改过的草稿");
    writeFileSync(join(dir, "project-a/SPACE.md"), "原空间手改");
    const dirty = changed();
    expect(dirty).toContain("AM draft.md");
    expect(dirty).toContain(" M project-a/SPACE.md");
    expect(await splitDirectory(app, { ...input, preview }, "owner")).toMatchObject({ applied: true, move: 3 });
    only(`${id}/SPACE.md`);
    writeSpaceGuide(app, id, "# 结算\n\n按账期核对结算规则。\n");
    only(`${id}/SPACE.md`);
    expect(git(dir, ["show", `HEAD:${id}/SPACE.md`]).stdout).toContain("按账期核对结算规则");
    await saveSection(app, id, "rules", { name: "结算规则", answers: "何时结算", when: "结算", folder: "rules", body: "## 结论" }, "owner");
    only(`${id}/sections/rules.md`);
    await writePage(app, id, "rules/pay", { meta: { title: "结算日期", kind: "guide" }, body: "每周结算。" });
    only(`${id}/wiki/rules/pay.md`);
    await replacePageAsks(app, id, "rules/pay", ["每个月的款多久结一次？"]);
    only(`${id}/wiki/rules/pay.md`);
    await deletePage(app, id, "rules/pay");
    only(`${id}/wiki/rules/pay.md`);
    await deleteSection(app, id, "rules", "owner");
    only(`${id}/sections/rules.md`);
    expect(git(dir, ["show", ":draft.md"]).stdout).toBe("未完成");
    expect(readFileSync(join(dir, "draft.md"), "utf8")).toBe("继续改过的草稿");
    expect(readFileSync(join(dir, "project-a/SPACE.md"), "utf8")).toBe("原空间手改");
    expect((await findSpace(app, id))?.businessParentId).toBe("project-a");
    expect((await getSource(app, a)).spaceId).toBe(id);
    expect((await getSource(app, root)).spaceId).toBe(id);
    expect((await getSource(app, unlisted)).spaceId).toBe(id);
    expect((await getSource(app, fixed)).spaceId).toBe("project-a");
    expect((await getSource(app, other)).spaceId).toBe("project-b");
    expect((await getSource(app, leaf)).spaceId).toBe("project-a");
    const fresh = await doc(app, "personal", "fresh", { archive: true, parent: "dir1" });
    expect((await getSource(app, fresh)).spaceId).toBe(id);
    expect(await kbHome(app, { wikiSpaceId: "kb1", wikiNodeToken: "leaf" })).toMatchObject({ space: "project-b" });
    await expect(splitDirectory(app, { ...input, preview }, "owner")).rejects.toThrow(/已存在/);
  } finally { app.db.close(); }
});
