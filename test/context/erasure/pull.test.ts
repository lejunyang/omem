import { execFileSync } from "node:child_process";
import { createWriteStream, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { all, one } from "../../../src/core/db.ts";
import { confirm, goOn } from "../../../src/context/erasure/service.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { cleanupFetched, mergeLibrary, snapshotStream, type Fetched } from "../../../src/kernel/peers/pull.ts";
import { sqliteOnly, testApp } from "../../helpers.ts";
import { capture, mei, member, message, tablesWith, textOf, wang } from "./fixture.ts";

const apps: App[] = [];
const open = () => { const app = testApp(); apps.push(app); return app; };
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

async function snapshot(app: App): Promise<Fetched> {
  const dir = mkdtempSync(join(tmpdir(), "omem-snap-test-"));
  const archive = join(dir, "snapshot.tar");
  await pipeline(await snapshotStream(app), createWriteStream(archive));
  execFileSync("tar", ["-xf", "snapshot.tar"], { cwd: dir });
  rmSync(archive);
  return { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: readdirSync(join(dir, "files")) };
}
const pull = async (to: App, from: App) => { const copy = await snapshot(from); try { mergeLibrary(to, copy); } finally { cleanupFetched(copy.dbDir); } };
const sourceId = (app: App, uri: string) => one<{ id: string }>(app.db, "select id from sources where uri = ?", uri)?.id;

describe.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("从别的设备拉取不把删掉的收回来", () => {
  it("整个会话、一篇文档、单条消息，对方那边后来又有更新也一样", async () => {
    const here = open(), there = open();
    member(there, "mei", "小梅");
    const first = [message("oc_a", "a1", "周三把合同签掉，先别告诉别人", wang), message("oc_a", "a2", "知道了", mei)];
    const second = [message("oc_b", "b1", "午饭吃什么", wang), message("oc_b", "b2", "体检结果出来了，有一项要复查", wang), message("oc_b", "b3", "那中午聊", mei)];
    capture(there, "mei", "oc_a", first);
    capture(there, "mei", "oc_b", second);
    const doc = { spaceId: "personal-mei", kind: "doc" as const, uri: "https://tenant.larkoffice.com/docx/pay", title: "奖金分配", meta: { documentId: "pay", capturedBy: "mei" } };
    upsertSource(there, { ...doc, text: "奖金按项目分，名单在后面" });
    await pull(here, there);
    const chat = sourceId(here, "lark:oc_b")!;
    expect(textOf(here, chat)).toContain("有一项要复查");

    confirm(here, "mei", { scope: { kind: "chat", source: sourceId(here, "lark:oc_a")! }, now: true });
    confirm(here, "mei", { scope: { kind: "sources", sources: [{ id: sourceId(here, doc.uri)! }] }, now: true });
    confirm(here, "mei", { scope: { kind: "messages", source: chat, messages: ["om_b2"] }, now: true });
    await goOn(here);
    // They go on over there.
    capture(there, "mei", "oc_a", [message("oc_a", "a3", "合同已经签掉了", wang)]);
    capture(there, "mei", "oc_b", [message("oc_b", "b4", "吃面吧", wang)]);
    upsertSource(there, { ...doc, text: "奖金按项目分，名单在后面，周五发" });
    await pull(here, there);
    for (const word of ["合同", "奖金", "复查"]) expect(tablesWith(here, word), word).toEqual([]);
    const lines = textOf(here, chat).split("\n");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe("这条内容已删除 (om_b2)");
    expect(lines[3]).toContain("吃面吧");
  });

  it("反悔要用的原样不出这台设备", async () => {
    const here = open(), there = open();
    member(there, "mei", "小梅");
    capture(there, "mei", "oc_a", [message("oc_a", "a1", "周三把合同签掉，先别告诉别人", wang)]);
    confirm(there, "mei", { scope: { kind: "chat", source: sourceId(there, "lark:oc_a")! } });
    await goOn(there);
    expect(all(there.db, "select 1 from erasure_held").length).toBeGreaterThan(0);
    await pull(here, there);
    expect(tablesWith(here, "合同")).toEqual([]);
    const copy = await snapshot(there);
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(join(copy.dbDir, "omem.db"));
      try { expect(["erasures", "erasure_items", "erasure_held", "erasure_prints", "capture_blocks"].map((t) => db.prepare(`select count(*) n from ${t}`).get())).toEqual(Array(5).fill({ n: 0 })); } finally { db.close(); }
    } finally { cleanupFetched(copy.dbDir); }
  });
});
