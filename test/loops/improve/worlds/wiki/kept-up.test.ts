import { seqMap } from "../../../../../src/core/seq.ts";
import { describe, expect, it } from "vitest";
import { one } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { importText } from "../../../../../src/context/sources/import.ts";
import { appendToSource, upsertSource } from "../../../../../src/context/sources/store.ts";
import { writePage } from "../../../../../src/context/wiki/store.ts";
import { lineOf, linesMarkdown } from "../../../../../src/loops/improve/worlds/results.ts";
import { mutatePage, said } from "../../../../../src/loops/improve/worlds/mutate.ts";
import { makeChanges, materialsBetween, type UpdateCase } from "../../../../../src/loops/improve/worlds/wiki/changes.ts";
import type { WikiCopy, WikiPage } from "../../../../../src/loops/improve/worlds/wiki/copy.ts";
import type { Answered, Mark } from "../../../../../src/loops/improve/worlds/wiki/exam.ts";
import { together, weeksOf } from "../../../../../src/loops/improve/worlds/wiki/growth.ts";
import type { Placed } from "../../../../../src/loops/improve/worlds/wiki/points.ts";
import { scoreUpdate, updateFigures, updateQuestions, type CaseResult } from "../../../../../src/loops/improve/worlds/wiki/update.ts";
import { worthFigures } from "../../../../../src/loops/improve/worlds/wiki/worth.ts";
import { testApp } from "../../../../helpers.ts";

const page = (slug: string, body: string, aliases?: string[]): WikiPage => ({ slug, meta: { title: slug, kind: "guide", ...(aliases && { aliases }) }, body, cites: [] });
const wiki = (...pages: WikiPage[]): WikiCopy => ({ spaceId: "p", sections: [], pages });

describe("changes made up for a Wiki", async () => {
  const app = await testApp();
  await createSpace(app, { id: "p", name: "项目 A", kind: "project" });
  const texts: Record<string, string> = {
    "退款.md": "# 退款\n\n签收后 7 天内可以自己提退款申请。\n运费由平台承担。",
    "发货.md": "# 发货\n\n如果仓库缺货，订单会在 48 小时后自动取消。\n补货后重新下单。",
    "签到.md": "# 签到\n\n连续签到 30 天送一张券。\n漏签不补。",
    "客服.md": "# 客服\n\n人工客服 9 点上班。\n其余时间留言。",
    // 版本号、同一句里已有的名字、一整段网页、只有时间码的一行，改了都不像话。
    "录音.md": "# 录音\n\n2'15''--3'03''\n没有别的。",
    "版本.md": "# 版本\n\n网关跑在 Node 20 上，网关兼容 Koa 2.x 的插件，支持 `route.json` 和 `deploy.yml`。\n没有别的。",
    "网页.md": `# 网页\n\n<ul><li>${"<b>结算</b>说明很长".repeat(40)}每月 5 号结算</li></ul>\n没有别的。`,
    // 两处写着同一句：改一处，材料自己就对不上了。
    "发票.md": "发票在 3 天内开出。\n\n再说一遍：发票在 3 天内开出。",
  };
  const id = Object.fromEntries(await seqMap(Object.entries(texts), async ([uri, text]) => { await importText(app, "p", { uri, text }); return [uri, (await one<{ id: string }>(app.db, "select id from sources where uri = ?", uri))!.id]; }));
  const write = (slug: string, body: string) => writePage(app, "p", slug, { meta: { title: slug, kind: "guide" }, body });
  await write("退款", `签收后 7 天内能自己退款。[说明](src:${id["退款.md"]}#L3-L3)`);
  await write("发货", `缺货的订单 48 小时后自动取消。[说明](src:${id["发货.md"]}#L3-L3)`);
  await write("签到", `连续签到 30 天会送一张券。[说明](src:${id["签到.md"]}#L3-L3)`);
  await write("客服", `人工客服早上 9 点上班。[说明](src:${id["客服.md"]}#L3-L3)`);
  await write("版本", `网关跑在 Node 20 上，兼容 Koa 2.x 的插件，支持 \`route.json\` 和 \`deploy.yml\`。[说明](src:${id["版本.md"]}#L3-L3)`);
  await write("录音", `录音 2'15''--3'03''。[说明](src:${id["录音.md"]}#L3-L3)`);
  await write("网页", `结算说明很长，每月 5 号结算。[说明](src:${id["网页.md"]}#L3-L3)`);
  await write("发票", `发票 3 天内开出。[说明](src:${id["发票.md"]}#L1-L1)`);
  // 引用了那一行，页面里却没说到那个数。
  await write("运费", `运费的事问客服。[说明](src:${id["退款.md"]}#L4-L4)`);
  const make = (seed: number, count = 4) => makeChanges(app, { spaceId: "p", userId: "owner", count, seed });

  it("changes only what a page does say and the document says once, the same way for the same seed", async () => {
    const seen = new Set<string>();
    for (let seed = 1; seed <= 12; seed++) {
      const cases = await make(seed);
      expect(await make(seed)).toEqual(cases);
      expect(new Set(cases.map(c => c.materials[0].uri)).size).toBe(cases.length);
      for (const { what, page: slug, materials: [m], claims } of cases) {
        seen.add(`${what} ${m.uri} ${slug}`);
        expect(m.spaceId).toBe("p");
        expect(m.text).not.toBe(texts[m.uri]);
        if (what === "reworded") { expect(claims).toEqual([]); expect([texts[m.uri].replace("如果", "假如"), texts[m.uri].replace("可以", "能")]).toContain(m.text); continue; }
        expect(claims[0].cites).toEqual([`src:${id[m.uri]}#L3-L3`]);
        expect(texts[m.uri]).toContain(claims[0].was);
        if (what === "gone") { expect(claims[0].now).toBeNull(); expect(m.text.split("\n").length).toBe(texts[m.uri].split("\n").length - 1); }
        else expect(m.text).toBe(texts[m.uri].replace(claims[0].was!, claims[0].now!));
      }
    }
    expect([...seen].filter(s => /发票|运费|版本|网页|录音/.test(s))).toEqual([]);
    expect(new Set([...seen].map(s => s.split(" ")[0]))).toEqual(new Set(["fact", "gone", "reworded"]));
  });

  it("says what a changed sentence said and says now", () => {
    const m = mutatePage("- 先看一眼。签收后 7 天内可以退。过期不行", "number", 1)!;
    expect(said(m)).toEqual({ was: "签收后 7 天内可以退。", now: `签收后 ${m.to} 天内可以退。` });
  });

  it("finds what a later library has that an earlier one had not, of a chat the lines added", async () => {
    const [then, later] = [await testApp(), await testApp()];
    for (const a of [then, later]) {
      await createSpace(a, { id: "p", name: "项目 A", kind: "project" });
      await importText(a, "p", { uri: "不变.md", text: "一直这样。" });
      await importText(a, "p", { uri: "规则.md", text: "期限 7 天。" });
      await appendToSource(a, { spaceId: "p", uri: "群聊", title: "值班群", kind: "chat", lines: ["小王：早"] });
    }
    await upsertSource(later, { spaceId: "p", uri: "规则.md", title: "规则.md", kind: "note", text: "期限 10 天。" });
    await appendToSource(later, { spaceId: "p", uri: "群聊", title: "值班群", kind: "chat", lines: ["小林：期限改了", "小王：好"] });
    await importText(later, "p", { uri: "新的.md", text: "刚写的。" });
    expect((await materialsBetween(then, later, ["p"])).map(m => [m.uri, m.text]).sort()).toEqual([["新的.md", "刚写的。"], ["规则.md", "期限 10 天。"], ["群聊", "小林：期限改了\n小王：好"]].sort());
  });
});

