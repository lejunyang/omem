import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { App } from "../../../../src/core/app.ts";
import { exec, one } from "../../../../src/core/db.ts";
import { git } from "../../../../src/core/git.ts";
import { createSpace, getSpace } from "../../../../src/core/spaces.ts";
import { confirm, goOn, undo } from "../../../../src/context/erasure/service.ts";
import { deleteSource, getSource, sourceText, upsertSource } from "../../../../src/context/sources/store.ts";
import { workBase, writeWorkFile } from "../../../../src/context/sources/work.ts";
import { wikiDocument, wikiRecords } from "../../../../src/context/wiki/records/catalog.ts";
import { definitionBinding } from "../../../../src/context/wiki/records/files.ts";
import { migrateDefinitions } from "../../../../src/context/wiki/records/migrate.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { cleanupFetched, mergeLibrary, overwriteLocal, PULL_PARTS } from "../../../../src/kernel/peers/pull.ts";
import { enableDefinitions, sqliteOnly } from "../../../helpers.ts";
import { sqliteBefore } from "../../../context/search/rows/old-tables.ts";
import { encryptedFixture } from "../secure/fixture.ts";
import { pair, snapshot } from "./fixtures.ts";

const path = "数据/口径/结算/到账日期.md", uri = "work/" + path, rel = "shop/definitions/结算/到账日期.md";
const intro = "# 到账日期\n\n系统：结算\n种类：表\n完整表名：payments.transfers\n\n## 是什么\n\n结算后的银行到账日。";
const usage = "\n\n## 适用场景\n\n查一笔款哪天到账。", asks = "\n\n## 常见问法\n\n款是哪天到的？";
const file = (app: App, suffix = "") => join(app.libraryDir, rel.replace(/\.md$/, suffix + ".md"));
const read = (app: App, suffix?: string) => readFileSync(file(app, suffix), "utf8");
const write = async (app: App, text: string) =>
  writeWorkFile(app, { spaceId: "shop", path, text, mode: "replace", base: await workBase(app, "shop", path), readers: ["owner"] });
async function open(app: App) {
  const [row] = (await wikiRecords(app, "owner", "shop")).filter(r => r.kind === "definitions");
  return wikiDocument(app, "owner", "shop", "definitions", row.slug.slice(-13));
}
const check = (app: App) => migrateDefinitions(app, { user: "owner", space: "shop" });
/** 彻底删除，不留撤回的时间。 */
const erase = async (app: App, id: string) => {
  await confirm(app, "owner", { scope: { kind: "sources", sources: [{ id }] }, reason: "写错了", now: true });
  await goOn(app);
};
const inOrder = { ready: 1, changed: 0, issues: [] };
/** 两台设备谁改得晚由时钟说了算，不靠执行快慢。 */
const later = () => void vi.setSystemTime(Date.now() + 60_000);

