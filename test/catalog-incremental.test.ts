import { afterEach, describe, expect, it, vi } from "vitest";
import { recordWikiNodes, type WikiNode } from "../src/channels/lark-wiki.ts";
import { all } from "../src/core/db.ts";
import { createSpace } from "../src/core/spaces.ts";
import { moveSource } from "../src/sources/archive.ts";
import { nearestLevel, nodeLevels, setAttention, setNodeLevel, type Level, type SetBy } from "../src/sources/attention.ts";
import { buildCatalog, catalog, catalogStats, chainOf, type Catalog } from "../src/sources/catalog.ts";
import { appendToSource, deleteSource, upsertSource } from "../src/sources/store.ts";
import { testApp } from "./helpers.ts";

afterEach(() => { vi.useRealTimers(); });

const ORIGIN = "https://tenant.larkoffice.com";
const KB = "kb1";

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

const wn = (token: string, parent: string | undefined, title: string): WikiNode =>
  ({ spaceId: KB, nodeToken: token, parentNodeToken: parent, title, objToken: `obj_${token}`, objType: "docx", nodeType: "origin", hasChild: false });

describe("the cached tree takes source changes in place, exactly as building it again would", () => {
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    it(`random changes, seed ${seed}`, () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-11-20T10:00:00Z"));
      const r = rng(seed);
      const app = testApp();
      createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
      createSpace(app, { id: "side", name: "项目 B", kind: "project" });
      const spaces = ["proj", "side"] as const;
      // A knowledge base: 根目录 → 退款 → pages, some nobody captured.
      recordWikiNodes(app, [wn("w3", "w2", "退款方案"), wn("w2", "w1", "退款"), wn("w1", undefined, "根目录")], { spaceName: "项目 A 知识库" });
      recordWikiNodes(app, [wn("w4", "w2", "退款台账"), wn("w2", "w1", "退款"), wn("w1", undefined, "根目录")]);
      recordWikiNodes(app, [wn("w5", "w1", "周报"), wn("w1", undefined, "根目录")]);
      for (const s of spaces) {
        setNodeLevel(app, s, "chat:oc_a", "ignore", "owner", { future: true });
        setNodeLevel(app, s, "dir:src", "reference", "agent", { future: true });
        setNodeLevel(app, s, "kind:note", "focus", "owner", { future: true });
        setNodeLevel(app, s, "site:example.com", "reference", "owner", { future: true });
        setNodeLevel(app, s, `wiki:${KB}`, "reference", "agent", { future: true });
        setNodeLevel(app, s, "chat:p2p", "focus", "agent", { future: true });
        setNodeLevel(app, s, "lark-drive", "ignore", "agent", { future: true });
        setNodeLevel(app, s, "kind:work", "reference", "owner", { future: true });
      }

      const space = () => (r.next() < 0.8 ? "proj" : "side");
      const text = () => `第 ${r.int(1e6)} 行`;
      const chats = ["oc_a", "oc_b", "oc_c", "oc_d"];
      const months = ["2026-07", "2026-08", "2026-09", "2026-10"];
      const ops: (() => void)[] = [
        // Chats: the current archive and monthly ones, types and names that vary.
        () => {
          const chatId = r.pick(chats);
          const month = r.next() < 0.5 ? r.pick(months) : null;
          const mode = r.pick(["group", "group", "group", "p2p", "topic", ""]);
          const title = r.pick([chatId, "退款群", "值班群", `退款群（${month ?? "2026-10"} 历史）`, ""]);
          upsertSource(app, { spaceId: space(), kind: "chat", uri: `lark:${chatId}${month ? `@${month}` : ""}`, title: title || chatId, text: text(), meta: { chatId, ...(mode ? { chatMode: mode } : {}), ...(month ? { month } : {}) } });
        },
        () => {
          const chatId = r.pick(chats);
          appendToSource(app, { spaceId: "proj", kind: "chat", uri: `lark:${chatId}`, title: r.pick(["退款群", chatId]), lines: [text()], meta: { chatId, chatMode: "group" } });
        },
        () => {
          const chatId = r.pick([...chats, "oc_lonely"]);
          upsertSource(app, { spaceId: space(), kind: "image", uri: `lark:${chatId}/img_${r.int(4)}.png`, title: "截图", text: text() });
        },
        () => upsertSource(app, { spaceId: space(), kind: "chat", uri: `lark:loose_${r.int(2)}`, title: "没有会话号的聊天", text: text() }),
        // Code and documents with a path.
        () => {
          const path = `${r.pick(["src", "src/a", "src/a/deep", "lib", "src/b"])}/${r.pick(["index", "util", "api", "x"])}.ts`;
          upsertSource(app, { spaceId: "proj", kind: "code", uri: r.next() < 0.1 ? "README.md" : path, title: path, text: text() });
        },
        () => upsertSource(app, { spaceId: space(), kind: "doc", uri: `docs/${r.pick(["guide", "api"])}/${r.pick(["a", "b", "c"])}.md`, title: r.pick(["指南", "接口"]), text: text() }),
        // Feishu docs: in a knowledge base, in drive, linked from another.
        () => {
          const token = r.pick(["w3", "w4", "w5", "w6"]);
          upsertSource(app, { spaceId: space(), kind: "doc", uri: `${ORIGIN}/wiki/${token}`, title: r.pick(["退款方案", "台账", "周报"]), text: text(), meta: { via: "lark-cli", url: `${ORIGIN}/wiki/${token}`, wikiNodeToken: token, wikiSpaceId: KB } });
        },
        () => {
          const d = r.int(4);
          const parent = r.next() < 0.5 ? (r.next() < 0.5 ? `${ORIGIN}/docx/d${r.int(4)}` : `${ORIGIN}/wiki/w3`) : undefined;
          upsertSource(app, { spaceId: space(), kind: "doc", uri: `${ORIGIN}/docx/d${d}`, title: r.pick(["接口说明", "周会纪要", "排期"]), text: text(), meta: { via: "lark-cli", url: `${ORIGIN}/docx/d${d}`, ...(parent ? { parentUrl: parent } : {}) } });
        },
        // Docs linked from two docs of the same title: their folders are equal neighbours.
        () => {
          const d = 10 + r.int(6);
          upsertSource(app, { spaceId: "proj", kind: "doc", uri: `${ORIGIN}/docx/d${d}`, title: `附件 ${d}`, text: text(), meta: { via: "lark-cli", url: `${ORIGIN}/docx/d${d}`, parentUrl: `${ORIGIN}/docx/p${r.int(2)}` } });
        },
        () => {
          const p = r.int(2);
          upsertSource(app, { spaceId: "proj", kind: "doc", uri: `${ORIGIN}/docx/p${p}`, title: "方案", text: text(), meta: { via: "lark-cli", url: `${ORIGIN}/docx/p${p}` } });
        },
        // Docs with no path (equal titles sit side by side), web pages, meetings and the rest.
        () => upsertSource(app, { spaceId: space(), kind: "doc", uri: `loose-${r.int(5)}`, title: r.pick(["说明", "笔记", "说明"]), text: text() }),
        () => {
          const host = r.pick(["example.com", "docs.example.org", "example.com"]);
          const path = r.pick(["/blog/refund", "/blog/plan", "/about", "/help/a/b", ""]);
          upsertSource(app, { spaceId: space(), kind: "web", uri: `https://${host}${path}`, title: `网页 ${path}`, text: text(), meta: { url: `https://${host}${path}` } });
        },
        () => upsertSource(app, { spaceId: space(), kind: r.pick(["event", "meeting"]), uri: `lark:minutes:m${r.int(5)}`, title: "周会", text: text(), meta: r.next() < 0.8 ? { date: `${r.pick(months)}-1${r.int(9)}` } : {} }),
        () => upsertSource(app, { spaceId: space(), kind: "note", uri: `note/n${r.int(6)}`, title: r.pick(["想法", "待办"]), text: text(), meta: r.next() < 0.5 ? { date: `${r.pick(months)}-03` } : {} }),
        () => upsertSource(app, { spaceId: "proj", kind: "work", uri: r.pick(["work/数据/口径/订单表.md", "work/数据/查数/退款.md", "work/关注/退款群/做法.md", "work/草稿.md", "work/周报.md"]), title: r.pick(["订单表", "", "做法"]), text: text() }),
        // Gone, moved to another space, levels set by hand and by agents.
        () => {
          const ids = all<{ id: string }>(app.db, "select id from sources where deleted_at is null order by id");
          if (ids.length) deleteSource(app, r.pick(ids).id);
        },
        () => {
          const ids = all<{ id: string; space_id: string }>(app.db, "select id, space_id from sources where deleted_at is null and kind not in ('code','work') order by id");
          if (!ids.length) return;
          const s = r.pick(ids);
          try {
            moveSource(app, s.id, s.space_id === "proj" ? "side" : "proj", "测试");
          } catch {}
        },
        () => {
          const ids = all<{ id: string }>(app.db, "select id from sources where deleted_at is null order by id");
          if (ids.length) setAttention(app, [r.pick(ids).id], r.pick(["focus", "reference", "ignore", null] as (Level | null)[]), r.pick(["owner", "agent"] as SetBy[]));
        },
        () => {
          const s = space();
          const keys = [...catalog(app, s).nodes.keys()].sort();
          if (keys.length) setNodeLevel(app, s, r.pick(keys), r.pick(["focus", "reference", "ignore", null] as (Level | null)[]), r.pick(["owner", "agent"] as SetBy[]));
        },
        () => recordWikiNodes(app, [wn("w5", "w1", r.pick(["周报", "周报（新）"])), wn("w1", undefined, "根目录")]),
      ];

      const before = catalogStats();
      for (let step = 0; step < 140; step++) {
        r.pick(ops)();
        vi.advanceTimersByTime(3500);
        for (const s of spaces) {
          const cached = catalog(app, s);
          const fresh = buildCatalog(app, s);
          expect(plain(cached), `seed ${seed} step ${step} space ${s}`).toEqual(plain(fresh));
          // Every source carries the folder level nearest above it, as a whole pass would write it.
          const levels = new Map(nodeLevels(app, s).map((l) => [l.key, l]));
          const want = [...fresh.rows.keys()].sort().map((id) => {
            const l = nearestLevel(fresh, levels, id);
            return [id, l?.level ?? null, l?.by ?? null, chainOf(fresh, id).join(" / ")];
          });
          const have = all<{ id: string; node_level: string | null; node_level_by: string | null }>(app.db, "select id, node_level, node_level_by from sources where space_id = ? and deleted_at is null order by id", s)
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
  it("equal neighbours keep the order they were made in: a change that would reorder them builds the tree again", () => {
    const app = testApp();
    createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    const doc = (name: string, parent?: string) => upsertSource(app, { spaceId: "proj", kind: "doc", uri: `${ORIGIN}/docx/${name}`, title: name.startsWith("p") ? "方案" : `附件 ${name}`, text: "x", meta: { via: "lark-cli", url: `${ORIGIN}/docx/${name}`, ...(parent ? { parentUrl: `${ORIGIN}/docx/${parent}` } : {}) } }).id;
    doc("p0");
    doc("p1");
    doc("d11", "p1");
    doc("d13", "p0");
    // Both folders are titled 由《方案》链接; the one made first (by d11, first by address) comes first.
    const order = () => catalog(app, "proj").children.get("lark-drive")!.filter((k) => k.startsWith("from:"));
    const first = order();
    // d10 comes before d11: the folder it lands in is made first now.
    const d10 = doc("d10", "p0");
    expect(plain(catalog(app, "proj"))).toEqual(plain(buildCatalog(app, "proj")));
    expect(order()).toEqual([...first].reverse());
    // Gone again: the folders go back to how they were.
    deleteSource(app, d10);
    expect(plain(catalog(app, "proj"))).toEqual(plain(buildCatalog(app, "proj")));
    expect(order()).toEqual(first);
  });

  it("new lines in a chat and a new month are patched in: no tree is built and the month gets the chat's level", () => {
    vi.useFakeTimers();
    const app = testApp();
    createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    const chat = { spaceId: "proj", kind: "chat" as const, uri: "lark:oc_n", title: "通知群", text: "第一行", meta: { chatId: "oc_n", chatMode: "group" } };
    for (let i = 0; i < 50; i++) upsertSource(app, { spaceId: "proj", kind: "code", uri: `src/m${i % 5}/f${i}.ts`, title: `f${i}`, text: "x" });
    upsertSource(app, chat);
    setNodeLevel(app, "proj", "chat:oc_n", "ignore", "owner");
    const cat = catalog(app, "proj");
    const builds = catalogStats().builds;
    for (let i = 0; i < 20; i++) upsertSource(app, { ...chat, text: `第一行\n新的一行 ${i}` });
    const month = upsertSource(app, { ...chat, uri: "lark:oc_n@2026-08", title: "通知群（2026-08 历史）", text: "更早的", meta: { ...chat.meta, month: "2026-08" } }).id;
    vi.advanceTimersByTime(4000);
    expect(catalog(app, "proj")).toBe(cat);
    expect(catalogStats().builds).toBe(builds);
    expect(chainOf(cat, month)).toEqual(["chat:group", "chat:oc_n", `src:${month}`]);
    expect(all(app.db, "select node_level from sources where id = ?", month)).toEqual([{ node_level: "ignore" }]);
    expect(plain(cat)).toEqual(plain(buildCatalog(app, "proj")));
  });
});
