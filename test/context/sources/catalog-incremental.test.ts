import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordWikiNodes, type WikiNode } from "../../../src/adapters/channels/lark/docs/lark-wiki.ts";
import { all, run, stmt, tx } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { moveSource } from "../../../src/context/sources/intake/archive.ts";
import { nearestLevel, nodeLevels, setAttention, setNodeLevel, type Level, type SetBy } from "../../../src/context/sources/intake/attention.ts";
import { buildCatalog, catalog, catalogStats, chainOf, wikiNodesChanged, type Catalog } from "../../../src/context/sources/catalog.ts";
import { appendToSource, deleteSource, upsertSource } from "../../../src/context/sources/store.ts";
import { testApp } from "../../helpers.ts";

// Minutes of synchronous work in one file: the loop is let go between tests, or the runner takes the worker for lost.
afterEach(async () => { vi.useRealTimers(); await new Promise<void>((done) => setImmediate(done)); });

const ORIGIN = "https://tenant.larkoffice.com";
/** The same tenant under another host: greyed nodes take their link from the first page of their knowledge base. */
const ORIGIN_B = "https://tenant.feishu.cn";
const KB = "kb1";
/** A knowledge base the owner is not a member of: no name, titled by its top-most page. */
const KB2 = "kb2";

it("普通空间不读知识库，补未采集节点时保留插入顺序和 64 轮上限", async () => {
  const app = await testApp();
  try {
    for (const id of ["plain", "team"]) await createSpace(app, { id, name: id });
    await upsertSource(app, { spaceId: "plain", kind: "note", uri: "note/one", title: "笔记", text: "示例" });
    const before = catalogStats().wikiReads;
    await buildCatalog(app, "plain");
    expect(catalogStats().wikiReads).toBe(before);
    await tx(app.db, async () => {
      const node = stmt(app.db, "insert into wiki_nodes(token, wiki_space_id, parent_token, title) values(?,?,?,'同名')");
      await node.run("hidden", KB2, null);
      await node.run("base", KB, null);
      await node.run("sibling", KB, "base");
      for (let i = 65; i > 0; i--) await node.run("child" + i, KB, i === 1 ? "base" : "child" + (i - 1));
      await node.run("last", KB, "base");
    });
    await upsertSource(app, { spaceId: "team", kind: "doc", uri: ORIGIN + "/wiki/base", title: "入口", text: "示例" });
    for (let i = 0; i < 2; i++) {
      const cat = await buildCatalog(app, "team");
      expect(cat.children.get("wn:base")).toEqual(["wn:sibling", "wn:child1", "wn:last"]);
      expect(cat.nodes.get("wn:child64")).toMatchObject({ uncaptured: true, url: ORIGIN + "/wiki/child64" });
      expect(cat.nodes.has("wn:child65")).toBe(false);
      expect(cat.nodes.has("wn:hidden")).toBe(false);
    }
    expect(catalogStats().wikiReads).toBe(before + 1);
  } finally { app.db.close(); }
});

/** A small deterministic random source (mulberry32), so a failing seed can be run again. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)];
  return { next, pick, int: (n: number) => Math.floor(next() * n) };
}

/** A tree as plain data: every node, each folder's children in order, and the rows it was built from. */
function plain(cat: Catalog) {
  const byKey = <T>(m: Map<string, T>) => [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    nodes: byKey(cat.nodes).map(([k, n]) => [k, JSON.parse(JSON.stringify(n))]),
    children: byKey(cat.children),
    nodeOf: byKey(cat.nodeOf),
    rows: byKey(cat.rows).map(([k, r]) => [k, JSON.parse(JSON.stringify(r))]),
  };
}

const wn = (token: string, parent: string | undefined, title: string, space = KB): WikiNode =>
  ({ spaceId: space, nodeToken: token, parentNodeToken: parent, title, objToken: `obj_${token}`, objType: "docx", nodeType: "origin", hasChild: false });