describe.skipIf(sqliteOnly("设备拉取使用 SQLite 快照"))("拉取和恢复数据口径", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  let local: App, remote: App;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    ({ local, remote } = await pair());
    for (const app of [local, remote]) await enableDefinitions(app, "shop");
  });
  afterEach(async () => {
    vi.useRealTimers();
    for (const app of [local, remote]) app.db.close();
    await new Promise<void>(r => setImmediate(r));
  });
  async function pull(encrypted = false) {
    later();
    const copy = encrypted ? await encryptedFixture(local, remote) : await snapshot(remote), log: string[] = [];
    try { return { report: await mergeLibrary(local, copy, { log: s => log.push(s) }), log }; }
    finally { cleanupFetched(copy); }
  }

  it("拉过来能打开，依据换成这边的编号，对方接着改或删掉也跟着走，本机没同步的手改不动", async () => {
    const input = { spaceId: "shop", kind: "doc" as const, uri: "receipts", title: "银行回单", text: "到账以回单为准" };
    const mine = await upsertSource(local, input), theirs = await upsertSource(remote, input);
    // 不能公开的原件在正文里保留编号，拉取时文件和索引要换成同一个。
    await setVisibility(remote, theirs.id, "restricted");
    const text = (receipt: string) => `${intro}\n\n## 依据\n\n[回单](src:${receipt}#L1)`;
    const { id } = await upsertSource(remote, { spaceId: "shop", kind: "work", uri, title: "到账日期", text: text(theirs.id) });
    await migrateDefinitions(remote, { user: "owner", space: "shop", apply: (await check(remote)).revision });
    expect(read(remote)).toBe(text(theirs.id));
    await pull();
    expect(await open(local)).toMatchObject({ id, body: text(mine.id), editable: true });
    expect(await sourceText(local, id)).toBe(text(mine.id));

    later();
    await write(remote, text(theirs.id) + asks);
    await pull();
    expect(await open(local)).toMatchObject({ body: text(mine.id) + asks, editable: true });
    expect(await check(local)).toMatchObject(inOrder);

    writeFileSync(file(local), text(mine.id) + asks + "手改");
    const { log } = await pull();
    expect(read(local)).toBe(text(mine.id) + asks + "手改");
    expect((await check(local)).issues).toEqual([{ path, reason: "changed" }]);
    expect(log.join("\n")).toContain("omem wiki definitions shop");

    writeFileSync(file(local), text(mine.id) + asks);
    await write(local, text(mine.id) + usage);
    const edited = read(local);
    expect(edited).toContain(usage);
    later();
    await deleteSource(remote, id);
    await pull();
    expect(existsSync(file(local))).toBe(false);
    expect(read(local, ".local")).toBe(edited);
    expect(await definitionBinding(local, id)).toBeNull();
    await write(local, intro + usage);
    expect(await open(local)).toMatchObject({ body: intro + usage, editable: true });
  });

  it("两台都改过，用较新的一版，另一份放在旁边", async () => {
    const mine = await write(local, intro + usage);
    later();
    await write(remote, intro + asks);
    const { report, log } = await pull(true);
    expect(await open(local)).toMatchObject({ id: mine.id, body: intro + asks, editable: true });
    expect(read(local, ".local")).toBe(intro + usage);
    expect(existsSync(file(local, ".remote"))).toBe(false);
    expect(report.wiki?.conflicts).toEqual([]);
    expect(log.join("\n")).toContain("到账日期.local.md");
    // 改在不同小节，Git 能合到一起。合出来的那份没人核对过，也放在旁边。
    later();
    await write(remote, intro + asks + "\n\n钱什么时候到？");
    later();
    const changed = intro.replace("银行到账日", "入账日") + asks;
    await write(local, changed);
    await pull();
    expect(await open(local)).toMatchObject({ body: changed, editable: true });
    expect(read(local, ".remote")).toBe(changed + "\n\n钱什么时候到？");
    expect(await check(local)).toMatchObject(inOrder);
  });

  it("对方的程序还没有归属表，拉过来、整份恢复以后都能打开、能改，仓库换了位置也对得上，删掉的不回来", async () => {
    const root = mkdtempSync(join(tmpdir(), "omem-definition-repo-"));
    writeFileSync(join(root, "settle.sql"), "select 1");
    for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "取数脚本"]]) git(root, args);
    await createSpace(remote, { id: "jobs", name: "取数脚本", kind: "repo", rootPath: root });
    const text = (dir: string) => `${intro}\n\n取数脚本在 ${join(dir, "settle.sql")}`;
    const { id } = await write(remote, text(root)), dropped = "退款状态";
    const other = await writeWorkFile(remote, { spaceId: "shop", path: `数据/口径/结算/${dropped}.md`, text: intro.replace("到账日期", dropped).replace("transfers", "refunds"), readers: ["owner"] });
    await exec(remote.db, [...sqliteBefore, "drop table definition_files", "pragma user_version = 344"].join(";\n"));
    await pull();
    await erase(local, other.id);
    expect(await check(local)).toMatchObject(inOrder);
    const copy = await encryptedFixture(local, remote, { parts: [...PULL_PARTS] }), home = local.home;
    local.db.close();
    try { await overwriteLocal(home, copy); } finally { cleanupFetched(copy); }
    local = await App.open(home);
    const dir = (await getSpace(local, "jobs")).rootPath!;
    expect(dir).not.toBe(root);
    expect(await definitionBinding(local, id)).toMatchObject({ space: "shop", uri });
    expect(await open(local)).toMatchObject({ id, body: text(dir), editable: true });
    await write(local, text(dir) + asks);
    expect(read(local)).toBe(text(dir) + asks);
    // 本机彻底删掉的那份，对方还留着，也不跟着恢复回来。
    expect(existsSync(join(local.libraryDir, `shop/definitions/结算/${dropped}.md`))).toBe(false);
  });

  it("知识库没带过来时从索引写出文件，这边彻底删掉以后对方再传来也不带回正文", async () => {
    const { id } = await write(remote, intro);
    const copy = await encryptedFixture(local, remote, { parts: ["files"], strip: true });
    try { await mergeLibrary(local, copy); } finally { cleanupFetched(copy); }
    expect(read(local)).toBe(intro);
    expect(await open(local)).toMatchObject({ id, body: intro, editable: true });

    await erase(local, id);
    expect(existsSync(file(local))).toBe(false);
    later();
    await write(remote, intro + asks);
    await pull(true);
    await goOn(local);
    expect(existsSync(file(local))).toBe(false);
    expect(await one(local.db, "select 1 from definition_files where source_id=?", id)).toBeUndefined();
  });

  it("对方彻底删掉时，本机没同步的手改一起收起来，不拦住拉取，对方反悔以后两边都原样回来", async () => {
    const { id } = await write(remote, intro), edited = intro + "\n\n手改";
    await pull();
    writeFileSync(file(local), edited);
    const gone = await confirm(remote, "owner", { scope: { kind: "sources", sources: [{ id }] }, reason: "写错了" });
    await goOn(remote);
    await pull();
    expect((await getSource(local, id)).deletedAt).toBeTruthy();
    expect(existsSync(file(local))).toBe(false);

    later();
    await undo(remote, "owner", gone.id);
    expect(await open(remote)).toMatchObject({ id, body: intro, editable: true });
    const { log } = await pull();
    expect(read(local)).toBe(edited);
    expect((await check(local)).issues).toEqual([{ path, reason: "changed" }]);
    expect(log.join("\n")).toContain("omem wiki definitions shop");
  });
});
