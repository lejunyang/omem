import { afterEach, describe, expect, it, vi } from "vitest";
import { one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import * as catalogModule from "../../../src/context/sources/catalog.ts";
import { scheduleNodeLevels, setNodeLevel } from "../../../src/context/sources/intake/attention.ts";
import { recordWikiNodes } from "../../../src/adapters/channels/lark/docs/lark-wiki.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { testApp } from "../../helpers.ts";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const level = (app: ReturnType<typeof testApp>, id: string) => one<{ node_level: string | null }>(app.db, "select node_level from sources where id = ?", id)!.node_level;

describe("the folder-level pass runs only when a source's place in the tree changed", () => {
  it("skips a source that got new text where it was; passes for a new one and for one that moved", () => {
    vi.useFakeTimers();
    const app = testApp();
    createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    const chat = { spaceId: "proj", kind: "chat" as const, uri: "lark:oc_n", title: "通知群", text: "第一行", meta: { chatId: "oc_n", chatMode: "group" } };
    const a = upsertSource(app, chat).id;
    setNodeLevel(app, "proj", "chat:oc_n", "ignore", "owner");
    vi.advanceTimersByTime(4000);
    expect(level(app, a)).toBe("ignore");
    // A pass would put this back to the chat's level: it is how the test sees whether one ran.
    const mark = () => run(app.db, "update sources set node_level = 'focus' where id = ?", a);
    mark();
    // New lines in the same chat: nothing moved, no pass.
    for (let i = 0; i < 20; i++) upsertSource(app, { ...chat, text: `第一行\n新的一行 ${i}` });
    vi.advanceTimersByTime(4000);
    expect(level(app, a)).toBe("focus");
    // Asked about directly while it sits where the last pass saw it: no pass either.
    scheduleNodeLevels(app, "proj", a);
    vi.advanceTimersByTime(4000);
    expect(level(app, a)).toBe("focus");
    // Without naming a source the space is passed over as before.
    scheduleNodeLevels(app, "proj");
    vi.advanceTimersByTime(4000);
    expect(level(app, a)).toBe("ignore");
    // Another month of the same chat arrives: a new source, it gets the chat's level.
    const b = upsertSource(app, { ...chat, uri: "lark:oc_n@2026-08", title: "通知群（历史）", text: "更早的", meta: { chatId: "oc_n", chatMode: "group", month: "2026-08" } }).id;
    vi.advanceTimersByTime(4000);
    expect(level(app, b)).toBe("ignore");
    // A source that moves to another chat's node loses the level.
    upsertSource(app, { ...chat, uri: "lark:oc_n@2026-08", title: "别的群", text: "更早的，换了地方", meta: { chatId: "oc_other", chatMode: "group", month: "2026-08" } });
    vi.advanceTimersByTime(4000);
    expect(level(app, b)).toBeNull();
  });

  it("reading a knowledge-base node again where it was does not drop the trees; a changed node drops only the trees that show it", () => {
    vi.useFakeTimers();
    const app = testApp();
    createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    createSpace(app, { id: "side", name: "项目 B", kind: "project" });
    const node = { nodeToken: "wikA", spaceId: "ws1", parentNodeToken: "", title: "《差旅报销制度》", objToken: "docA", objType: "docx", nodeType: "origin", hasChild: false };
    recordWikiNodes(app, [node as never], { spaceName: "制度库" });
    // proj has a copy of a page in the knowledge base; side has nothing from it.
    const url = "https://tenant.larkoffice.com/wiki/wikA";
    upsertSource(app, { spaceId: "proj", kind: "doc", uri: url, title: "《差旅报销制度》", text: "x", meta: { via: "lark-cli", url, wikiNodeToken: "wikA", wikiSpaceId: "ws1" } });
    upsertSource(app, { spaceId: "side", kind: "note", uri: "note/n1", title: "想法", text: "x" });
    vi.advanceTimersByTime(4000);
    const first = catalogModule.catalog(app, "proj");
    const other = catalogModule.catalog(app, "side");
    recordWikiNodes(app, [node as never], { spaceName: "制度库" });
    expect(catalogModule.catalog(app, "proj")).toBe(first);
    // Renamed: the tree showing it goes, nothing is scheduled for levels; a tree without it is kept.
    recordWikiNodes(app, [{ ...node, title: "《差旅报销制度（新）》" } as never], { spaceName: "制度库" });
    const second = catalogModule.catalog(app, "proj");
    expect(second).not.toBe(first);
    expect(catalogModule.catalog(app, "side")).toBe(other);
    // A page nobody has a copy of, seen for the first time: the tree of its knowledge base shows it,
    // added in place (its knowledge base's folder is built again), no tree built whole.
    const builds = catalogModule.catalogStats().builds;
    recordWikiNodes(app, [{ ...node, nodeToken: "wikB", title: "《请假制度》", objToken: "docB" } as never], { spaceName: "制度库" });
    const third = catalogModule.catalog(app, "proj");
    expect(third).toBe(second);
    expect(catalogModule.catalogStats().builds).toBe(builds);
    expect(third.nodes.get("wn:wikB")?.uncaptured).toBe(true);
    expect(third.nodes).toEqual(catalogModule.buildCatalog(app, "proj").nodes);
    expect(catalogModule.catalog(app, "side")).toBe(other);
    // Moved under another node: the tree showing it is rebuilt, the other kept.
    recordWikiNodes(app, [{ ...node, title: "《差旅报销制度（新）》", parentNodeToken: "wikP" } as never], { spaceName: "制度库" });
    expect(catalogModule.catalog(app, "proj")).not.toBe(third);
    expect(catalogModule.catalog(app, "side")).toBe(other);
    for (const s of ["proj", "side"]) expect(catalogModule.catalog(app, s).nodes).toEqual(catalogModule.buildCatalog(app, s).nodes);
  });

  it("a new page of another knowledge base hanging under a shown page drops the tree, so it is shown as a build shows it", () => {
    vi.useFakeTimers();
    const app = testApp();
    createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    const node = { nodeToken: "wikA", spaceId: "ws1", parentNodeToken: "", title: "《差旅报销制度》", objToken: "docA", objType: "docx", nodeType: "origin", hasChild: false };
    recordWikiNodes(app, [node as never], { spaceName: "制度库" });
    recordWikiNodes(app, [{ ...node, nodeToken: "wikY", spaceId: "ws2", title: "另一个库的首页" } as never], { spaceName: "另一个库" });
    const url = "https://tenant.larkoffice.com/wiki/wikA";
    upsertSource(app, { spaceId: "proj", kind: "doc", uri: url, title: "《差旅报销制度》", text: "x", meta: { via: "lark-cli", url, wikiNodeToken: "wikA", wikiSpaceId: "ws1" } });
    vi.advanceTimersByTime(4000);
    catalogModule.catalog(app, "proj");
    const dropped = catalogModule.catalogStats().dropped["知识库互相挂靠"] ?? 0;
    recordWikiNodes(app, [{ ...node, nodeToken: "wikX", spaceId: "ws2", parentNodeToken: "wikA", title: "别的库的页" } as never], { spaceName: "另一个库" });
    expect(catalogModule.catalogStats().dropped["知识库互相挂靠"]).toBe(dropped + 1);
    const after = catalogModule.catalog(app, "proj");
    expect(after.nodes.get("wn:wikX")?.uncaptured).toBe(true);
    expect(after.nodes).toEqual(catalogModule.buildCatalog(app, "proj").nodes);
  });

  it("reading again a page whose parent cannot be read keeps the trees; becoming readable drops the one showing it", () => {
    vi.useFakeTimers();
    const app = testApp();
    createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    const node = { nodeToken: "wikA", spaceId: "ws1", parentNodeToken: "wikP", title: "《差旅报销制度》", objToken: "docA", objType: "docx", nodeType: "origin", hasChild: false };
    const url = "https://tenant.larkoffice.com/wiki/wikA";
    upsertSource(app, { spaceId: "proj", kind: "doc", uri: url, title: "《差旅报销制度》", text: "x", meta: { via: "lark-cli", url, wikiNodeToken: "wikA", wikiSpaceId: "ws1" } });
    recordWikiNodes(app, [node as never], { spaceName: "制度库", error: "无权限" });
    vi.advanceTimersByTime(4000);
    const first = catalogModule.catalog(app, "proj");
    // The same unreadable parent, read every minute by a refresh: nothing the tree shows changed.
    const cleared = catalogModule.catalogStats().cleared;
    for (let i = 0; i < 3; i++) recordWikiNodes(app, [node as never], { spaceName: "制度库", error: "无权限" });
    expect(catalogModule.catalog(app, "proj")).toBe(first);
    expect(catalogModule.catalogStats().cleared).toBe(cleared);
    // The parent can be read now: the page leaves 无权限或未读取的上级.
    recordWikiNodes(app, [node as never, { ...node, nodeToken: "wikP", parentNodeToken: "", title: "制度" } as never], { spaceName: "制度库" });
    const second = catalogModule.catalog(app, "proj");
    expect(second).not.toBe(first);
    expect(second.nodes).toEqual(catalogModule.buildCatalog(app, "proj").nodes);
    // And unreadable again.
    recordWikiNodes(app, [node as never], { spaceName: "制度库", error: "无权限" });
    expect(catalogModule.catalog(app, "proj")).not.toBe(second);
    expect(catalogModule.catalog(app, "proj").nodes).toEqual(catalogModule.buildCatalog(app, "proj").nodes);
  });
});
