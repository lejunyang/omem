import { afterEach, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createUser, linkIdentity, personalSpaceId } from "../../../src/core/users.ts";
import { readerAccess } from "../../../src/kernel/identity/chat-readers.ts";
import { persistChatMessages } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { beginSearchLog, recordSearch } from "../../../src/context/search/search-log.ts";
import { searchMisses } from "../../../src/loops/insights/search-funnel.ts";
import { searchRun } from "../../../src/context/search/trace.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

describe("source opens through a member's reader access", () => {
  it.each([
    { scene: "chat with all history (lines=null)", range: "all", opened: true },
    { scene: "chat with some visible lines", range: "partial", opened: true },
    { scene: "chat with the requested range fully hidden", range: "hidden", opened: false },
    { scene: "document read through reader access", range: "doc", opened: true },
  ])("preserves open accounting for $scene", async ({ range, opened }) => {
    const app = await testApp(); apps.push(app);
    await createUser(app, { id: "reader", name: "材料用户" });
    await linkIdentity(app, "reader", "lark", "ou_reader");
    const mine = personalSpaceId("reader");
    const turn = await createRun(app, { kind: "ask", title: "读材料", spaceId: mine, userId: "reader" });
    await beginSearchLog(app, { id: turn.id, kind: turn.kind, input: {}, userId: "reader", spaceId: mine });
    const ctx: ToolContext = { app, runId: turn.id, spaceId: mine, userId: "reader", actor: "agent", spaces: [mine], tools: null };
    let sourceId: string;
    let to: number | undefined;
    if (range === "doc") {
      sourceId = (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://tenant.larkoffice.com/docx/policy", title: "报销材料", text: "报销流程：提交凭据。", meta: { documentId: "policy" } })).id;
      await run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,'reader',1,?)", sourceId, new Date().toISOString());
      expect(await readerAccess(app, "reader", sourceId)).toEqual({ kind: "doc", allowed: true });
    } else {
      const start = Date.now() - 3600_000;
      await persistChatMessages(app, { chatId: "oc_policy", spaceId: "personal", name: "项目 A 讨论", messages: [
        { message_id: "om_old", create_time: String(start), msg_type: "text", content: JSON.stringify({ text: "早先的预算方案。" }), sender: { id: "ou_reader", name: "材料用户" } },
        { message_id: "om_new", create_time: String(start + 1000), msg_type: "text", content: JSON.stringify({ text: "新的报销流程：提交凭据。" }), sender: { id: "ou_other", name: "项目成员" } },
      ] });
      sourceId = (await one<{ id: string }>(app.db, "select id from sources where uri='lark:oc_policy'"))!.id;
      if (range !== "all")
        await run(app.db, "insert into lark_chat_members(chat_id,user_id,since_ms,since_checked,listed_at) values('oc_policy','reader',?,1,?)", start + 1000, new Date().toISOString());
      const access = await readerAccess(app, "reader", sourceId);
      expect(access?.kind).toBe("chat");
      if (access?.kind !== "chat") throw new Error("fixture must use chat reader access");
      if (range === "all") expect(access.lines).toBeNull();
      else {
        expect(access.lines!.size).toBeGreaterThan(0);
        if (range === "hidden") to = Math.min(...access.lines!) - 1;
      }
    }
    await searchRun.run(turn.id, async () => {
      await recordSearch(app, "报销流程", ["personal"], [{ type: "chunk", id: "fixture-chunk", sourceId, spaceId: "personal", title: "报销材料", path: "", snippet: "线索", score: 1, via: ["全文"] }]);
      await recordSearch(app, "其他材料", [mine], []);
    });
    const result = await callTool(ctx, "read_source", { source: sourceId, from: 1, ...(to === undefined ? {} : { to }) });
    expect(result.isError, result.text).toBe(false);
    if (range === "hidden") {
      expect(result.text).toContain("不提供");
      expect(result.text).not.toContain("早先的预算方案");
      expect(result.text).not.toContain("新的报销流程");
    } else if (range === "partial") {
      expect(result.text).toContain("新的报销流程");
      expect(result.text).not.toContain("早先的预算方案");
    } else expect(result.text).toContain(range === "all" ? "早先的预算方案" : "报销流程");
    const rows = await all<{ opened: string; opened_other: number }>(app.db, "select opened,opened_other from search_log order by rowid");
    expect(rows.map(row => JSON.parse(row.opened))).toEqual([opened ? [`src:${sourceId}`] : [], []]);
    expect(rows.map(row => row.opened_other)).toEqual([0, 0]);
    const misses = await searchMisses(app, { from: turn.createdAt, to: new Date(Date.now() + 1000).toISOString() });
    expect(misses.summary).toMatchObject({ searches: 2, unopened: opened ? 1 : 2, unopenedRate: opened ? 0.5 : 1, unopenedRuns: opened ? 0 : 1 });
  });
});
