import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { one, run } from "../../../src/core/db.ts";
import { confirm, erasure, goOn } from "../../../src/context/erasure/service.ts";
import { carryOut } from "../../../src/context/erasure/history/carry-out.ts";
import { findErased } from "../../../src/context/erasure/history/find.ts";
import { conclude } from "../../../src/context/erasure/rewrite.ts";
import { pageBase, readPage, writePage } from "../../../src/context/wiki/store.ts";
import { member } from "./fixture.ts";
import { testApp } from "../../helpers.ts";
import { erase, files, gitWith, MARK, SPACE, written } from "./history-fixture.ts";

const apps: App[] = [], backups: string[] = [];
const open = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(async () => {
  vi.useRealTimers();
  const homes = apps.map((app) => app.home);
  for (const app of apps.splice(0)) { try { await goOn(app); app.db.close(); } catch {} }
  for (const dir of [...homes, ...backups.splice(0)]) rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  await new Promise<void>((r) => setImmediate(r));
});
const slugs = (list: { path: string }[]) => list.map((f) => f.path.slice(`${SPACE}/wiki/`.length)).sort();

describe("知识库历史里还有什么", () => {
  it("演练列得出每一处，什么都不改；别人自己写的同样的话不算", async () => {
    const app = await open();
    await written(app);
    const lin = await member(app, "lin", "小林"), own = `小林自己也听说了，暗号定成${MARK}，先别告诉别人，周五之前名单发给你`;
    for (const body of [own, "后来改掉了"]) await writePage(app, lin, "heard", { meta: { title: "听说" }, body }, { base: pageBase(app, lin, "heard"), actor: "agent" });
    const id = await erase(app);
    expect(gitWith(app.libraryDir, MARK).length).toBeGreaterThan(8);
    const before = files(app.libraryDir), plan = await findErased(app, app.libraryDir);
    expect(files(app.libraryDir)).toEqual(before);
    expect(plan.found.every((f) => f.deletion === id)).toBe(true);
    // A page it was the whole of, one covered in part and where that lived before, one that cited it once, a copy put aside.
    expect(slugs(plan.found)).toEqual(["duty.md", "old/rota.md", "people/wang.md", "people/wang.remote.md", `secret/${MARK}.md`]);
    expect(plan.found.find((f) => f.path.includes("old/rota"))).toMatchObject({ versions: 2 });
    expect(plan.found.find((f) => f.path.endsWith("people/wang.md"))).toMatchObject({ versions: 1 });
    expect(plan.left).toEqual([]);
    // From the first commit that has any of it on; what was before keeps its name.
    expect(Math.min(...plan.touched)).toBe(plan.history.commits.findIndex((c) => c.changes.has(`${SPACE}/wiki/secret/${MARK}.md`)));
  });

  it("还能反悔的不算；隐藏以后又写回来、擦掉前再撤下的那几版也清掉，之后重写好的留着", async () => {
    const app = await open(), { chat, doc } = await written(app);
    const id = (await confirm(app, "mei", { scope: { kind: "chat", source: chat } })).id;
    await goOn(app);
    expect((await findErased(app, app.libraryDir)).touched.size).toBe(0);
    // A run that was already going writes it once more.
    await writePage(app, SPACE, "late", { meta: { title: "迟到的" }, body: `又写了一遍：${MARK}。[聊天](src:${chat}#L1)` }, { actor: "agent" });
    await writePage(app, SPACE, "duty", { meta: { title: "值班" }, body: `${(await readPage(app, SPACE, "duty")).body}\n\n暗号还是${MARK}。[聊天](src:${chat}#L1)` }, { base: pageBase(app, SPACE, "duty"), actor: "agent" });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 25 * 3600_000);
    await goOn(app);
    expect(await one(app.db, "select status from erasures where id = ?", id)).toEqual({ status: "erased" });
    await writePage(app, SPACE, "duty", { meta: { title: "值班" }, body: `值班两周一轮。[值班](src:${doc}#L1)\n\n周一上午十点交接。[值班](src:${doc}#L2)` }, { base: pageBase(app, SPACE, "duty"), actor: "agent" });
    const plan = await findErased(app, app.libraryDir);
    expect(slugs(plan.found)).toContain("late.md");
    // Covered, written into once more, written again: only what stood in between goes.
    expect(plan.found.find((f) => f.path.endsWith("/duty.md"))!.versions).toBe(2);
    backups.push((await carryOut(app, plan)).backup);
    expect(gitWith(app.libraryDir, MARK)).toEqual([]);
    expect((await readPage(app, SPACE, "duty")).body).toContain("周一上午十点交接");
    // What it says once covered, and what was written since, are still versions of it.
    const versions = (await findErased(app, app.libraryDir)).history.commits.filter((c) => c.changes.get(`${SPACE}/wiki/duty.md`));
    expect(versions).toHaveLength(2);
    expect((await erasure(app, "mei", id)).receipt.history).toBeTruthy();
    // Another device brings a page of it later, with versions of its own: the receipt says so again.
    await run(app.db, "update erasure_items set updated_at = ? where kind = 'page' and ref = ?", new Date(Date.now() + 1000).toISOString(), `${SPACE}/late`);
    await conclude(app, id);
    const { history, beyond } = (await erasure(app, "mei", id)).receipt;
    expect([history, beyond.filter((b) => b.what === "history").length]).toEqual([undefined, 1]);
  });
});
