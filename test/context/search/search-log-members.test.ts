import { afterEach, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity, personalSpaceId } from "../../../src/core/users.ts";
import { persistChatMessages } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { search } from "../../../src/context/search/search.ts";
import { searchRun } from "../../../src/context/search/trace.ts";
import { beginSearchLog, type SearchResult } from "../../../src/context/search/search-log.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
async function setup() {
  const app = await testApp(); apps.push(app);
  await createUser(app, { id: "reader", name: "材料用户" });
  await createSpace(app, { id: "team", name: "项目 A" });
  await addMember(app, "team", "reader", "reader");
  for (const cap of ["wiki.view", "memories.view"])
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values('reader',?,'space','team','deny',?,'owner',?)", cap, new Date().toISOString(), new Date().toISOString());
  const mine = personalSpaceId("reader");
  const r = await createRun(app, { kind: "ask", title: "查制度", spaceId: mine, userId: "reader" });
  await beginSearchLog(app, { id: r.id, kind: r.kind, input: {}, userId: "reader", spaceId: mine });
  const ctx: ToolContext = { app, runId: r.id, spaceId: mine, userId: "reader", actor: "agent", spaces: [mine, "team"], tools: null };
  return { app, ctx };
}
async function rows(app: Awaited<ReturnType<typeof testApp>>) {
  return all<{ results: string; spaces: number; opened: string }>(app.db, "select * from search_log order by rowid");
}

describe("search logs the member's final tool results", () => {
  it("leaves capability-hidden pages and memories out of the log and first-seen table", async () => {
    const { app, ctx } = await setup();
    const source = await upsertSource(app, { spaceId: "team", kind: "doc", uri: "policy", title: "报销制度材料", text: "报销制度：提交凭据。" });
    const memory = await remember(app, { spaceId: "team", kind: "fact", content: "报销制度要留凭据", createdBy: "user" });
    await writePage(app, "team", "policy", { meta: { title: "报销制度页面", kind: "page" }, body: "报销制度：提交凭据。" });
    const raw = await search(app, "报销制度", { userId: "owner", spaces: ["team"] });
    expect(new Set(raw.map(h => h.type))).toEqual(new Set(["page", "memory", "chunk"]));
    const returned = await searchRun.run(ctx.runId!, () => callTool(ctx, "search", { query: "报销制度", space: "team" }));
    expect(returned.isError, returned.text).toBe(false);
    expect(returned.text).toContain(source.id);
    expect(returned.text).not.toContain("报销制度页面");
    expect(returned.text).not.toContain(memory.id);
    expect(await rows(app)).toHaveLength(1);
    expect(JSON.parse((await rows(app))[0].results)).toEqual([expect.objectContaining({ kind: "chunk", ref: `src:${source.id}`, rank: 1 })]);
    expect(await all(app.db, "select ref from search_seen")).toEqual([{ ref: `src:${source.id}` }]);
  });

  it("records the merged reader search once, in returned order and with both searched spaces", async () => {
    const { app, ctx } = await setup();
    await linkIdentity(app, "reader", "lark", "ou_reader");
    const local = await upsertSource(app, { spaceId: ctx.spaceId!, kind: "doc", uri: "policy", title: "本地报销制度", text: "报销制度：提交凭据。" });
    await persistChatMessages(app, { chatId: "oc_policy", spaceId: "personal", name: "项目 A 讨论", messages: [{
      message_id: "om_policy", create_time: String(Date.now()), msg_type: "text",
      content: JSON.stringify({ text: "报销制度：提交凭据。" }), sender: { id: "ou_reader", name: "材料用户" },
    }] });
    const chat = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_policy'"))!.id;
    const returned = await searchRun.run(ctx.runId!, () => callTool(ctx, "search", { query: "报销制度" }));
    expect(returned.isError, returned.text).toBe(false);
    expect(await rows(app)).toHaveLength(1);
    const results = JSON.parse((await rows(app))[0].results) as SearchResult[];
    expect(results.map(h => h.ref).sort()).toEqual([`src:${local.id}`, `src:${chat}`].sort());
    expect(results.map(h => h.rank)).toEqual([1, 2]);
    expect(returned.text.indexOf(results[0].ref.slice(4))).toBeLessThan(returned.text.indexOf(results[1].ref.slice(4)));
    expect((await rows(app))[0].spaces).toBe(2); // The tool narrows its initial scope to the member's home.
    expect((await all<{ ref: string }>(app.db, "select ref from search_seen")).map(h => h.ref).sort()).toEqual(results.map(h => h.ref).sort());
    await callTool(ctx, "read_source", { source: results[0].ref });
    expect(JSON.parse((await rows(app))[0].opened)).toEqual([results[0].ref]);
    const limited = await searchRun.run(ctx.runId!, () => callTool(ctx, "search", { query: "报销制度", limit: 1 }));
    expect(await rows(app)).toHaveLength(2);
    const top = JSON.parse((await rows(app))[1].results) as SearchResult[];
    expect(top).toHaveLength(1);
    expect(limited.text).toContain(top[0].ref.slice(4));
  });
});
