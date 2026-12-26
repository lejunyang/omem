import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { appendToSource, deleteSource, upsertSource } from "../../../src/context/sources/store.ts";
import { pruneVersions, versionAt, versionFile, versionUsage } from "../../../src/context/sources/versions.ts";
import { archivedDays, archivedLines, pruneSearchArchive } from "../../../src/context/search/search-archive.ts";
import { pruneSearchLog } from "../../../src/context/search/search-log.ts";
import { confirm, eraseNow, goOn, undo } from "../../../src/context/erasure/service.ts";
import { capture, mei, member, message, textOf, wang } from "../erasure/fixture.ts";
import { testApp } from "../../helpers.ts";

const DAY = 86400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

describe("材料改动前的文字", async () => {
  const app = await testApp();
  afterAll(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  await createSpace(app, { id: "proj", name: "项目 A" });
  const mine = await member(app, "mei", "小梅");
  const doc = async (text: string, uri = "guide", spaceId = "proj") => (await upsertSource(app, { spaceId, kind: "doc", uri, title: "报销指南", text })).id;
  /** As if the newest text had come in that many days ago. */
  const dated = (id: string, days: number) => run(app.db, "update sources set updated_at = ? where id = ?", ago(days), id);
  const rows = (id: string) => all<{ hash: string; valid_from: string; valid_to: string }>(app.db, "select hash, valid_from, valid_to from source_versions where source_id = ? order by valid_to", id);
  const kept = async (id: string) => (await rows(id)).map((r) => existsSync(join(app.home, versionFile(r.hash))));
  beforeEach(() => { app.config.materials.versions.days = 365; });

  it("改一次留一版，按时刻取回当时的那一版", async () => {
    const id = await doc("第一版：上限三百元");
    await dated(id, 9);
    await doc("第二版：上限五百元");
    await dated(id, 4);
    await run(app.db, "update source_versions set valid_to = ? where source_id = ?", ago(4), id);
    await doc("第三版：上限八百元");
    expect(await rows(id)).toHaveLength(2);
    expect(await kept(id)).toEqual([true, true]);
    const text = async (days: number) => { const v = await versionAt(app, id, ago(days)); return v && v !== "now" ? v.text : v; };
    expect(await text(6)).toBe("第一版：上限三百元");
    expect(await text(2)).toBe("第二版：上限五百元");
    expect(await text(-1)).toBe("now");
    // Before the first one kept: what it said then is not known.
    expect(await text(12)).toBeNull();
    expect(await textOf(app, id)).toBe("第三版：上限八百元");
  });

  it("没改正文不留，聊天和代码不留", async () => {
    const id = await doc("只有一版", "same");
    await doc("只有一版", "same");
    expect(await rows(id)).toEqual([]);
    const chat = (await appendToSource(app, { spaceId: "proj", kind: "chat", uri: "chat/a", title: "群", lines: ["第一句"] })).id;
    await appendToSource(app, { spaceId: "proj", kind: "chat", uri: "chat/a", title: "群", lines: ["第二句"] });
    const code = (await upsertSource(app, { spaceId: "proj", kind: "code", uri: "a.ts", title: "a.ts", text: "export const a = 1;" })).id;
    await upsertSource(app, { spaceId: "proj", kind: "code", uri: "a.ts", title: "a.ts", text: "export const a = 2;" });
    expect([...await rows(chat), ...await rows(code)]).toEqual([]);
    expect(await versionAt(app, chat, ago(3))).toBe("now");
  });

  it("设成 0 就不留；到期的清掉，设成一直留就不清", async () => {
    app.config.materials.versions.days = 0;
    const off = await doc("改前", "off");
    await doc("改后", "off");
    expect(await rows(off)).toEqual([]);
    app.config.materials.versions.days = 30;
    const id = await doc("很久以前", "old");
    await doc("现在", "old");
    await run(app.db, "update source_versions set valid_to = ? where source_id = ?", ago(40), id);
    const file = join(app.home, versionFile((await rows(id))[0].hash));
    app.config.materials.versions.days = null;
    expect(await pruneVersions(app)).toBe(0);
    expect(existsSync(file)).toBe(true);
    app.config.materials.versions.days = 30;
    expect(await pruneVersions(app)).toBe(1);
    expect(await rows(id)).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it("两份材料有过同样的文字时只存一份，删掉一份不影响另一份", async () => {
    const a = await doc("一样的文字", "twin/a"), b = await doc("一样的文字", "twin/b");
    await doc("甲改了", "twin/a");
    await doc("乙改了", "twin/b");
    const file = join(app.home, versionFile((await rows(a))[0].hash));
    await deleteSource(app, a);
    expect(await rows(a)).toEqual([]);
    for (let h = 0; h < 16; h++) await pruneVersions(app, Date.now() + h * 3600_000);
    expect(existsSync(file)).toBe(true);
    expect((await versionUsage(app)).count).toBeGreaterThan(0);
    await deleteSource(app, b);
    // Nothing names it any more: gone within the day.
    for (let h = 0; h < 16; h++) await pruneVersions(app, Date.now() + h * 3600_000);
    expect(existsSync(file)).toBe(false);
  });

  it("彻底删除时旧版和文件一起走，撤回时一起回来", async () => {
    const id = await doc("暗号是青石板七号", "secret", mine);
    await doc("暗号已经换掉了", "secret", mine);
    const { hash } = (await rows(id))[0], file = join(app.home, versionFile(hash));
    const first = await confirm(app, "mei", { scope: { kind: "sources", sources: [{ id }] } });
    await goOn(app);
    expect(await rows(id)).toEqual([]);
    expect(existsSync(file)).toBe(false);
    await undo(app, "mei", first.id);
    expect((await rows(id)).map((r) => r.hash)).toEqual([hash]);
    expect(existsSync(file)).toBe(true);
    const second = await confirm(app, "mei", { scope: { kind: "sources", sources: [{ id }] } });
    await eraseNow(app, "mei", second.id);
    await goOn(app);
    expect(existsSync(file)).toBe(false);
    expect(await one(app.db, "select 1 from erasure_held where erasure_id = ?", second.id)).toBeUndefined();
  });

  it("过了保留期的检索记录按天归档；删掉的内容在归档里也找不到", async () => {
    await capture(app, "mei", "oc_wang", [message("oc_wang", "m1", "这次的口令改成了乌木长颈鹿十二号，周五之前别说出去", wang), message("oc_wang", "m2", "好的", mei)]);
    const chat = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_wang'"))!.id;
    await run(app.db, "update sources set captured_at = ? where id = ?", ago(60), chat);
    const add = (id: string, days: number, query: string) => run(app.db, "insert into search_log(id, at, run_id, user_id, purpose, query, query_hash, spaces, results) values(?,?,'r1','mei','answer',?,'h',1,'[]')", id, ago(days), query);
    await add("q1", 40, "口令改成了乌木长颈鹿十二号，周五之前别说出去");
    await add("q2", 40, "报销上限");
    await add("q3", 35, "报销要几天");
    await add("q4", 3, "最近的一次");
    expect(await pruneSearchLog(app, Date.now() + 60 * 86400_000)).toBe(3);
    expect((await all<{ id: string }>(app.db, "select id from search_log")).map((r) => r.id)).toEqual(["q4"]);
    expect(archivedDays(app)).toEqual([ago(40).slice(0, 10), ago(35).slice(0, 10)]);
    const ids = () => archivedDays(app).flatMap((d) => archivedLines(app, d).map((l) => JSON.parse(l).id as string)).sort();
    expect(ids()).toEqual(["q1", "q2", "q3"]);
    const e = await confirm(app, "mei", { scope: { kind: "sources", sources: [{ id: chat }] } });
    await goOn(app);
    expect(ids()).toEqual(["q2", "q3"]);
    await undo(app, "mei", e.id);
    expect(ids()).toEqual(["q1", "q2", "q3"]);
    app.config.materials.versions.days = 37;
    expect(pruneSearchArchive(app)).toBe(1);
    expect(ids()).toEqual(["q3"]);
    expect(readdirSync(join(app.home, "search-archive")).every((n) => n.endsWith(".jsonl.gz"))).toBe(true);
  });
});