describe("the cached tree takes source changes in place, exactly as building it again would", () => {
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    it(`random changes, seed ${seed}`, async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-11-20T10:00:00Z"));
      const r = rng(seed);
      const app = await testApp();
      await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
      await createSpace(app, { id: "side", name: "项目 B", kind: "project" });
      const spaces = ["proj", "side"] as const;
      // A knowledge base: 根目录 → 退款 → pages, some nobody captured.
      await recordWikiNodes(app, [wn("w3", "w2", "退款方案"), wn("w2", "w1", "退款"), wn("w1", undefined, "根目录")], { spaceName: "项目 A 知识库" });
      await recordWikiNodes(app, [wn("w4", "w2", "退款台账"), wn("w2", "w1", "退款"), wn("w1", undefined, "根目录")]);
      await recordWikiNodes(app, [wn("w5", "w1", "周报"), wn("w1", undefined, "根目录")]);
      // A page whose parent could not be read (w9: its copy, if any, sits under 位置还没读取), and a second
      // knowledge base nobody named.
      await recordWikiNodes(app, [wn("w8", "w9", "子页")]);
      await recordWikiNodes(app, [wn("v2", "v1", "排期"), wn("v1", undefined, "项目 B 首页", KB2)].map((n) => ({ ...n, spaceId: KB2 })));
      for (const s of spaces) {
        await setNodeLevel(app, s, "chat:oc_a", "ignore", "owner", { future: true });
        await setNodeLevel(app, s, "dir:src", "reference", "agent", { future: true });
        await setNodeLevel(app, s, "kind:note", "focus", "owner", { future: true });
        await setNodeLevel(app, s, "site:example.com", "reference", "owner", { future: true });
        await setNodeLevel(app, s, `wiki:${KB}`, "reference", "agent", { future: true });
        await setNodeLevel(app, s, "chat:p2p", "focus", "agent", { future: true });
        await setNodeLevel(app, s, "lark-drive", "ignore", "agent", { future: true });
        await setNodeLevel(app, s, "kind:work", "reference", "owner", { future: true });
      }

      const space = () => (r.next() < 0.8 ? "proj" : "side");
      const text = () => `第 ${r.int(1e6)} 行`;
      const chats = ["oc_a", "oc_b", "oc_c", "oc_d"];
      const months = ["2026-07", "2026-08", "2026-09", "2026-10"];
      const ops: (() => unknown)[] = [
        // Chats: the current archive and monthly ones, types and names that vary.
        async () => {
          const chatId = r.pick(chats);
          const month = r.next() < 0.5 ? r.pick(months) : null;
          const mode = r.pick(["group", "group", "group", "p2p", "topic", ""]);
          const title = r.pick([chatId, "退款群", "值班群", `退款群（${month ?? "2026-10"} 历史）`, ""]);
          await upsertSource(app, { spaceId: space(), kind: "chat", uri: `lark:${chatId}${month ? `@${month}` : ""}`, title: title || chatId, text: text(), meta: { chatId, ...(mode ? { chatMode: mode } : {}), ...(month ? { month } : {}) } });
        },
        async () => {
          const chatId = r.pick(chats);
          await appendToSource(app, { spaceId: "proj", kind: "chat", uri: `lark:${chatId}`, title: r.pick(["退款群", chatId]), lines: [text()], meta: { chatId, chatMode: "group" } });
        },
        async () => {
          const chatId = r.pick([...chats, "oc_lonely"]);
          await upsertSource(app, { spaceId: space(), kind: "image", uri: `lark:${chatId}/img_${r.int(4)}.png`, title: "截图", text: text() });
        },
        () => upsertSource(app, { spaceId: space(), kind: "chat", uri: `lark:loose_${r.int(2)}`, title: "没有会话号的聊天", text: text() }),
        // Code and documents with a path.
        async () => {
          const path = `${r.pick(["src", "src/a", "src/a/deep", "lib", "src/b"])}/${r.pick(["index", "util", "api", "x"])}.ts`;
          await upsertSource(app, { spaceId: "proj", kind: "code", uri: r.next() < 0.1 ? "README.md" : path, title: path, text: text() });
        },
        () => upsertSource(app, { spaceId: space(), kind: "doc", uri: `docs/${r.pick(["guide", "api"])}/${r.pick(["a", "b", "c"])}.md`, title: r.pick(["指南", "接口"]), text: text() }),
        // Feishu docs: in a knowledge base (folders and pages, pages nobody recorded, under two hosts, a
        // second copy by its /docx/ link), in drive, linked from another.
        async () => {
          const token = r.pick(["w1", "w2", "w3", "w4", "w5", "w6", "w8", "w8", "w9", "w9", "g1", "g2", "v1", "v2", "v3", "x1"]);
          const host = r.next() < 0.7 ? ORIGIN : ORIGIN_B;
          const url = r.next() < 0.25 ? `${host}/docx/obj_${token}` : `${host}/wiki/${token}`;
          // w9 is never recorded: without the knowledge base from its copy it sits under 位置还没读取.
          const ws = r.next() < (token === "w9" ? 0.2 : 0.7) ? (/^[vx]/.test(token) ? KB2 : KB) : undefined;
          await upsertSource(app, { spaceId: space(), kind: "doc", uri: url, title: r.pick(["退款方案", "台账", "周报", "退款"]), text: text(), meta: { via: "lark-cli", url, wikiNodeToken: token, ...(ws ? { wikiSpaceId: ws } : {}) } });
        },
        async () => {
          const d = r.int(4);
          const parent = r.next() < 0.5 ? (r.next() < 0.5 ? `${ORIGIN}/docx/d${r.int(4)}` : `${ORIGIN}/wiki/w3`) : undefined;
          await upsertSource(app, { spaceId: space(), kind: "doc", uri: `${ORIGIN}/docx/d${d}`, title: r.pick(["接口说明", "周会纪要", "排期"]), text: text(), meta: { via: "lark-cli", url: `${ORIGIN}/docx/d${d}`, ...(parent ? { parentUrl: parent } : {}) } });
        },
        // Docs linked from two docs of the same title: their folders are equal neighbours.
        async () => {
          const d = 10 + r.int(6);
          await upsertSource(app, { spaceId: "proj", kind: "doc", uri: `${ORIGIN}/docx/d${d}`, title: `附件 ${d}`, text: text(), meta: { via: "lark-cli", url: `${ORIGIN}/docx/d${d}`, parentUrl: `${ORIGIN}/docx/p${r.int(2)}` } });
        },
        async () => {
          const p = r.int(2);
          await upsertSource(app, { spaceId: "proj", kind: "doc", uri: `${ORIGIN}/docx/p${p}`, title: "方案", text: text(), meta: { via: "lark-cli", url: `${ORIGIN}/docx/p${p}` } });
        },
        // Docs with no path (equal titles sit side by side), web pages, meetings and the rest.
        () => upsertSource(app, { spaceId: space(), kind: "doc", uri: `loose-${r.int(5)}`, title: r.pick(["说明", "笔记", "说明"]), text: text() }),
        async () => {
          const host = r.pick(["example.com", "docs.example.org", "example.com"]);
          const path = r.pick(["/blog/refund", "/blog/plan", "/about", "/help/a/b", ""]);
          await upsertSource(app, { spaceId: space(), kind: "web", uri: `https://${host}${path}`, title: `网页 ${path}`, text: text(), meta: { url: `https://${host}${path}` } });
        },
        () => upsertSource(app, { spaceId: space(), kind: r.pick(["event", "meeting"]), uri: `lark:minutes:m${r.int(5)}`, title: "周会", text: text(), meta: r.next() < 0.8 ? { date: `${r.pick(months)}-1${r.int(9)}` } : {} }),
        () => upsertSource(app, { spaceId: space(), kind: "note", uri: `note/n${r.int(6)}`, title: r.pick(["想法", "待办"]), text: text(), meta: r.next() < 0.5 ? { date: `${r.pick(months)}-03` } : {} }),
        () => upsertSource(app, { spaceId: "proj", kind: "work", uri: r.pick(["work/数据/口径/订单表.md", "work/数据/查数/退款.md", "work/关注/退款群/做法.md", "work/草稿.md", "work/周报.md"]), title: r.pick(["订单表", "", "做法"]), text: text() }),
        // Gone, moved to another space, levels set by hand and by agents.
        async () => {
          const ids = await all<{ id: string }>(app.db, "select id from sources where deleted_at is null order by id");
          if (ids.length) await deleteSource(app, r.pick(ids).id);
        },
        async () => {
          const ids = await all<{ id: string; space_id: string }>(app.db, "select id, space_id from sources where deleted_at is null and kind not in ('code','work') order by id");
          if (!ids.length) return;
          const s = r.pick(ids);
          try {
            await moveSource(app, s.id, s.space_id === "proj" ? "side" : "proj", "测试");
          } catch {}
        },
        async () => {
          const ids = await all<{ id: string }>(app.db, "select id from sources where deleted_at is null order by id");
          if (ids.length) await setAttention(app, [r.pick(ids).id], r.pick(["focus", "reference", "ignore", null] as (Level | null)[]), r.pick(["owner", "agent"] as SetBy[]));
        },
        async () => {
          const s = space();
          const keys = [...(await catalog(app, s)).nodes.keys()].sort();
          if (keys.length) await setNodeLevel(app, s, r.pick(keys), r.pick(["focus", "reference", "ignore", null] as (Level | null)[]), r.pick(["owner", "agent"] as SetBy[]));
        },
        // The knowledge bases change under the trees: titles, new pages nobody has a copy of, moves, a
        // folder that cannot be read, a name learned. Only trees showing what changed are dropped.
        () => recordWikiNodes(app, [wn("w5", "w1", r.pick(["周报", "周报（新）"])), wn("w1", undefined, "根目录")]),
        () => recordWikiNodes(app, [wn("w2", "w1", r.pick(["退款", "退款（旧）"])), wn("w1", undefined, "根目录")]),
        // Pages nobody has a copy of, some with equal titles, some recorded before what they hang under.
        async () => {
          const t = `g${r.int(5)}`;
          await recordWikiNodes(app, [wn(t, r.pick(["w1", "w2", "w4", "w9", "g0", "g1", undefined]), r.pick(["页面", "附录"]))]);
        },
        // A node of the second knowledge base under a folder of the first: the trees must not mix them up.
        () => recordWikiNodes(app, [wn("x1", r.pick(["w2", "w9", "v1"]), "跨库页面", KB2)]),
        () => recordWikiNodes(app, [wn("w4", r.pick(["w2", "w1"]), "退款台账")]),
        () => recordWikiNodes(app, [wn("w8", "w9", r.pick(["子页", "子页（新）"]))], r.next() < 0.5 ? { error: "无权限" } : {}),
        async () => {
          const t = r.pick(["v2", "v3"]);
          await recordWikiNodes(app, [wn(t, r.pick(["v1", "v2"]) === t ? "v1" : r.pick(["v1", "v2"]), r.pick(["排期", "需求"]), KB2), wn("v1", undefined, r.pick(["项目 B 首页", "首页"]), KB2)], { spaceName: r.next() < 0.15 ? r.pick(["项目 B 知识库", "项目 A 知识库"]) : "" });
        },
      ];

      const before = catalogStats();
      for (let step = 0; step < 200; step++) {
        await r.pick(ops)();
        await vi.advanceTimersByTimeAsync(3500);
        const kept = new Map(await seqMap(spaces, async (s) => [s, await catalog(app, s)]));
        // The trees to compare with read the knowledge-base nodes from the table, not the nodes kept in memory.
        wikiNodesChanged(app);
        for (const s of spaces) {
          const cached = kept.get(s)!;
          const fresh = await buildCatalog(app, s);
          expect(plain(cached), `seed ${seed} step ${step} space ${s}`).toEqual(plain(fresh));
          // Every source carries the folder level nearest above it, as a whole pass would write it.
          const levels = new Map((await nodeLevels(app, s)).map((l) => [l.key, l]));
          const want = [...fresh.rows.keys()].sort().map((id) => {
            const l = nearestLevel(fresh, levels, id);
            return [id, l?.level ?? null, l?.by ?? null, chainOf(fresh, id).join(" / ")];
          });
          const have = (await all<{ id: string; node_level: string | null; node_level_by: string | null }>(app.db, "select id, node_level, node_level_by from sources where space_id = ? and deleted_at is null order by id", s))
            .map((x) => [x.id, x.node_level, x.node_level_by, chainOf(fresh, x.id).join(" / ")]);
          expect(have, `levels: seed ${seed} step ${step} space ${s}`).toEqual(want);
        }
      }
      // Most changes were taken in place: the test is about that path, not about building again.
      const after = catalogStats();
      const patched = after.patched + after.same - before.patched - before.same;
      const dropped = Object.values(after.dropped).reduce((a, b) => a + b, 0) - Object.values(before.dropped).reduce((a, b) => a + b, 0);
      expect(patched).toBeGreaterThan(dropped);
      expect(patched).toBeGreaterThan(40);
    }, 120_000);
  }
});

