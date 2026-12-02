import { afterEach, describe, expect, it, vi } from "vitest";
import { one, run } from "../src/core/db.ts";
import { createSpace } from "../src/core/spaces.ts";
import * as catalogModule from "../src/sources/catalog.ts";
import { scheduleNodeLevels, setNodeLevel } from "../src/sources/attention.ts";
import { recordWikiNodes } from "../src/channels/lark-wiki.ts";
import { upsertSource } from "../src/sources/store.ts";
import { testApp } from "./helpers.ts";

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

  it("reading a knowledge-base node again where it was does not drop the trees; a moved node does", () => {
    vi.useFakeTimers();
    const app = testApp();
    createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    const node = { nodeToken: "wikA", spaceId: "ws1", parentNodeToken: "", title: "《差旅报销制度》", objToken: "docA", objType: "docx", nodeType: "origin", hasChild: false };
    recordWikiNodes(app, [node as never], { spaceName: "制度库" });
    vi.advanceTimersByTime(4000);
    const first = catalogModule.catalog(app, "proj");
    recordWikiNodes(app, [node as never], { spaceName: "制度库" });
    expect(catalogModule.catalog(app, "proj")).toBe(first);
    // Renamed: the cached tree goes, nothing is scheduled for levels.
    recordWikiNodes(app, [{ ...node, title: "《差旅报销制度（新）》" } as never], { spaceName: "制度库" });
    const second = catalogModule.catalog(app, "proj");
    expect(second).not.toBe(first);
    // A page nobody has a copy of, seen for the first time: the tree shows it, levels are made sure of later.
    recordWikiNodes(app, [{ ...node, nodeToken: "wikB", title: "《请假制度》", objToken: "docB" } as never], { spaceName: "制度库" });
    const third = catalogModule.catalog(app, "proj");
    expect(third).not.toBe(second);
    // Moved under another node: the trees are rebuilt.
    recordWikiNodes(app, [{ ...node, title: "《差旅报销制度（新）》", parentNodeToken: "wikP" } as never], { spaceName: "制度库" });
    expect(catalogModule.catalog(app, "proj")).not.toBe(third);
  });
});
