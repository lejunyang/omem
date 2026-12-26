import { seqMap } from "../../../src/core/seq.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { upsertItem } from "../../../src/context/items/store.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { changeRange } from "../../../src/context/shared/range.ts";
import { setAttention } from "../../../src/context/sources/intake/attention.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { one } from "../../../src/core/db.ts";
import { addPeer, invite } from "../../../src/kernel/peers/peers.ts";
import { readManifest } from "../../../src/kernel/peers/pull-repos.ts";
import { cleanupFetched, fetchPeer, mergeLibrary } from "../../../src/kernel/peers/pull.ts";
import { boot } from "../../../src/main.ts";
import { readyHome, sqliteOnly } from "../../helpers.ts";

const pullIt = it.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"));

describe("“仅私下”跟着自己的设备走", async () => {
  const home = async (id: string) => {
    const dir = mkdtempSync(join(tmpdir(), `omem-range-${id}-`));
    writeFileSync(join(dir, "config.json"), JSON.stringify({ node: { id } }));
    return boot(await readyHome(dir), { port: 0, quiet: true, background: false });
  };
  const a = await home("server"), b = await home("laptop");
  afterAll(async () => { await b.server.close(); await a.server.close(); });
  const A = a.app, B = b.app;
  A.config.token = "owner-server";
  const chat = (await upsertSource(A, { spaceId: "personal", kind: "chat", uri: "lark:oc_dm1", title: "单聊", text: "第一行" })).id;
  const memory = (await remember(A, { spaceId: "personal", kind: "fact", content: "预算是三万", sourceRefs: [`src:${chat}#L1`] })).id;
  const item = (await upsertItem(A, undefined, { spaceId: "personal", title: "报预算", sourceRefs: [`src:${chat}#L1`] })).id;
  await addPeer(B, (await invite(A, { userId: "owner", url: A.baseUrl! })).code);

  let since: string | undefined;
  const pull = async () => {
    const fetched = await fetchPeer(B, "server", { selection: { parts: [], strip: true, ...(since ? { since } : {}) } });
    try {
      await mergeLibrary(B, fetched);
      since = readManifest(fetched.dbDir)!.takenAt!;
    } finally { cleanupFetched(fetched); }
    await new Promise(r => setTimeout(r, 20));
  };
  const here = () => seqMap([["sources", chat], ["memories", memory], ["items", item]] as const, async ([table, id]) => (await one<{ v: string }>(B.db, `select visibility v from ${table} where id = ?`, id))!.v);

  pullIt("这份材料别的都没变，只改了档位，增量拉取也带过来", async () => {
    await pull();
    expect(await here()).toEqual(["space", "space", "space"]);
    await changeRange(A, "owner", "source", chat, "private");
    await pull();
    expect(await here()).toEqual(["private", "private", "private"]);
  }, 120_000);

  pullIt("两边都改过时，后改的算数", async () => {
    await changeRange(A, "owner", "source", chat, "private");
    await new Promise(r => setTimeout(r, 20));
    await changeRange(B, "owner", "source", chat, "mine");
    // 对方这一行后来又有别的更新，也不把档位带回去。
    await upsertSource(A, { spaceId: "personal", kind: "chat", uri: "lark:oc_dm1", title: "单聊", text: "第一行\n第二行" });
    await pull();
    expect(await one(B.db, "select text t from sources where id = ?", chat)).toEqual({ t: "第一行\n第二行" });
    expect(await here()).toEqual(["space", "space", "space"]);
  }, 120_000);

  pullIt("只标了“不进检索”，增量拉取也带过来；两边都标过时，后标的算数", async () => {
    const level = async () => (await one<{ a: string | null }>(B.db, "select attention a from sources where id = ?", chat))!.a;
    await pull();
    expect(await level()).toBeNull();
    await setAttention(A, [chat], "ignore", "owner");
    await pull();
    expect(await level()).toBe("ignore");
    await new Promise(r => setTimeout(r, 20));
    await setAttention(B, [chat], "reference", "owner");
    await upsertSource(A, { spaceId: "personal", kind: "chat", uri: "lark:oc_dm1", title: "单聊", text: "第一行\n第二行\n第三行" });
    await pull();
    expect(await one(B.db, "select text t from sources where id = ?", chat)).toEqual({ t: "第一行\n第二行\n第三行" });
    expect(await level()).toBe("reference");
  }, 120_000);
});
