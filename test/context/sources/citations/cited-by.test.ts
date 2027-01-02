import { afterEach, describe, expect, it } from "vitest";
import "../../../../src/main.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import type { App } from "../../../../src/core/app.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { setRange } from "../../../../src/context/shared/range.ts";
import { citingThese } from "../../../../src/context/sources/links/cited-by.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { enableDefinitions, testApp } from "../../../helpers.ts";

const apps: App[] = [];
afterEach(() => { syncModules({}); for (const app of apps.splice(0)) app.db.close(); });
async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.rerank.enabled = false;
  await createSpace(app, { id: "team", name: "项目甲", kind: "project" });
  await enableDefinitions(app, "team");
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "team", "lin", "reader");
  const save = (kind: "doc" | "chat" | "work", uri: string, text: string, spaceId = "team") => upsertSource(app, { spaceId, kind, uri, title: uri.split("/").pop()!.replace(".md", ""), text });
  const doc = await save("doc", "doc:plan", "退款先查订单\n期限是三天\n对账看流水");
  const page = async (slug: string, ref: string, space = "team") => { await writePage(app, space, slug, { meta: { title: slug.split("/").pop()! }, body: `写在这里[依据](src:${ref})。` }, { commit: false }); return `${space}/${slug}`; };
  const define = (name: string, ref: string, spaceId = "team") => save("work", `work/数据/口径/系统/${name}.md`, `# ${name}\n- 种类：指标\n\n照这里算[依据](src:${ref})。`, spaceId);
  const citing = async (from: number, to: number, o: { readers?: string[]; spaces?: string[]; source?: { id: string; kind: string }; most?: number } = {}) =>
    (await citingThese(app, o.readers ?? ["owner"], o.spaces ?? null, [{ source: o.source?.id ?? doc.id, kind: o.source?.kind ?? "doc", from, to }], o.most ?? 9))[0].map(c => c.id);
  return { app, doc, save, page, define, citing };
}

describe("哪些页面和口径引用了这几行", () => {
  it("只算行段有重叠的，引得准的在前，搜索结果里每条最多写两个，照着就打得开", async () => {
    const { app, doc, page, define, citing } = await setup();
    const term = await page("refund/term", `${doc.id}#L2`), all = await page("refund/all", `${doc.id}#L1-L3`);
    await page("refund/whole", doc.id);
    const def = await define("退款时长", `${doc.id}#L2-L2`);
    expect(await citing(2, 2)).toEqual([def.id, term, all]);
    expect(await citing(3, 3)).toEqual([all]);
    expect(await citing(2, 2, { most: 2 })).toHaveLength(2);
    const ctx: ToolContext = { app, actor: "agent", userId: "owner", runId: null, spaceId: "team", spaces: ["team"], tools: new Set(["search", "read_source", "read_page"]) };
    const shown = async (patch: Partial<ToolContext> = {}) => /（引用了这几行：.*）/.exec((await callTool({ ...ctx, ...patch }, "search", { query: "退款期限", kinds: ["doc"] })).text)?.[0];
    expect(await shown()).toBe(`（引用了这几行：口径 src:${def.id}「退款时长」、页面 ${term}「term」）`);
    expect((await callTool(ctx, "read_page", { page: term })).text).toContain("写在这里");
    expect(await shown({ tools: new Set(["search", "read_source"]) })).toBe(`（引用了这几行：口径 src:${def.id}「退款时长」）`);
    // 回放时说不准当时有哪些页面引用着它。
    expect(await shown({ view: { asOf: "2099-01-01T00:00:00.000Z", cache: new Map() } })).toBeUndefined();
  });

  it("读者看不到的、这一轮范围之外的、关掉的种类都不列", async () => {
    const { app, doc, page, define, citing } = await setup();
    const open = await page("refund/term", `${doc.id}#L2`), mine = await page("notes/term", `${doc.id}#L2`, "personal");
    const person = await page("people/wang", `${doc.id}#L2`);
    const def = await define("退款时长", `${doc.id}#L2`);
    expect((await citing(2, 2)).sort()).toEqual([def.id, open, mine, person].sort());
    expect((await citing(2, 2, { readers: ["owner", "lin"] })).sort()).toEqual([def.id, open, person].sort());
    expect((await citing(2, 2, { spaces: ["personal"] }))).toEqual([mine]);
    await setRange(app, "owner", "page", mine, "private");
    expect(await citing(2, 2, { readers: ["lin"] })).not.toContain(mine);
    syncModules({ context: { disabled: ["people", "definitions"] } });
    expect(await citing(2, 2, { spaces: ["team"] })).toEqual([open]);
    syncModules({});
    // 没发布、又不在收口径的空间里的草稿不当作口径。
    const draft = await define("草稿", `${doc.id}#L2`, "personal");
    expect(await citing(2, 2)).not.toContain(draft.id);
  });

  it("材料改过以后，还在的那几行照新的位置算，改掉的不算；群聊只增不改，一直算", async () => {
    const { doc, save, page, define, citing } = await setup();
    const term = await page("refund/term", `${doc.id}#L2`), check = await page("refund/check", `${doc.id}#L3`), def = await define("退款时长", `${doc.id}#L2`);
    await new Promise(done => setTimeout(done, 5));
    await save("doc", "doc:plan", "新加的一行\n退款先查订单\n期限是三天\n对账改看账单");
    expect(await citing(2, 3)).toEqual([term]);
    expect(await citing(1, 4)).not.toContain(check);
    expect(await citing(1, 4)).not.toContain(def.id);
    const chat = await save("chat", "chat:refund", "[2026-12-01 10:00] 小王: 期限改成五天");
    const said = await page("refund/said", `${chat.id}#L1`), rule = await define("退款期限", `${chat.id}#L1`);
    await new Promise(done => setTimeout(done, 5));
    await save("chat", "chat:refund", "[2026-12-01 10:00] 小王: 期限改成五天\n[2026-12-02 10:00] 小林: 好");
    expect((await citing(1, 2, { source: { id: chat.id, kind: "chat" } })).sort()).toEqual([rule.id, said].sort());
  });
});