describe("what became of a Wiki after a change", () => {
  const change: UpdateCase = { id: "u1", what: "fact", materials: [], claims: [{ id: "u1.1", was: "7 天内能退", now: "10 天内能退", cites: ["src:s#L1-L1"] }] };
  const placed = (id: string, ...pages: string[]): Placed => ({ id, claim: "", cites: [], want: "may", confirmed: false, pages, unsure: [] });
  const update = (before: WikiCopy, after: WikiCopy) => ({ before, wiki: after, checked: [{ slug: "a", how: "changed" as const }], corrections: [{ id: "c1", wrong: "周末也能退", right: "周末不能" }], stopped: null, waits: null });

  it("follows the pages where they went, and tells the changed sentence from what should have stayed", () => {
    const before = wiki(page("a", "7 天内能退。[说明](src:s#L1-L1)\n\n先看订单。\n\n再找客服。"), page("b", "发货看这里。"), page("c", "退款要 7 天内。"), page("d", "[说明](src:s#L9-L9)不变。见 [[细则/申请]]。"));
    const after = wiki(page("规则/a", "10 天内能退。[说明](src:s#L1-L1)\n\n先看订单。\n\n再打电话。", ["a"]), page("b", "发货看这一页，周末也能退。"), page("c", "退款要 7 天内。"), page("d", "[说明](omem://spaces/p/sources/文档/版本(二).md#L12-L12)不变。见 [申请](./细则/申请.md)。"), page("e", "新开的一页。"));
    const u = update(before, after), questions = updateQuestions(change, u);
    // 指正只在动过的页里找；行号挪了的页不算动过。
    expect(questions.map(q => [q.wiki.pages.map(p => p.slug), q.points.map(p => p.id)])).toEqual([
      [["a", "b", "c", "d"], ["u1.1:was"]], [["规则/a", "b", "c", "d", "e"], ["u1.1:was", "u1.1:now"]], [["a", "b"], ["c1:wrong"]], [["规则/a", "b", "e"], ["c1:wrong"]]]);
    expect(scoreUpdate(change, u, [[placed("u1.1:was", "a", "c")], [placed("u1.1:was", "c"), placed("u1.1:now", "规则/a")], [placed("c1:wrong")], [placed("c1:wrong", "b")]])).toMatchObject({
      claims: [{ had: ["规则/a", "c"], still: ["c"], put: "place", at: ["规则/a"] }], aside: ["b"], created: ["e"], relapsed: [{ wrong: "周末也能退", pages: ["b"] }],
      // 说旧期限的那一段不算；其余三段里两段没了。
      paragraphs: { of: 3, lost: 2 }, unfinished: null });
    const put = (...at: string[]) => scoreUpdate(change, u, [[placed("u1.1:was", "a")], [placed("u1.1:now", ...at)], [], []]).claims[0].put;
    expect([put("e"), put()]).toEqual(["elsewhere", "nowhere"]);
  });

  it("leaves out of the figures what no page had said, and counts confirming a page as leaving it alone", () => {
    const claim = (had: string[], still: string[], put: "place" | "nowhere" | null) => ({ id: "x", was: "旧", now: put && "新", cites: [], had, still, put, at: [] });
    const result = (o: Partial<CaseResult>) => ({ id: "u", what: "fact" as const, claims: [], aside: [], created: [], paragraphs: { of: 0, lost: 0 }, checked: [], relapsed: [], unsure: 0, unfinished: null, ms: 60_000, tokens: 0, ...o });
    expect(updateFigures([
      result({ claims: [claim(["a"], [], "place"), claim([], [], "nowhere")], checked: [{ slug: "a", how: "changed" }] }),
      // b 也写着旧说法，没有被找出来。
      result({ claims: [claim(["a", "b"], ["b"], null)], aside: ["z"], checked: [{ slug: "a", how: "changed" }] }),
      result({ what: "reworded", checked: [{ slug: "a", how: "confirmed" }, { slug: "b", how: "changed" }, { slug: "c", how: "left" }], paragraphs: { of: 4, lost: 1 } }),
    ])).toEqual({ gone: 0.5, place: 1, elsewhere: 0, nowhere: 0, noticed: 2 / 3, still: 0.5, relapsed: 0, aside: 1 / 3, lost: 0.25, quiet: 2 / 3, left: 1 / 5, created: 0, minutes: 1, tokens: null });
    expect(Object.values(updateFigures([])).every(v => v === null)).toBe(true);
  });
});

