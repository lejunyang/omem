import { afterEach, describe, expect, it, vi } from "vitest";
import { dbAfter, one, run } from "../../../src/core/db.ts";
import { currentTurn, turnWatch, type TurnSeen } from "../../../src/kernel/db/turn.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import * as catalogModule from "../../../src/context/sources/catalog.ts";
import { scheduleNodeLevels, setNodeLevel } from "../../../src/context/sources/intake/attention.ts";
import { recordWikiNodes } from "../../../src/adapters/channels/lark/docs/lark-wiki.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { testApp } from "../../helpers.ts";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const level = async (app: Awaited<ReturnType<typeof testApp>>, id: string) => (await one<{ node_level: string | null }>(app.db, "select node_level from sources where id = ?", id))!.node_level;

describe("the folder-level pass runs only when a source's place in the tree changed", () => {
  it("定时读三千份材料时别的写照常完成，写入冲突只重算相应的材料", async () => {
    const app = await testApp();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const seen: TurnSeen[] = [], was = turnWatch.seen;
    try {
      await run(app.db, `with recursive n(i) as (values(1) union all select i+1 from n where i<3000)
        insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,node_level,node_level_by)
        select 'n'||i,'personal','note','note/'||i,'项目 A','a','','2026-12-01','2026-12-01',
          case when i>2 then 'focus' end, case when i>3 then 'owner' end from n`);
      await run(app.db, `insert into source_node_levels(space_id,node_key,level,by,updated_at)
        values('personal','kind:note','focus','owner','2026-12-01')`);
      const original = catalogModule.catalog;
      let occupied = true;
      const read = vi.spyOn(catalogModule, "catalog").mockImplementationOnce(async (...args) => {
        const cat = await original(...args);
        occupied = !!currentTurn();
        vi.advanceTimersByTime(51_000);
        await dbAfter(async () => {
          await run(app.db, "update sources set node_level='ignore' where id='n1'");
          await run(app.db, "update sources set node_level_by='member' where id='n3'");
        });
        return cat;
      });
      await scheduleNodeLevels(app, "personal");
      turnWatch.seen = t => seen.push(t);
      await vi.advanceTimersByTimeAsync(3000);
      expect(occupied).toBe(false);
      expect(seen.some(t => t.last.includes("node_level_by='member'"))).toBe(true);
      expect(seen.every(t => t.held < 51_000 && t.waited < 51_000)).toBe(true);
      expect(await level(app, "n1")).toBe("ignore");
      expect(await level(app, "n2")).toBe("focus");
      const cat = await original(app, "personal");
      expect(cat.rows.get("n1")?.node_level).toBe("ignore");
      expect(cat.rows.get("n3")?.node_level_by).toBe("member");
      const allRows = vi.spyOn(cat.rows, "values");
      await vi.advanceTimersByTimeAsync(3000);
      expect(read).toHaveBeenCalledTimes(2);
      expect(allRows).not.toHaveBeenCalled();
      expect(await level(app, "n1")).toBe("focus");
      expect(cat.rows.get("n3")?.node_level_by).toBe("owner");
    } finally { turnWatch.seen = was; app.db.close(); }
  });

  it("算好之后、写进去之前目录的档位变了，旧结果作废", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const app = await testApp();
    await run(app.db, `insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values('n1','personal','note','note/1','项目 A','a','','2026-12-01','2026-12-01')`);
    await run(app.db, `insert into source_node_levels(space_id,node_key,level,by,updated_at) values('personal','kind:note','ignore','owner','2026-12-01')`);
    const original = catalogModule.catalog;
    let cleared!: Promise<unknown>;
    vi.spyOn(catalogModule, "catalog").mockImplementationOnce(async (...args) => {
      const cat = await original(...args), placed = vi.spyOn(cat.nodeOf, "get");
      // 别人占着写，等这边算完再清掉档位。材料还没有档位，那边看上去不用改。
      cleared = dbAfter(async () => {
        while (!placed.mock.calls.length) await one(app.db, "select 1");
        await setNodeLevel(app, "personal", "kind:note", null, "owner");
      });
      return cat;
    });
    await scheduleNodeLevels(app, "personal");
    await vi.advanceTimersByTimeAsync(3000);
    await cleared;
    await vi.advanceTimersByTimeAsync(3000);
    expect(await level(app, "n1")).toBeNull();
    app.db.close();
  });

  it("skips a source that got new text where it was; passes for a new one and for one that moved", async () => {
    vi.useFakeTimers();
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    const chat = { spaceId: "proj", kind: "chat" as const, uri: "lark:oc_n", title: "通知群", text: "第一行", meta: { chatId: "oc_n", chatMode: "group" } };
    const a = (await upsertSource(app, chat)).id;
    await setNodeLevel(app, "proj", "chat:oc_n", "ignore", "owner");
    await vi.advanceTimersByTimeAsync(4000);
    expect(await level(app, a)).toBe("ignore");
    // A pass would put this back to the chat's level: it is how the test sees whether one ran.
    const mark = () => run(app.db, "update sources set node_level = 'focus' where id = ?", a);
    await mark();
    // New lines in the same chat: nothing moved, no pass.
    for (let i = 0; i < 20; i++) await upsertSource(app, { ...chat, text: `第一行\n新的一行 ${i}` });
    await vi.advanceTimersByTimeAsync(4000);
    expect(await level(app, a)).toBe("focus");
    // Asked about directly while it sits where the last pass saw it: no pass either.
    await scheduleNodeLevels(app, "proj", a);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await level(app, a)).toBe("focus");
    // Without naming a source the space is passed over as before.
    await scheduleNodeLevels(app, "proj");
    await vi.advanceTimersByTimeAsync(4000);
    expect(await level(app, a)).toBe("ignore");
    // Another month of the same chat arrives: a new source, it gets the chat's level.
    const b = (await upsertSource(app, { ...chat, uri: "lark:oc_n@2026-08", title: "通知群（历史）", text: "更早的", meta: { chatId: "oc_n", chatMode: "group", month: "2026-08" } })).id;
    await vi.advanceTimersByTimeAsync(4000);
    expect(await level(app, b)).toBe("ignore");
    // A source that moves to another chat's node loses the level.
    await upsertSource(app, { ...chat, uri: "lark:oc_n@2026-08", title: "别的群", text: "更早的，换了地方", meta: { chatId: "oc_other", chatMode: "group", month: "2026-08" } });
    await vi.advanceTimersByTimeAsync(4000);
    expect(await level(app, b)).toBeNull();
  });

  it("reading a knowledge-base node again where it was does not drop the trees; a changed node drops only the trees that show it", async () => {
    vi.useFakeTimers();
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    await createSpace(app, { id: "side", name: "项目 B", kind: "project" });
    const node = { nodeToken: "wikA", spaceId: "ws1", parentNodeToken: "", title: "《差旅报销制度》", objToken: "docA", objType: "docx", nodeType: "origin", hasChild: false };
    await recordWikiNodes(app, [node as never], { spaceName: "制度库" });
    // proj has a copy of a page in the knowledge base; side has nothing from it.
    const url = "https://tenant.larkoffice.com/wiki/wikA";
    await upsertSource(app, { spaceId: "proj", kind: "doc", uri: url, title: "《差旅报销制度》", text: "x", meta: { via: "lark-cli", url, wikiNodeToken: "wikA", wikiSpaceId: "ws1" } });
    await upsertSource(app, { spaceId: "side", kind: "note", uri: "note/n1", title: "想法", text: "x" });
    await vi.advanceTimersByTimeAsync(4000);
    const first = await catalogModule.catalog(app, "proj");
    const other = await catalogModule.catalog(app, "side");
    await recordWikiNodes(app, [node as never], { spaceName: "制度库" });
    expect(await catalogModule.catalog(app, "proj")).toBe(first);
    // Renamed: the tree showing it goes, nothing is scheduled for levels; a tree without it is kept.
    await recordWikiNodes(app, [{ ...node, title: "《差旅报销制度（新）》" } as never], { spaceName: "制度库" });
    const second = await catalogModule.catalog(app, "proj");
    expect(second).not.toBe(first);
    expect(await catalogModule.catalog(app, "side")).toBe(other);
    // A page nobody has a copy of, seen for the first time: the tree of its knowledge base shows it,
    // added in place (its knowledge base's folder is built again), no tree built whole.
    const builds = catalogModule.catalogStats().builds;
    await recordWikiNodes(app, [{ ...node, nodeToken: "wikB", title: "《请假制度》", objToken: "docB" } as never], { spaceName: "制度库" });
    const third = await catalogModule.catalog(app, "proj");
    expect(third).toBe(second);
    expect(catalogModule.catalogStats().builds).toBe(builds);
    expect(third.nodes.get("wn:wikB")?.uncaptured).toBe(true);
    expect(third.nodes).toEqual((await catalogModule.buildCatalog(app, "proj")).nodes);
    expect(await catalogModule.catalog(app, "side")).toBe(other);
    // Moved under another node: the tree showing it is rebuilt, the other kept.
    await recordWikiNodes(app, [{ ...node, title: "《差旅报销制度（新）》", parentNodeToken: "wikP" } as never], { spaceName: "制度库" });
    expect(await catalogModule.catalog(app, "proj")).not.toBe(third);
    expect(await catalogModule.catalog(app, "side")).toBe(other);
    for (const s of ["proj", "side"]) expect((await catalogModule.catalog(app, s)).nodes).toEqual((await catalogModule.buildCatalog(app, s)).nodes);
  });

  it("a new page of another knowledge base hanging under a shown page drops the tree, so it is shown as a build shows it", async () => {
    vi.useFakeTimers();
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    const node = { nodeToken: "wikA", spaceId: "ws1", parentNodeToken: "", title: "《差旅报销制度》", objToken: "docA", objType: "docx", nodeType: "origin", hasChild: false };
    await recordWikiNodes(app, [node as never], { spaceName: "制度库" });
    await recordWikiNodes(app, [{ ...node, nodeToken: "wikY", spaceId: "ws2", title: "另一个库的首页" } as never], { spaceName: "另一个库" });
    const url = "https://tenant.larkoffice.com/wiki/wikA";
    await upsertSource(app, { spaceId: "proj", kind: "doc", uri: url, title: "《差旅报销制度》", text: "x", meta: { via: "lark-cli", url, wikiNodeToken: "wikA", wikiSpaceId: "ws1" } });
    await vi.advanceTimersByTimeAsync(4000);
    await catalogModule.catalog(app, "proj");
    const dropped = catalogModule.catalogStats().dropped["知识库互相挂靠"] ?? 0;
    await recordWikiNodes(app, [{ ...node, nodeToken: "wikX", spaceId: "ws2", parentNodeToken: "wikA", title: "别的库的页" } as never], { spaceName: "另一个库" });
    expect(catalogModule.catalogStats().dropped["知识库互相挂靠"]).toBe(dropped + 1);
    const after = await catalogModule.catalog(app, "proj");
    expect(after.nodes.get("wn:wikX")?.uncaptured).toBe(true);
    expect(after.nodes).toEqual((await catalogModule.buildCatalog(app, "proj")).nodes);
  });

  it("reading again a page whose parent cannot be read keeps the trees; becoming readable drops the one showing it", async () => {
    vi.useFakeTimers();
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    const node = { nodeToken: "wikA", spaceId: "ws1", parentNodeToken: "wikP", title: "《差旅报销制度》", objToken: "docA", objType: "docx", nodeType: "origin", hasChild: false };
    const url = "https://tenant.larkoffice.com/wiki/wikA";
    await upsertSource(app, { spaceId: "proj", kind: "doc", uri: url, title: "《差旅报销制度》", text: "x", meta: { via: "lark-cli", url, wikiNodeToken: "wikA", wikiSpaceId: "ws1" } });
    await recordWikiNodes(app, [node as never], { spaceName: "制度库", error: "无权限" });
    await vi.advanceTimersByTimeAsync(4000);
    const first = await catalogModule.catalog(app, "proj");
    // The same unreadable parent, read every minute by a refresh: nothing the tree shows changed.
    const cleared = catalogModule.catalogStats().cleared;
    for (let i = 0; i < 3; i++) await recordWikiNodes(app, [node as never], { spaceName: "制度库", error: "无权限" });
    expect(await catalogModule.catalog(app, "proj")).toBe(first);
    expect(catalogModule.catalogStats().cleared).toBe(cleared);
    // The parent can be read now: the page leaves 无权限或未读取的上级.
    await recordWikiNodes(app, [node as never, { ...node, nodeToken: "wikP", parentNodeToken: "", title: "制度" } as never], { spaceName: "制度库" });
    const second = await catalogModule.catalog(app, "proj");
    expect(second).not.toBe(first);
    expect(second.nodes).toEqual((await catalogModule.buildCatalog(app, "proj")).nodes);
    // And unreadable again.
    await recordWikiNodes(app, [node as never], { spaceName: "制度库", error: "无权限" });
    expect(await catalogModule.catalog(app, "proj")).not.toBe(second);
    expect((await catalogModule.catalog(app, "proj")).nodes).toEqual((await catalogModule.buildCatalog(app, "proj")).nodes);
  });
});