describe("source changes that do not need the whole tree", () => {
  it("equal neighbours keep the order they were made in: a change that would reorder them builds the tree again", async () => {
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    const doc = async (name: string, parent?: string) => (await upsertSource(app, { spaceId: "proj", kind: "doc", uri: `${ORIGIN}/docx/${name}`, title: name.startsWith("p") ? "方案" : `附件 ${name}`, text: "x", meta: { via: "lark-cli", url: `${ORIGIN}/docx/${name}`, ...(parent ? { parentUrl: `${ORIGIN}/docx/${parent}` } : {}) } })).id;
    await doc("p0");
    await doc("p1");
    await doc("d11", "p1");
    await doc("d13", "p0");
    // Both folders are titled 由《方案》链接; the one made first (by d11, first by address) comes first.
    const order = async () => (await catalog(app, "proj")).children.get("lark-drive")!.filter((k) => k.startsWith("from:"));
    const first = await order();
    // d10 comes before d11: the folder it lands in is made first now.
    const d10 = await doc("d10", "p0");
    expect(plain(await catalog(app, "proj"))).toEqual(plain(await buildCatalog(app, "proj")));
    expect(await order()).toEqual([...first].reverse());
    // Gone again: the folders go back to how they were.
    await deleteSource(app, d10);
    expect(plain(await catalog(app, "proj"))).toEqual(plain(await buildCatalog(app, "proj")));
    expect(await order()).toEqual(first);
  });

  it("new lines in a chat and a new month are patched in: no tree is built and the month gets the chat's level", async () => {
    vi.useFakeTimers();
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    const chat = { spaceId: "proj", kind: "chat" as const, uri: "lark:oc_n", title: "通知群", text: "第一行", meta: { chatId: "oc_n", chatMode: "group" } };
    for (let i = 0; i < 50; i++) await upsertSource(app, { spaceId: "proj", kind: "code", uri: `src/m${i % 5}/f${i}.ts`, title: `f${i}`, text: "x" });
    await upsertSource(app, chat);
    await setNodeLevel(app, "proj", "chat:oc_n", "ignore", "owner");
    const cat = await catalog(app, "proj");
    const builds = catalogStats().builds;
    for (let i = 0; i < 20; i++) await upsertSource(app, { ...chat, text: `第一行\n新的一行 ${i}` });
    const month = (await upsertSource(app, { ...chat, uri: "lark:oc_n@2026-08", title: "通知群（2026-08 历史）", text: "更早的", meta: { ...chat.meta, month: "2026-08" } })).id;
    await vi.advanceTimersByTimeAsync(4000);
    expect(await catalog(app, "proj")).toBe(cat);
    expect(catalogStats().builds).toBe(builds);
    expect(chainOf(cat, month)).toEqual(["chat:group", "chat:oc_n", `src:${month}`]);
    expect(await all(app.db, "select node_level from sources where id = ?", month)).toEqual([{ node_level: "ignore" }]);
    expect(plain(cat)).toEqual(plain(await buildCatalog(app, "proj")));
  });

  it("a tree that is still right is kept after ten minutes; a change nobody announced builds it again, an hour does anyway", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-20T10:00:00Z"));
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    const id = (await upsertSource(app, { spaceId: "proj", kind: "note", uri: "note/one", title: "想法", text: "x" })).id;
    const first = await catalog(app, "proj"), at = catalogStats();
    const later = async (minutes: number) => { await vi.advanceTimersByTimeAsync(minutes * 60_000); return catalog(app, "proj"); };
    expect(await later(11)).toBe(first);
    expect(catalogStats()).toMatchObject({ builds: at.builds, checked: at.checked + 1 });
    // Checked a moment ago: not again.
    expect(await later(1)).toBe(first);
    expect(catalogStats().checked).toBe(at.checked + 1);
    await run(app.db, "update sources set title = '改过', updated_at = ? where id = ?", new Date().toISOString(), id);
    const second = await later(11);
    expect(second).not.toBe(first);
    expect(second.rows.get(id)!.title).toBe("改过");
    expect(await later(11)).toBe(second);
    await run(app.db, "update sources set deleted_at = ? where id = ?", new Date().toISOString(), id);
    const third = await later(11);
    expect(third.rows.size).toBe(0);
    expect(await later(61)).not.toBe(third);
    expect(catalogStats().buildsBy).toMatchObject({ "和材料对不上": (at.buildsBy["和材料对不上"] ?? 0) + 2, "缓存过期": (at.buildsBy["缓存过期"] ?? 0) + 1 });
  });

  it("knowledge-base nodes written one after another are read one by one, not the table each time", async () => {
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    await recordWikiNodes(app, [wn("w2", "w1", "退款"), wn("w1", undefined, "根目录")], { spaceName: "项目 A 知识库" });
    await upsertSource(app, { spaceId: "proj", kind: "doc", uri: `${ORIGIN}/wiki/w2`, title: "退款", text: "x", meta: { via: "lark-cli", url: `${ORIGIN}/wiki/w2`, wikiNodeToken: "w2", wikiSpaceId: KB } });
    await catalog(app, "proj");
    const before = catalogStats();
    await recordWikiNodes(app, [wn("w2", "w1", "退款（新）"), wn("w1", undefined, "根目录")]);
    await recordWikiNodes(app, [wn("w3", "w1", "台账")]);
    const cat = await catalog(app, "proj");
    expect(cat.nodes.get("wn:w3")!.title).toBe("台账");
    expect(catalogStats()).toMatchObject({ wikiReads: before.wikiReads, wikiPatched: before.wikiPatched + 2 });
    wikiNodesChanged(app);
    expect(plain(cat)).toEqual(plain(await buildCatalog(app, "proj")));
  });

  it("says why whole trees were dropped and built", async () => {
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    await upsertSource(app, { spaceId: "proj", kind: "code", uri: "src/a.ts", title: "a", text: "x" });
    const before = catalogStats();
    await catalog(app, "proj");
    await app.emit({ type: "changed", entity: "space", id: "proj" });
    await catalog(app, "proj");
    const after = catalogStats();
    expect((after.buildsBy["没有缓存"] ?? 0) - (before.buildsBy["没有缓存"] ?? 0)).toBe(2);
    expect((after.clearedBy["空间变了（proj）"] ?? 0) - (before.clearedBy["空间变了（proj）"] ?? 0)).toBe(1);
    expect(after.recentClears.at(-1)).toMatchObject({ why: "空间变了（proj）", space: "proj" });
  });
});

