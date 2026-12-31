import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { one } from "../../../src/core/db.ts";
import { erasure, goOn } from "../../../src/context/erasure/service.ts";
import { carryOut, notReady, restore, underway, type Step } from "../../../src/context/erasure/history/carry-out.ts";
import { listCopies } from "../../../src/context/erasure/history/copies.ts";
import { findErased } from "../../../src/context/erasure/history/find.ts";
import { planSwitch } from "../../../src/context/erasure/history/others.ts";
import { pageBase, pageContext, readPage, writePage } from "../../../src/context/wiki/store.ts";
import { rewritings, stagedHistory } from "../../../src/kernel/peers/library-history.ts";
import { encryptedFixture } from "../../kernel/peers/secure/fixture.ts";
import { cleanupFetched, overwriteLocal } from "../../../src/kernel/peers/pull.ts";
import { sqliteOnly, testApp } from "../../helpers.ts";
import { erase, files, git, gitWith, MARK, pagesOf, prepared, pull, snapshot, SPACE, written } from "./history-fixture.ts";

const apps: App[] = [];
const open = async (home?: string) => { const app = await testApp(home); app.config.timezone = "UTC"; apps.push(app); return app; };
const backups: string[] = [];
afterEach(async () => {
  const homes = apps.map((app) => app.home);
  for (const app of apps.splice(0)) { try { await goOn(app); app.db.close(); } catch {} }
  for (const b of [...homes, ...backups.splice(0)]) rmSync(b, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  await new Promise<void>((r) => setImmediate(r));
});
const head = (app: App) => git(app.libraryDir, "rev-parse", "HEAD").toString().trim();
const messages = (app: App) => git(app.libraryDir, "log", "--format=%an %aI %cI %s").toString();
const clean = async (app: App) => { const done = await carryOut(app, await findErased(app, app.libraryDir)); backups.push(done.backup); return done; };
const note = (app: App, slug: string, text: string) => writePage(app, SPACE, slug, { meta: { title: slug }, body: text }, { base: pageBase(app, SPACE, slug), actor: "agent" });

/** The same data on two devices, each with commits of its own, then deleted on both. */
async function two() {
  const [here, there] = await prepared("two", async () => {
    const here = await testApp(), there = await testApp();
    await written(here);
    await pull(there, here);
    for (let i = 0; i < 4; i++) { await note(there, `there${i}`, `那台写的第 ${i} 条`); await note(here, `here${i}`, `这台写的第 ${i} 条`); }
    await pull(here, there);
    await pull(there, here);
    await erase(here);
    await pull(there, here);
    await goOn(there);
    await pull(here, there);
    return [here, there];
  });
  apps.push(here, there);
  return { here, there, id: await deletion(here) };
}
const deletion = async (app: App) => (await one<{ id: string }>(app.db, "select id from erasures"))!.id;
const before = async (): Promise<App[]> => { const app = await testApp(); await written(app); return [app]; };
/** One device, before the deletion or after it. */
async function single(state: "written" | "erased") {
  const [app] = await prepared(state, state === "written" ? before : async () => { const [app] = await prepared("written", before); await erase(app); return [app]; });
  apps.push(app);
  return app;
}

describe.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("从知识库的历史里清掉擦掉的内容", () => {
  it("两台设备：清理后哪个对象里都没有，文件一个字不变；没换历史的那台不合并，换过来以后它自己的改动还在", async () => {
    const { here, there, id } = await two();
    expect((await erasure(here, "mei", id)).receipt.beyond.map((b) => b.what)).toContain("history");
    expect(gitWith(here.libraryDir, MARK).length).toBeGreaterThan(8);
    const was = pagesOf(here), log = messages(here).split("\n").length, first = git(here.libraryDir, "rev-list", "--max-parents=0", "HEAD").toString();
    const done = await clean(here);
    expect(gitWith(here.libraryDir, MARK)).toEqual([]);
    expect(pagesOf(here)).toEqual(was);
    expect(messages(here).split("\n")).toHaveLength(log);
    expect(messages(here)).toContain(`agent: create ${SPACE}/（已删除的页面） (run r1)`);
    expect(git(here.libraryDir, "rev-list", "--max-parents=0", "HEAD").toString()).toBe(first);
    expect(git(here.libraryDir, "status", "--porcelain").toString()).toBe("");
    expect(git(here.libraryDir, "fsck", "--full", "--unreachable").toString()).toBe("");
    expect(existsSync(join(here.libraryDir, ".git/logs"))).toBe(false);
    expect((await pageContext(here, SPACE, "notes/n1", { history: true })).history).toHaveLength(2);
    const receipt = (await erasure(here, "mei", id)).receipt;
    expect(receipt.history).toEqual({ at: expect.any(String), commits: done.rewritten });
    expect(receipt.beyond.map((b) => b.what)).not.toContain("history");
    expect((await findErased(here, here.libraryDir)).touched.size).toBe(0);
    // Its copy from before is all there, and says how to go back.
    expect(gitWith(join(done.backup, "library"), MARK).length).toBeGreaterThan(8);
    expect(readFileSync(join(done.backup, "怎么退回去.txt"), "utf8")).toContain("--restore");

    // The other one goes on with the old history, and has something nobody else has yet.
    await note(there, "mine", "只有那台有的一页");
    await note(there, "notes/n1", "那台又改了一次");
    expect(await pull(here, there)).toMatchObject({ merged: false, apart: { whose: "theirs", id: done.id } });
    expect(gitWith(here.libraryDir, MARK)).toEqual([]);
    expect(existsSync(join(here.libraryDir, SPACE, "wiki/mine.md"))).toBe(false);
    expect(await pull(there, here)).toMatchObject({ merged: false, apart: { whose: "mine", id: done.id } });

    const theirs = pagesOf(there), copy = await encryptedFixture(there, here, { parts: ["library"], strip: true });
    try {
      const history = await stagedHistory(copy.database!, there.libraryDir);
      const plan = await planSwitch(there, history);
      expect(existsSync(copy.libraryDir)).toBe(false);
      const switched = await carryOut(there, plan, { theirs: { install: history.install, rewritings: history.list } });
      backups.push(switched.backup);
    } finally { cleanupFetched(copy); }
    expect(gitWith(there.libraryDir, MARK)).toEqual([]);
    expect(pagesOf(there)).toEqual(theirs);
    expect(messages(there)).toContain(`agent: update ${SPACE}/mine`);
    expect((await erasure(there, "mei", id)).receipt.history).toBeTruthy();

    // From here on they merge as ever.
    await note(here, "after", "清理以后这台写的");
    expect(await pull(here, there)).toMatchObject({ merged: true, conflicts: [] });
    expect(await pull(there, here)).toMatchObject({ merged: true, conflicts: [] });
    for (const app of [here, there]) {
      expect(gitWith(app.libraryDir, MARK)).toEqual([]);
      expect((await readPage(app, SPACE, "mine")).body).toContain("只有那台有的一页");
      expect((await readPage(app, SPACE, "notes/n1")).body).toContain("那台又改了一次");
      expect((await readPage(app, SPACE, "after")).body).toContain("清理以后");
      expect(rewritings(app.libraryDir).map((r) => r.id)).toContain(done.id);
    }
    const fresh = await open();
    expect(await pull(fresh, there)).toMatchObject({ merged: true });
    expect(await pull(fresh, here)).toMatchObject({ merged: true });
    expect(gitWith(fresh.libraryDir, MARK)).toEqual([]);
  }, 60_000);

  it("旧版本把新历史合进了旧的，也认得出来，不收；整库换成旧的那份不让换", async () => {
    const { here, there } = await two();
    await clean(here);
    // What an omem without the check does.
    const copy = await snapshot(here);
    git(there.libraryDir, "fetch", "-q", copy.libraryDir, "HEAD:refs/omem/pulled");
    git(there.libraryDir, "-c", "user.name=omem", "-c", "user.email=omem@localhost", "merge", "-q", "--no-edit", "--allow-unrelated-histories", "refs/omem/pulled");
    expect(await pull(here, there)).toMatchObject({ merged: false, apart: { whose: "theirs" } });
    expect(gitWith(here.libraryDir, MARK)).toEqual([]);
    // It goes over all the same.
    const plan = await planSwitch(there, copy.libraryDir);
    backups.push((await carryOut(there, plan, { theirs: { dir: copy.libraryDir, rewritings: rewritings(copy.libraryDir) } })).backup);
    cleanupFetched(copy.dbDir);
    expect(gitWith(there.libraryDir, MARK)).toEqual([]);
    expect(await pull(here, there)).toMatchObject({ merged: true });

    const late = await open(), old = await two();
    await pull(late, old.here);
    const kept = await snapshot(late);
    await clean(old.here);
    await expect(() => overwriteLocal(old.here.home, kept)).rejects.toThrow("清理历史之前");
    cleanupFetched(kept.dbDir);
    expect(gitWith(old.here.libraryDir, MARK)).toEqual([]);
  });

  it("工作区不干净、备份没做成时不开始；清单漏了一处，或者列出来以后历史又变过，都不换上去", async () => {
    const app = await single("erased");
    const git0 = files(join(app.libraryDir, ".git"));
    writeFileSync(join(app.libraryDir, SPACE, "wiki/notes/n1.md"), "手改的，还没提交");
    expect(notReady(app)).toEqual([expect.stringContaining("还没提交")]);
    await expect(() => clean(app)).rejects.toThrow("还没提交");
    git(app.libraryDir, "checkout", "--", ".");
    expect(notReady(app)).toEqual([]);
    // Something the list left out is found on the new history, before the library is touched.
    const less = await findErased(app, app.libraryDir);
    [...less.drop.values()].at(-1)!.clear();
    await expect(() => carryOut(app, less)).rejects.toThrow("改写出来的历史不对");
    const plan = await findErased(app, app.libraryDir), page = join(app.libraryDir, SPACE, "wiki/notes/n2.md"), raw = readFileSync(page);
    await expect(() => carryOut(app, plan, { on: (s) => { if (s === "copied") throw new Error("磁盘满了"); } })).rejects.toThrow("磁盘满了");
    expect([underway(app), files(join(app.libraryDir, ".git"), (p) => p === "index")]).toEqual([null, Object.fromEntries(Object.entries(git0).filter(([p]) => p !== "index"))]);
    expect(await listCopies(app)).toEqual([]);
    await note(app, "later", "清单列出来以后又写了一页");
    await expect(() => carryOut(app, plan)).rejects.toThrow("新的提交");
    expect(readFileSync(page)).toEqual(raw);
    expect(gitWith(app.libraryDir, MARK).length).toBeGreaterThan(8);
  });

  it("换上去以后哪一步不对都自己退回备份", async () => {
    const app = await single("erased"), id = await deletion(app), was = files(app.libraryDir), receipt = (await erasure(app, "mei", id)).receipt;
    for (const at of ["added", "moved", "cleared", "checked"] as Step[]) {
      await expect(async () => carryOut(app, await findErased(app, app.libraryDir), { on: (s) => { if (s === at) throw new Error(`坏在 ${at}`); } })).rejects.toThrow(/已经退回原来的样子：坏在/);
      expect(files(app.libraryDir)).toEqual(was);
      expect(underway(app)).toBeNull();
    }
    expect((await erasure(app, "mei", id)).receipt).toEqual(receipt);
    // Done, and thought better of.
    const done = await clean(app);
    await note(app, "since", "清理以后写的");
    await restore(app, done.backup);
    expect(files(join(app.libraryDir, ".git"))).toEqual(files(join(done.backup, "library/.git")));
    expect(readFileSync(join(app.libraryDir, SPACE, "wiki/since.md"), "utf8")).toContain("清理以后写的");
    expect((await erasure(app, "mei", id)).receipt.history).toBeUndefined();
    for (const c of await listCopies(app)) backups.push(c.path);
  });

  it.each(["copied", "written", "added", "moved", "cleared"] as Step[])("断电停在 %s：知识库是完整的一份，能退回备份，能重来", async (at) => {
    const app = await single("erased"), was = files(app.libraryDir), old = head(app);
    app.db.close();
    // The process is gone at that moment: nothing of it cleans up.
    const code = `const { App } = await import(${JSON.stringify(new URL("../../../src/core/app.ts", import.meta.url).href)}); const { carryOut } = await import(${JSON.stringify(new URL("../../../src/context/erasure/history/carry-out.ts", import.meta.url).href)}); const { findErased } = await import(${JSON.stringify(new URL("../../../src/context/erasure/history/find.ts", import.meta.url).href)});
      const app = await App.open(process.argv[1]); await carryOut(app, await findErased(app, app.libraryDir), { on: (s) => { if (s === ${JSON.stringify(at)}) process.kill(process.pid, "SIGKILL"); } }); console.log("done");`;
    const r = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", code, app.home], { encoding: "utf8" });
    expect(r.stdout, r.stderr).not.toContain("done");
    const again = await open(app.home), found = files(again.libraryDir);
    git(again.libraryDir, "fsck", "--full", "--no-dangling");
    expect(git(again.libraryDir, "status", "--porcelain").toString()).toBe("");
    const left = underway(again)!;
    backups.push(left.backup);
    if (at === "copied" || at === "written") {
      expect(found).toEqual(was);
      expect(notReady(again)).toEqual([]);
    } else {
      // Cut short while it was clearing away: some of the old is gone already.
      if (at === "moved") for (const f of Object.keys(files(join(again.libraryDir, ".git/objects"))).filter((f) => was[`.git/objects/${f}`]).slice(0, 40)) rmSync(join(again.libraryDir, ".git/objects", f), { force: true });
      expect(head(again) === old).toBe(at === "added");
      expect(notReady(again)).toEqual([expect.stringContaining("--restore")]);
      await expect(() => clean(again)).rejects.toThrow("--restore");
      await restore(again, left.backup);
      expect(files(again.libraryDir)).toEqual(was);
    }
    await clean(again);
    expect(gitWith(again.libraryDir, MARK)).toEqual([]);
    expect(existsSync(join(again.home, "tmp/erase-history"))).toBe(false);
  });

  it("团队空间的、现在还写着的只列出来；旧副本列得出还有什么，删过的那份说没有", async () => {
    const app = await single("written"), chat = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_a'"))!.id;
    await writePage(app, "proj", "plan", { meta: { title: "计划" }, body: `团队页里也写了暗号${MARK}，周五之前发名单给大家。[聊天](src:${chat}#L1)\n\n别的照旧。` }, { actor: "agent" });
    app.db.exec("pragma wal_checkpoint(truncate)");
    const old = `${app.home}.bak-2026-12-01`, tidy = `${app.home}.bak-2026-12-02`;
    backups.push(old, tidy);
    cpSync(app.home, old, { recursive: true });
    const id = await erase(app);
    const plan = await findErased(app, app.libraryDir);
    expect(plan.left).toEqual([{ deletion: id, path: "proj/wiki/plan.md", spaceId: "proj", why: "team" }]);
    expect(plan.found.some((f) => f.spaceId === "proj")).toBe(false);
    const done = await clean(app);
    expect(git(app.libraryDir, "log", "-p", "--", "proj/wiki/plan.md").toString()).toContain(MARK);
    expect(git(app.libraryDir, "log", "-p", "--", `${SPACE}`).toString()).not.toContain(MARK);
    const receipt = (await erasure(app, "mei", id)).receipt;
    expect(receipt.history?.commits).toBe(done.rewritten);
    expect(receipt.beyond.find((b) => b.what === "history")?.where).toContain("团队空间的 1 个文件");

    mkdirSync(tidy);
    app.db.exec("pragma wal_checkpoint(truncate)");
    cpSync(join(app.home, "omem.db"), join(tidy, "omem.db"));
    app.config.backups = [{ peer: "laptop", to: tidy, everyHours: 12, parts: ["library"] }];
    const list = (await listCopies(app)).map((c) => ({ path: c.path, deletions: c.deletions, history: c.history, ...(c.device && { device: c.device }) }));
    expect(list.sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
      { path: old, deletions: [id], history: true }, { path: tidy, deletions: [], history: false, device: "laptop" }, { path: done.backup, deletions: [id], history: true },
    ].sort((a, b) => (a.path < b.path ? -1 : 1)));
    expect(existsSync(old)).toBe(true);
  });
});
