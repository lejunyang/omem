import { rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { addItemEvent, itemEvents, upsertItem } from "../../../src/context/items/store.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });

// A long-running item's whole timeline once made read_item bigger than an agent can take in one result.
describe("read_item timeline", () => {
  it("lists the newest 40 events and pages back with events_before", async () => {
    const app = await testApp(); apps.push(app);
    const item = await upsertItem(app, undefined, { title: "评审 MR", spaceId: "personal" }, "user");
    for (let i = 1; i <= 100; i++) await addItemEvent(app, item.id, "note", `第 ${i} 条`);
    const own: ToolContext = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "user", userId: "owner" };
    const first = JSON.parse((await callTool(own, "read_item", { item_id: item.id })).text);
    expect(first.events).toHaveLength(40);
    expect(first.events.at(-1).text).toBe("第 100 条");
    const total = (await itemEvents(app, item.id)).length;
    expect(first.earlierEvents.count).toBe(total - 40);
    const second = JSON.parse((await callTool(own, "read_item", { item_id: item.id, events_before: first.earlierEvents.before })).text);
    expect(second.events).toHaveLength(40);
    expect(second.events.at(-1).id).toBeLessThan(first.events[0].id);
    expect(second.earlierEvents.count).toBe(total - 80);
  });
});