describe("knowledge-base pages are patched in place where the build order allows", () => {
  const page = async (app: Awaited<ReturnType<typeof testApp>>, token: string, opts: { host?: string; ws?: string; docx?: boolean; title?: string } = {}) => {
    const url = opts.docx ? `${opts.host ?? ORIGIN}/docx/obj_${token}` : `${opts.host ?? ORIGIN}/wiki/${token}`;
    return (await upsertSource(app, { spaceId: "proj", kind: "doc", uri: url, title: opts.title ?? `页面 ${token}`, text: `${opts.title ?? token}${opts.docx ? "（副本）" : ""}`, meta: { via: "lark-cli", url, wikiNodeToken: token, ...(opts.ws ? { wikiSpaceId: opts.ws } : {}) } })).id;
  };
  const same = async (app: Awaited<ReturnType<typeof testApp>>, what: string) => expect(plain(await catalog(app, "proj")), what).toEqual(plain(await buildCatalog(app, "proj")));
  const dropped = () => Object.values(catalogStats().dropped).reduce((a, b) => a + b, 0);

  it("pages come, change and go without building the tree; what depends on another folder builds it", async () => {
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    await recordWikiNodes(app, [wn("w3", "w2", "退款方案"), wn("w2", "w1", "退款"), wn("w1", undefined, "根目录")], { spaceName: "项目 A 知识库" });
    await recordWikiNodes(app, [wn("w8", "w9", "子页")]);
    await recordWikiNodes(app, [wn("x1", "w2", "跨库页面", KB2)]);
    await catalog(app, "proj");
    const tree = await catalog(app, "proj"), drops = dropped();
    // A page of the knowledge base, a second copy of it, a new title, gone: all in place.
    const w3 = await page(app, "w3", { title: "方案" });
    await same(app, "first page of the knowledge base");
    const w1 = await page(app, "w1");
    await same(app, "a folder captured");
    const w3b = await page(app, "w3", { docx: true, title: "方案（副本）" });
    expect(chainOf(await catalog(app, "proj"), w3b).at(-2)).toBe("wn:w3");
    await same(app, "a second copy");
    await page(app, "w3", { title: "方案（新）" });
    await same(app, "a new title");
    await deleteSource(app, w1);
    await same(app, "a folder gone, its pages stay");
    // w9 was never read: its copy sits under 位置还没读取, w8 greyed under it, linked by the knowledge base's first page.
    const w9 = await page(app, "w9");
    await same(app, "位置还没读取");
    expect((await catalog(app, "proj")).nodes.get("wn:w8")).toMatchObject({ parent: "wn:w9", uncaptured: true, url: `${ORIGIN}/wiki/w8` });
    expect(await catalog(app, "proj")).toBe(tree);
    expect(dropped()).toBe(drops);
    // A page that comes first under another host: greyed w8 elsewhere would take its link from it.
    await page(app, "w2", { host: ORIGIN_B, title: "退款" });
    await same(app, "first page under another host");
    expect((await catalog(app, "proj")).nodes.get("wn:w8")?.url).toBe(`${ORIGIN_B}/wiki/w8`);
    // w8 captured while greyed under 位置还没读取, then gone again: it goes back there.
    const w8 = await page(app, "w8");
    await same(app, "w8 captured");
    await deleteSource(app, w8);
    await same(app, "w8 gone");
    expect((await catalog(app, "proj")).nodes.get("wn:w8")).toMatchObject({ parent: "wn:w9", uncaptured: true });
    // A page of the second knowledge base whose chain runs through the first's folders.
    const x1 = await page(app, "x1", { ws: KB2 });
    await same(app, "a page filed under another knowledge base's folder");
    await page(app, "w3", { title: "方案（再改）" });
    await same(app, "the first knowledge base changes around it");
    await deleteSource(app, x1);
    await same(app, "it goes");
    await deleteSource(app, w3);
    await same(app, "the first copy gone, the second is the page now");
    await deleteSource(app, w9);
    await same(app, "位置还没读取 gone");
    expect(dropped()).toBeGreaterThan(drops);
  });

  it("a page's new title renames its node where it is; a folder made by a page below it keeps its place", async () => {
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    await recordWikiNodes(app, [wn("w3", "w2", "退款方案"), wn("w2", "w1", "退款"), wn("w1", undefined, "根目录")], { spaceName: "项目 A 知识库" });
    await recordWikiNodes(app, [wn("w4", "w1", "周报"), wn("w1", undefined, "根目录")]);
    await recordWikiNodes(app, [wn("w5", "w1", "月报"), wn("w1", undefined, "根目录")]);
    // w3 under the other host comes first: it makes w2 as a folder, sorted by the node's own title.
    await page(app, "w3", { host: ORIGIN_B });
    await page(app, "w2", { title: "退款汇总" });
    await page(app, "w4", { title: "周报" });
    await page(app, "w5", { title: "月报" });
    const tree = await catalog(app, "proj");
    expect(tree.nodes.get("wn:w2")).toMatchObject({ title: "退款汇总", sort: "退款" });
    await page(app, "w2", { title: "退款总览" });
    await same(app, "a folder's page renamed");
    await page(app, "w4", { title: "周会" });
    await same(app, "a page renamed");
    expect(await catalog(app, "proj")).toBe(tree);
    // Renamed to its neighbour's title: which comes first is the order they were made in.
    await page(app, "w4", { title: "月报" });
    await same(app, "renamed to a neighbour's title");
    expect(await catalog(app, "proj")).not.toBe(tree);
  });

  it("a second copy that becomes the page gets the folder level of where it is now", async () => {
    vi.useFakeTimers();
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    await recordWikiNodes(app, [wn("w3", "w1", "退款方案"), wn("w1", undefined, "根目录")], { spaceName: "项目 A 知识库" });
    const first = await page(app, "w3");
    const copy = await page(app, "w3", { docx: true });
    expect(chainOf(await catalog(app, "proj"), copy).at(-1)).toBe(`src:${copy}`);
    await setNodeLevel(app, "proj", `src:${copy}`, "ignore", "owner");
    expect(await all(app.db, "select node_level from sources where id = ?", copy)).toEqual([{ node_level: "ignore" }]);
    const tree = await catalog(app, "proj");
    await deleteSource(app, first);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await catalog(app, "proj")).toBe(tree);
    expect(chainOf(await catalog(app, "proj"), copy).at(-1)).toBe("wn:w3");
    expect(await all(app.db, "select node_level from sources where id = ?", copy)).toEqual([{ node_level: null }]);
  });

  it("greyed pages keep the order the build gives them: round by round, in the order the nodes were read", async () => {
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    await recordWikiNodes(app, [wn("w1", undefined, "根目录")], { spaceName: "项目 A 知识库" });
    // a1 and a2 are read before the folder they hang under, z1 and z2 after; all have the same title. However
    // the nodes are listed (by when they were read, or by token), the a's come before the folder, the z's after.
    await recordWikiNodes(app, [wn("a1", "m1", "附录")]);
    await recordWikiNodes(app, [wn("a2", "m1", "附录")]);
    await recordWikiNodes(app, [wn("m1", "w1", "资料")]);
    await recordWikiNodes(app, [wn("z1", "m1", "附录")]);
    await recordWikiNodes(app, [wn("z2", "m1", "附录")]);
    await page(app, "w1");
    const order = async () => (await catalog(app, "proj")).children.get("wn:m1");
    // The z's come in the round the folder does, the a's one round later.
    expect(await order()).toEqual(["wn:z1", "wn:z2", "wn:a1", "wn:a2"]);
    const tree = await catalog(app, "proj");
    await page(app, "w1", { title: "根目录（新）" });
    expect(await catalog(app, "proj")).toBe(tree);
    expect(await order()).toEqual(["wn:z1", "wn:z2", "wn:a1", "wn:a2"]);
    await same(app, "after the patch");
  });

  it("a knowledge base's last page goes while another's page hangs in its folders: the tree is built again", async () => {
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    await recordWikiNodes(app, [wn("w3", "w2", "退款方案"), wn("w2", "w1", "退款"), wn("w1", undefined, "根目录")], { spaceName: "项目 A 知识库" });
    await recordWikiNodes(app, [wn("x1", "w2", "跨库页面", KB2)]);
    const w3 = await page(app, "w3");
    await page(app, "x1", { ws: KB2 });
    expect(chainOf(await catalog(app, "proj"), w3).slice(0, 3)).toEqual([`wiki:${KB}`, "wn:w1", "wn:w2"]);
    await same(app, "before");
    const drops = Object.values(catalogStats().dropped).reduce((a, b) => a + b, 0);
    await deleteSource(app, w3);
    await same(app, "the first knowledge base's last page gone");
    expect(Object.values(catalogStats().dropped).reduce((a, b) => a + b, 0)).toBe(drops + 1);
  });

});
