import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { Materials } from "../../../../src/context/search/vectors/materials.ts";
import { DEFAULT_ROUTES, mergePlans, routeWeights } from "../../../../src/context/search/plan/plan.ts";
import { searchScope } from "../../../../src/context/search/plan/scope.ts";
import { search, type SearchOptions } from "../../../../src/context/search/search.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { testApp } from "../../../helpers.ts";

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

describe("检索方式", () => {
  it("一层盖一层，只盖写了的那几项", () => {
    const merged = mergePlans(
      { routes: { uses: false }, kinds: { chat: { max: 3, days: 30 }, code: false }, rerank: 40 },
      undefined,
      { kinds: { chat: { days: 7 }, code: { weight: 2 } }, here: 1.3 },
      { rerank: false },
    );
    expect(merged).toEqual({ routes: { uses: false }, kinds: { chat: { max: 3, days: 7 }, code: { weight: 2 } }, rerank: false, here: 1.3 });
    // 没说份数，就还是不查。
    expect(mergePlans({ kinds: { chat: false } }, { kinds: { chat: { max: 3 } } }).kinds).toEqual({ chat: { weight: 0, max: 3 } });
    expect(routeWeights({ uses: false, asks: 1, vector: true })).toEqual({ ...DEFAULT_ROUTES, uses: 0, asks: 1 });
  });

  describe("落到一次检索上", () => {
    let app: App;
    const source = async (kind: string, uri: string, days = 0, spaceId = "personal") => {
      const s = await upsertSource(app, { spaceId, kind: kind as "doc", uri, title: `退款说明 ${uri}`, text: `退款要先核对订单，这一份是 ${uri}。` });
      if (days) await run(app.db, "update sources set updated_at = ? where id = ?", ago(days), s.id);
      return s.id;
    };
    const found = async (o: Partial<SearchOptions> = {}) =>
      (await search(app, "退款", { userId: "owner", limit: 20, rerank: false, ...o })).map(h => h.type === "chunk" ? h.uri! : h.type === "page" ? h.path! : h.type);
    beforeAll(async () => {
      app = await testApp();
      app.config.embeddings.provider = "none";
      await createSpace(app, { id: "shop", name: "项目甲", kind: "project" });
      await source("doc", "new.md");
      await source("doc", "old.md", 100);
      await source("chat", "chat:1", 40);
      await source("work", "work/关注/案例.md");
      await source("work", "work/周报.md");
      await source("doc", "there.md", 0, "shop");
      await writePage(app, "personal", "guide/refund", { meta: { title: "退款指南", summary: "退款怎么办。" }, body: "退款先查订单。" }, { commit: false });
      await writePage(app, "personal", "cases/refund", { meta: { title: "退款失败一例", summary: "退款没到账。" }, body: "退款卡在对账。" }, { commit: false });
      await remember(app, { spaceId: "personal", kind: "fact", subject: "退款", content: "退款当天到账" });
    });
    afterAll(() => app.db.close());

    it("只查点名的那几类，小类和大类都能点", async () => {
      expect((await found({ only: ["doc"] })).sort()).toEqual(["new.md", "old.md", "there.md"]);
      expect((await found({ only: ["pages"] })).sort()).toEqual(["cases/refund", "guide/refund"]);
      expect((await found({ only: ["cases"] })).sort()).toEqual(["cases/refund", "work/关注/案例.md"]);
      expect((await found({ only: ["sources"] })).length).toBe(6);
      expect((await found()).length).toBe(9);
    });

    it("不查的一类不出现，小类另说的照小类", async () => {
      const without = await found({ kinds: { chat: false, pages: false } });
      expect(without).not.toContain("chat:1");
      expect(without).not.toContain("guide/refund");
      expect(await found({ only: ["work"], kinds: { work: false, cases: { weight: 1 } } })).toEqual(["work/关注/案例.md"]);
    });

    it("太旧的不进候选，也就占不了别的名额", async () => {
      expect((await found({ only: ["doc"], kinds: { doc: { days: 30 } } })).sort()).toEqual(["new.md", "there.md"]);
      expect(await found({ only: ["chat"], kinds: { chat: { days: 30 } } })).toEqual([]);
      expect(await found({ only: ["chat"], kinds: { chat: { days: 60 } } })).toEqual(["chat:1"]);
      expect((await found({ only: ["doc", "chat"], since: ago(50) })).sort()).toEqual(["chat:1", "new.md", "there.md"]);
      await run(app.db, "update search_rows set at = ? where item = 'personal/guide/refund'", ago(50));
      expect(await found({ only: ["pages"], since: ago(30) })).toEqual(["cases/refund"]);
    });

    it("群聊按那一段里最晚的一条消息算，不按群最后更新的时间", async () => {
      const said = (days: number) => Array.from({ length: 60 }, (_, i) =>
        `[${ago(days).slice(0, 16).replace("T", " ")}] 小王: 第 ${i} 条，退款先看订单状态，再看有没有进行中的售后单，都没有才去对账。`);
      await upsertSource(app, { spaceId: "shop", kind: "chat", uri: "chat:busy", title: "退款群", text: [...said(180), ...said(1)].join("\n") });
      const from = async (o: Partial<SearchOptions> = {}) =>
        Math.min(...(await search(app, "退款", { userId: "owner", spaces: ["shop"], only: ["chat"], limit: 20, rerank: false, perSource: 0, ...o })).map(h => h.lineStart!));
      expect(await from()).toBeLessThan(30);
      expect(await from({ kinds: { chat: { days: 30 } } })).toBeGreaterThan(30);
    });

    it("份数、条数、新旧和本空间", async () => {
      expect((await found({ kinds: { memory: { weight: 5 } } }))[0]).toBe("memory");
      expect((await found({ kinds: { pages: { weight: 5 }, cases: { weight: 9 } } })).slice(0, 3)).toEqual(["cases/refund", "work/关注/案例.md", "guide/refund"]);
      const capped = await found({ kinds: { sources: { max: 2 } } });
      expect(capped.filter(u => u.includes(".md") || u.includes("chat:"))).toHaveLength(2);
      // 点名要查的不受条数限制。
      expect((await found({ only: ["doc"], kinds: { doc: { max: 1 } } }))).toHaveLength(3);
      expect((await found({ only: ["doc"], home: "shop", here: 3 }))[0]).toBe("there.md");
      const aged = searchScope({ kinds: { doc: { halfLife: 10 } } });
      const hit = (at: string) => ({ type: "chunk" as const, sourceKind: "doc", at, id: "1", spaceId: "personal", title: "", path: "", snippet: "", score: 1, via: [] });
      expect(aged.lean(hit(ago(0)))).toBeCloseTo(1, 2);
      expect(aged.lean(hit(ago(10)))).toBeCloseTo(0.75, 2);
      expect(aged.lean(hit(ago(1000)))).toBeCloseTo(0.5, 2);
    });

    it("向量扫描里问一个片段时用同一套条件", async () => {
      const chunk = async (uri: string) => (await one<{ id: number }>(app.db, "select c.id from chunks c join sources s on s.id = c.source_id where s.uri = ?", uri))!.id;
      const drops = await (await Materials.read(app.db, "personal")).drops(app.db, searchScope({ only: ["cases", "doc"], kinds: { doc: { days: 30 } } }).skip);
      const skipped = async (uri: string) => drops(await chunk(uri));
      expect([await skipped("new.md"), await skipped("old.md"), await skipped("chat:1"), await skipped("work/关注/案例.md"), await skipped("work/周报.md")])
        .toEqual([false, true, true, false, true]);
      expect(searchScope({}).skip).toEqual([]);
    });
  });
});
