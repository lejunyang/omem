import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import type { Candidate } from "../../../../src/context/search/candidates.ts";
import { type PlanPatch, mergePlans } from "../../../../src/context/search/plan/plan.ts";
import { search, type SearchOptions } from "../../../../src/context/search/search.ts";
import { recordUses } from "../../../../src/context/search/uses/uses.ts";
import { embedPending, embedPendingRows, resetEmbedder, setEmbedderForTests } from "../../../../src/context/search/vectors/embeddings.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { testApp } from "../../../helpers.ts";

// 一段话离问题多近，看它里面有哪个词。
const NEAR: [RegExp, number][] = [[/证书过期|连不上网关/, 1], [/网关/, 0.8], [/域名/, 0.6]];
const embedder = { id: "test:whole", async embed(texts: string[]) {
  return texts.map((t) => { const c = NEAR.find(([re]) => re.test(t))?.[1] ?? 0; return new Float32Array([c, Math.sqrt(1 - c * c)]); });
} };
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const MEANT: PlanPatch = { whole: 40, rerank: false, routes: { fts: false, text: false, symbol: false, plugins: false } };

let app: App;
beforeEach(async () => {
  app = await testApp();
  app.config.embeddings.provider = "local";
  setEmbedderForTests(embedder);
});
afterEach(() => { resetEmbedder(); app.db.close(); });
const add = async (uri: string, text: string, kind: "doc" | "code" = "doc") => (await upsertSource(app, { spaceId: "personal", kind, uri, title: uri, text })).id;
const ready = async () => { while (await embedPending(app)) {} while (await embedPendingRows(app)) {} };
const ref = (h: { type: string; id: string; sourceId?: string }) => (h.type === "page" ? h.id : h.sourceId!);
const found = async (o: Partial<SearchOptions> = {}) => (await search(app, "为什么连不上网关", { userId: "owner", only: ["sources", "pages"], ...MEANT, ...o })).map(ref);

describe("按整份排", () => {
  it("材料和页面各排各的，一份只算一次：一份长文档的很多段、很多页都不挤掉别的", async () => {
    const long = await add("long.md", Array.from({ length: 70 }, (_, i) => `## 第 ${i} 节\n\n网关证书过期的第 ${i} 种情况。`).join("\n\n"));
    for (let i = 0; i < 30; i++) await writePage(app, "personal", `p${i}`, { meta: { title: `页面 ${i}` }, body: `网关证书过期，第 ${i} 次。` }, { commit: false });
    const guide = await add("guide.md", "网关：接入步骤。"), domain = await add("domain.md", "域名：怎么解析。");
    await ready();
    let from: Candidate[] = [];
    const list = await found({ limit: 6, record: false, chosenFrom: (l) => { from = l; } });
    expect(list.filter((r) => !r.startsWith("personal/"))).toEqual([long, guide, domain]);
    expect(list.filter((_, i) => i % 2 === 0)).toEqual([long, guide, domain]);
    expect(from[0]).toMatchObject({ ref: `src:${long}`, lanes: { 语义: 0 } });
    expect(from.find((c) => c.ref === `src:${guide}`)!.lanes).toEqual({ 语义: 1 });
    // 平时按段排：长文档的几段和页面在前，别的材料排不进来。
    expect(await found({ limit: 6, whole: undefined })).not.toContain(guide);
  });

  it("每样只取前几份", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await add(`${i}.md`, `网关证书过期的第 ${i} 种情况。`));
    await ready();
    expect(await found({ whole: 2 })).toEqual(ids.slice(0, 2));
    expect(await found()).toEqual(ids);
  });

  it("一类可以只由其中一路找：代码只在以前用过时才来", async () => {
    const code = await add("gateway.ts", "// 网关证书过期\nexport const a = 1;", "code"), doc = await add("cert.md", "网关证书过期时先换证书。");
    await recordUses(app, { runId: "r1", userId: "owner", conversationId: null, origin: "rule:r1", texts: ["域名"], cited: [code], opened: [] });
    await ready();
    const kinds = { code: { routes: ["uses"] } } as const, usesFrom = { origin: "rule:r1", near: 0 };
    expect((await found()).sort()).toEqual([code, doc].sort());
    expect(await found({ kinds, routes: { ...MEANT.routes, uses: false } })).toEqual([doc]);
    expect((await found({ kinds, usesFrom })).sort()).toEqual([code, doc].sort());
    // 份数照样算：以往用过算两份，就排到前面。
    expect(await found({ kinds, usesFrom, routes: { ...MEANT.routes, uses: 2 } })).toEqual([code, doc]);
    expect(await found({ kinds: { code: false }, usesFrom })).toEqual([doc]);
  });

  it("新旧可以从收进来那天算，也可以按过去的一天算", async () => {
    const grown = await add("grown.md", "网关证书过期时先换证书。"), fresh = await add("fresh.md", "网关：接入步骤。");
    await run(app.db, "update sources set captured_at = ? where id = ?", ago(60), grown);
    await ready();
    const by = (sources: object, o: Partial<SearchOptions> = {}) => found({ kinds: { sources }, ...o });
    expect(await by({ halfLife: 7 })).toEqual([grown, fresh]);
    expect(await by({ halfLife: 7, added: true })).toEqual([fresh, grown]);
    expect(await by({ halfLife: 7, added: true }, { now: ago(60) })).toEqual([grown, fresh]);
  });

  it("排名次以前再核对一遍：去掉的不占名次，换掉的照换过的给", async () => {
    const [first, second] = [await add("1.md", "网关证书过期时先换证书。"), await add("2.md", "网关：接入步骤。")];
    await ready();
    let from: Candidate[] = [];
    const hits = await search(app, "为什么连不上网关", { userId: "owner", only: ["sources"], ...MEANT, record: false, chosenFrom: (l) => { from = l; },
      admit: (some) => some.filter((h) => h.sourceId !== first).map((h) => ({ ...h, later: true })) });
    expect(hits.map((h) => [h.sourceId, h.later])).toEqual([[second, true]]);
    expect(from.map((c) => c.lanes)).toEqual([{ 语义: 0 }]);
  });

  it("一层盖一层时也盖得住", () => {
    expect(mergePlans({ whole: 40 }, { here: 1.3 })).toEqual({ whole: 40, here: 1.3 });
    expect(mergePlans({ whole: 40 }, { whole: 20 }).whole).toBe(20);
  });
});