describe("weeks of material", () => {
  const day = (n: number, ...materials: [string, "doc" | "chat", string][]) => ({ at: `2026-03-${String(n).padStart(2, "0")}T23:59:00.000Z`, materials: materials.map(([uri, kind, text]) => ({ uri, title: uri, kind, text })) });
  const days = [day(1, ["规则", "doc", "7 天"], ["群", "chat", "一"]), day(3, ["规则", "doc", "8 天"], ["群", "chat", "二"]), day(9, ["规则", "doc", "10 天"])];

  it("are a document as it was in the end and a chat with all that was said, at the week's last day", () => {
    expect(weeksOf(days).map(w => [w.at.slice(8, 10), w.materials.map(m => m.text)])).toEqual([["03", ["8 天", "一\n二"]], ["09", ["10 天"]]]);
    expect(together(days)).toMatchObject({ at: days[2].at, materials: [{ text: "10 天" }, { text: "一\n二" }] });
  });
});

describe("one table for every evaluation", () => {
  const measure = { key: "k", label: "答对率", group: "主分", unit: "share" as const, better: "more" as const };

  it("says a difference is one only when it is larger than a setup's own", () => {
    const verdict = (a: (number | null)[], b: (number | null)[], better: "more" | "less" = "more") => lineOf({ ...measure, better }, [a, b])?.compared[0]?.verdict;
    expect([verdict([0.5, 0.6], [0.8, 0.8]), verdict([0.5, 0.6], [0.8, 0.8], "less"), verdict([0.5, 0.6], [0.6, 0.64]), verdict([0.5], [0.9]), verdict([0.5, 0.5], [0.5]), verdict([null], [0.5]), verdict([null], [null])])
      .toEqual(["better", "worse", "unclear", "once", "same", undefined, undefined]);
    const line = lineOf(measure, [[0.5, 0.7], [null, null]])!;
    expect(linesMarkdown(["旧", "新"], [line])).toContain("| 答对率 | 60.0%（50.0%～70.0%） | 没有 | 没有数 |");
  });

  it("holds the answers against those from the materials alone, question by question", () => {
    const answer = (id: string, mark: Mark | null, from: Answered["from"] = "asked"): Answered => ({ id, from, answer: "答", opened: [], marked: mark && { mark, why: "" }, ms: 2000, tokens: { input: 90, output: 10, cached: null } });
    const alone = [answer("a", "right"), answer("b", "wrong"), answer("c", null), answer("n", "unknown", "none")];
    expect(worthFigures([answer("a", "partly"), answer("b", "right"), answer("c", "right"), answer("n", "wrong", "none")], alone)).toEqual({ asked: 2 / 3, material: null, none: 0, wrong: 0.25, gained: 1 / 3, lost: 2 / 3, tokens: 100, seconds: 2 });
    expect(worthFigures(alone, null)).toMatchObject({ gained: null, lost: null });
  });
});
