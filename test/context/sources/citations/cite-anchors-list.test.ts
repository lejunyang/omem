import { afterAll, describe, expect, it } from "vitest";
import { lessonsForTask } from "../../../../src/kernel/agent/run/runner.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { passiveBlock } from "../../../../src/context/memory/passive.ts";
import { getMemory, remember } from "../../../../src/context/memory/store.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { holderCiteList } from "../../../../src/context/sources/links/cite-anchors.ts";
import { deleteSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { testApp } from "../../../helpers.ts";

const app = testApp();
afterAll(() => app.db.close());

createSpace(app, { id: "shop", name: "示例商城", kind: "project" });
createSpace(app, { id: "ops", name: "项目 A 运维", kind: "project" });
const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop", spaces: null, tools: null, actor: "agent" };

const refund = ["export function refund(order) {", "  if (order.paid) {", "    return issueRefund(order.id);", "  }", "  return null;", "}"].join("\n");
const code = (uri: string, text: string, spaceId = "shop") => upsertSource(app, { spaceId, kind: "code", uri, title: uri, text }).id;

describe("memories reach agents with their citations as they read now", () => {
  it("in search results and in the lessons and passive recall a run is told", async () => {
    const id = code("src/refund-search.ts", refund);
    const m = remember(app, { spaceId: "shop", kind: "experience", createdBy: "user", content: `退款要先看订单是否已支付（src:${id}#L2-L4）`, sourceRefs: [`src:${id}#L2-L4`] });
    // Lines inserted above the cited passage: it moved from L2-4 to L5-7.
    code("src/refund-search.ts", `import { issueRefund } from "./pay";\n// 退款入口\n\n${refund}`);

    const found = (await callTool(ctx, "search", { query: "退款 订单 已支付", scope: "memories" })).text;
    expect(found).toContain(`记忆 ${m.id}`);
    expect(found).toContain(`src:${id}#L5-L7`);
    expect(found).not.toContain(`src:${id}#L2-L4`);

    const told = await lessonsForTask(app, { userId: "owner", role: "assistant", spaceId: "shop", task: "退款怎么处理" });
    expect(told).toContain(`经验 mem:${m.id}`);
    expect(told).toContain(`src:${id}#L5-L7`);

    const block = passiveBlock([{ memory: getMemory(app, m.id), score: 0.9 }], "这条消息", true, app);
    expect(block).toContain(`src:${id}#L5-L7`);
    // A replay arm (no app) reads it as it was written.
    expect(passiveBlock([{ memory: getMemory(app, m.id), score: 0.9 }])).toContain(`src:${id}#L2-L4`);

    // The passage itself changed: marked, with no footer (a current memory keeps no passage).
    code("src/refund-search.ts", refund.replace("issueRefund(order.id)", "issueRefund(order.id, true)"));
    const again = (await callTool(ctx, "search", { query: "退款 订单 已支付", scope: "memories" })).text;
    expect(again).toContain(`src:${id}#L2-L4（材料已改）`);
    expect(again).not.toContain("as_cited");
  });
});

describe("which citations of a material changed (GET /api/cite-anchors)", () => {
  it("lists the citations not where they were, with title and lines, only in spaces the reader may read originals of", async () => {
    const a = code("src/refund-list.ts", refund);
    const b = code("src/refund-list2.ts", refund);
    const c = code("src/refund-list3.ts", refund);
    const o = code("deploy/refund.ts", refund, "ops");
    const m = remember(app, { spaceId: "shop", kind: "fact", content: `退款（src:${a}#L2-L4，src:${b}#L5-L6，src:${c}#L1-L1，src:${o}#L2-L4）`, sourceRefs: [`src:${a}#L2-L4`] });
    const holder = `mem:${m.id}`;
    code("src/refund-list.ts", `// 退款\n${refund}`);
    code("src/refund-list2.ts", refund.replace("return null;", "return undefined;"));
    code("deploy/refund.ts", refund.replace("issueRefund(order.id)", "issueRefund(order.id, true)"), "ops");
    deleteSource(app, c);

    const list = holderCiteList(app, holder, null);
    expect(list).toHaveLength(4);
    const by = Object.fromEntries(list.map((x) => [x.sourceId, x]));
    expect(by[a]).toMatchObject({ title: "src/refund-list.ts", uri: "src/refund-list.ts", lines: [2, 4], current: [3, 5], state: "moved" });
    expect(by[b]).toMatchObject({ title: "src/refund-list2.ts", lines: [5, 6], current: null, state: "changed", kept: false });
    expect(by[c]).toMatchObject({ title: null, uri: null, lines: [1, 1], state: "gone" });
    expect(holderCiteList(app, holder, ["shop"]).map((x) => x.sourceId).sort()).toEqual([a, b, c].sort());
    expect(holderCiteList(app, holder, [])).toEqual([]);
    expect(holderCiteList(app, "mem:nothing", null)).toEqual([]);

    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const url = `/api/cite-anchors?holder=${encodeURIComponent(holder)}`;
      const owner = (await server.inject({ url })).json();
      expect(owner.cites).toHaveLength(4);
      // A member who reads the shop's originals sees those of the shop only; someone in no space, none.
      createUser(app, { id: "xiaowang", name: "小王" });
      addMember(app, "shop", "xiaowang", "reader");
      createUser(app, { id: "xiaolin", name: "小林" });
      const as = async (user: string) => server.inject({ url, headers: { authorization: `Bearer ${createApiToken(app, user, "test")}` } });
      const member = await as("xiaowang");
      expect(member.statusCode).toBe(200);
      expect(member.json().cites.map((x: { sourceId: string }) => x.sourceId).sort()).toEqual([a, b, c].sort());
      const outsider = await as("xiaolin");
      expect(outsider.statusCode === 403 || outsider.json().cites.length === 0).toBe(true);
      expect((await server.inject({ url: "/api/cite-anchors" })).statusCode).toBe(400);
    } finally { await server.close(); }
  });
});
