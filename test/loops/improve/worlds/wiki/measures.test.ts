import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CROWDED_PAGES } from "../../../../../src/context/wiki/store.ts";
import type { Section } from "../../../../../src/context/wiki/outline/schema.ts";
import type { Cite, WikiCopy, WikiPage } from "../../../../../src/loops/improve/worlds/wiki/copy.ts";
import { findPages, scoreExam, scoreFind, type Answered, type Mark, type Question } from "../../../../../src/loops/improve/worlds/wiki/exam.ts";
import { exportPoints, importPoints, readExam, readPoints, saveExam, savePoints } from "../../../../../src/loops/improve/worlds/wiki/files.ts";
import { agreement, byMaterial, byPoint, givenGroups, stability } from "../../../../../src/loops/improve/worlds/wiki/grouping.ts";
import { placePoints, pointsMarkdown, readPointsMarkdown, scorePoints, type Point } from "../../../../../src/loops/improve/worlds/wiki/points.ts";
import { checkShape } from "../../../../../src/loops/improve/worlds/wiki/shape.ts";

const section = (id: string, name = `栏目 ${id}`): Section => ({ id, name, answers: "怎么查", collect: "", skip: "", readers: [], when: name, kind: "guide", folder: id, body: "（开头）" });
const page = (slug: string, o: { title?: string; body?: string; cites?: Cite[]; aliases?: string[]; section?: string; kind?: string } = {}): WikiPage =>
  ({ slug, meta: { title: o.title ?? slug, kind: o.kind ?? "guide", ...(o.aliases && { aliases: o.aliases }), ...(o.section && { section: o.section }) }, body: o.body ?? "", cites: o.cites ?? [] });
const wiki = (pages: WikiPage[], sections = ["a", "b", "c"].map(id => section(id))): WikiCopy => ({ spaceId: "project", sections, pages });
const cite = (source: string, from = 1, to = 3): Cite => ({ source, from, to });
const three = (folder: string) => [1, 2, 3].map(n => page(`${folder}/${n}`));
const good = () => [...three("a"), ...three("b"), ...three("c")];

describe("the hard rules of a directory", () => {
  const faults = (w: WikiCopy) => checkShape(w).map(f => [f.rule, f.at]);

  it("finds nothing wrong with a directory that keeps them", () => {
    // 旧路径、本空间的全称和指向别的空间的链接都不算断链。
    const linked = page("a/1", { body: "[[a/old]]、[[project:b/2|乙]]、[[other:x]]、[说明](wiki:c/3)" });
    expect(checkShape(wiki([linked, page("a/2", { aliases: ["a/old"] }), ...good().slice(2)]))).toEqual([]);
  });

  it("names the pages and the folders for each rule that is broken", () => {
    expect(faults(wiki(good(), [section("a"), section("b")]))).toEqual([["sections", ""], ["unreachable", "c/1"], ["unreachable", "c/2"], ["unreachable", "c/3"]]);
    expect(faults(wiki([...good(), ...three("a/x/y"), ...three("a/x/y/z")]))).toEqual([["depth", "a/x/y/z"]]);
    // 目录说明页不算一页；没写东西的栏目是空目录；下面几层的页算在上一层里。
    expect(faults(wiki([...three("a/x"), ...three("b"), page("b/s/1"), page("b/s/index", { kind: "index" })]))).toEqual([["small", "b/s"], ["small", "c"]]);
    expect(checkShape(wiki([...good(), ...Array.from({ length: CROWDED_PAGES }, (_, i) => page(`a/m${i}`))]))).toEqual([{ rule: "crowded", at: "a", why: `直接放了 ${CROWDED_PAGES + 3} 页，最多 ${CROWDED_PAGES} 页` }]);
    expect(faults(wiki([page("a/1", { title: "退款 期限" }), page("b/1", { title: "退款期限" }), ...good().filter(p => !/^[ab]\/1$/.test(p.slug))], [section("a", "规则"), section("b", "规则"), section("c")])))
      .toEqual([["names", "a"], ["names", "b"], ["names", "a/1"], ["names", "b/1"]]);
    expect(checkShape(wiki([page("a/1", { body: "见 [[a/gone]]" }), ...good().slice(1)]))).toEqual([{ rule: "links", at: "a/1", why: "链接到不存在的页 a/gone" }]);
  });

  it("follows the links from the sections and the folders' own pages, however far", () => {
    const pages = [page("a/1", { body: "[[x]]" }), ...good().slice(1), page("x", { body: "[[y]]" }), page("y"), page("lost", { body: "[[a/1]]" }), page("filed", { section: "b" })];
    expect(checkShape(wiki(pages)).filter(f => f.rule === "unreachable").map(f => f.at)).toEqual(["lost"]);
    expect(checkShape(wiki([...pages, page("index", { kind: "index", body: "[[lost]]" })])).filter(f => f.rule === "unreachable")).toEqual([]);
  });
});

describe("how alike two groupings are", () => {
  const groups = (text: string) => new Map(text.split(" ").map((g, i) => [`t${i}`, g]));

  it("is 1 for the same groups whatever they are called, and 0 for no more than chance", () => {
    expect(agreement(groups("1 1 2 2 3 3"), groups("x x y y z z"))).toBe(1);
    expect(agreement(groups("1 1 2 2"), groups("x y x y"))).toBe(0);
    // 教科书上的例子：六样东西，两组对三组。
    expect(agreement(groups("1 1 1 2 2 2"), groups("1 1 2 2 3 3"))).toBeCloseTo(0.2424, 4);
    expect(agreement(groups("1 1 1"), groups("2 2 2"))).toBe(1);
    expect(agreement(groups("1 2 3"), groups("3 1 2"))).toBe(1);
    expect(agreement(groups("1"), groups("2"))).toBeNull();
  });

  it("goes by the things both have, and says how steady several runs are", () => {
    expect(agreement(groups("1 1 2 2"), new Map([["t0", "x"], ["t1", "x"], ["t3", "y"], ["other", "y"]]))).toBe(1);
    expect(stability([groups("1 1 2 2"), groups("1 1 2 2"), groups("1 2 1 2")])).toBeCloseTo(1 / 3);
    expect(stability([groups("1 1")])).toBeNull();
  });

  it("matches pages of two runs by their materials, or by the points in them", () => {
    const w = wiki([page("a/1", { cites: [cite("s1"), cite("s1", 5, 9), cite("s2")] }), page("b/1", { cites: [cite("s1"), cite("s3")] }), page("c/d/1", { cites: [cite("s2")] })]);
    expect([...byMaterial(w)]).toEqual([["s1", "a"], ["s2", "a"], ["s3", "b"]]);
    const placed = [["p1", "a/1"], ["p2", "c/d/1"], ["p3"]].map(([id, ...pages]) => ({ ...point(id), group: id === "p2" ? undefined : "退款", pages, unsure: [] }));
    expect([...byPoint(placed)]).toEqual([["p1", "a"], ["p2", "c/d"]]);
    expect([...givenGroups(placed)]).toEqual([["p1", "退款"], ["p3", "退款"]]);
  });
});

const point = (id: string, o: Partial<Point> = {}): Point => ({ id, claim: `说法 ${id}`, cites: [`src:s-${id}#L1-L2`], want: "must", confirmed: true, ...o });

describe("the points", () => {
  it("go out to be ticked off and come back as they stand there", async () => {
    const points = [point("p1", { confirmed: false, group: "退款" }), point("p2", { want: "no", confirmed: false, claim: "某次开会\n定的时间" }), point("p3", { want: "may" })];
    const text = await pointsMarkdown(points, c => c.source === "s-p1" ? "签收后 7 天内\n可以退" : null);
    expect(text).toContain("## 必写\n\n- [ ] `p1` 说法 p1（分类：退款）\n  - src:s-p1#L1-L2：签收后 7 天内 可以退\n\n## 可写");
    expect(readPointsMarkdown(text, points)).toEqual([points[0], points[2], { ...points[1], claim: "某次开会 定的时间" }]);
    // 勾上、改说法、改分类、挪到别的标题下、删掉一条；Windows 的换行也认。
    const edited = text.replace("- [ ] `p1` 说法 p1（分类：退款）", "- [x] `p1` 7 天内能退（分类：期限）").replace(/- \[x\] `p3`.*\n.*\n?/, "").replace("## 不该写", "## 可写").replaceAll("\n", "\r\n");
    expect(readPointsMarkdown(edited, points)).toEqual([{ ...points[0], claim: "7 天内能退", group: "期限", confirmed: true }, { ...points[1], claim: "某次开会 定的时间", want: "may" }]);
    expect(() => readPointsMarkdown("## 必写\n- [x] `p9` 谁加的", points)).toThrow("第 2 行读不出是哪一条");
    expect(() => readPointsMarkdown("## 必写\n- [x] `p1` 一\n- [x] `p1` 二", points)).toThrow("p1 写了两次");
  });

  it("are looked for in the pages that could have them, and counted by what a person confirmed", async () => {
    const pages = [page("a/1", { body: "签收后七天内可以自己退，例外由主管批准", cites: [cite("s-p1")] }), page("a/2", { body: "主管批准例外" }), ...Array.from({ length: 30 }, (_, i) => page(`b/${i}`, { body: "别的事情" })), page("a/index", { kind: "index", body: "主管批准例外" })];
    const points = [point("p1", { claim: "七天内能退款" }), point("p2", { claim: "例外要主管批准" }), point("p3", { want: "no", claim: "主管批准过一次" }), point("p4", { claim: "没写的", confirmed: false }), point("p5", { claim: "说不准的主管" })];
    const asked: string[] = [];
    const placed = await placePoints(wiki(pages), points, async (p, some) => {
      asked.push(...some.map(s => `${s.id} ${p.slug}`));
      return some.map(s => s.id === "p5" ? null : p.slug === "a/2" ? s.id !== "p1" : p.slug === "a/1" && ["p1", "p2"].includes(s.id));
    });
    // 不会拿每一条去问每一页，目录说明页也不问。
    expect(asked.length).toBeLessThan(points.length * 7);
    expect(asked).toContain("p1 a/1");
    expect(asked.some(a => a.endsWith("index"))).toBe(false);
    expect(scorePoints(placed)).toEqual({ must: { total: 3, written: 2, missing: ["p5"] }, no: { total: 1, written: ["p3"] }, repeated: [{ id: "p2", pages: ["a/1", "a/2"] }], unconfirmed: 1, unsure: ["p5"] });
  });
});

const question = (id: string, o: Partial<Question> = {}): Question => ({ id, question: `${id}？`, answer: "是", cites: ["src:s1#L2-L2"], from: "asked", ...o });

describe("the exam", () => {
  it("counts a question nothing answers as right only when it was said not to be known", () => {
    const answered = (from: Question["from"], mark: Mark | null): Answered => ({ id: "q", from, answer: "答", opened: [], marked: mark && { mark, why: "" }, ms: 1, tokens: null });
    const score = scoreExam([answered("asked", "right"), answered("asked", "partly"), answered("asked", "unknown"), answered("asked", null), answered("none", "unknown"), answered("none", "wrong")]);
    expect(score.asked).toEqual({ total: 4, right: 1, partly: 1, wrong: 0, unknown: 1, unmarked: 1, rate: 1 / 3 });
    expect(score.none).toMatchObject({ right: 1, wrong: 1, rate: 0.5 });
    expect(score.material).toMatchObject({ total: 0, rate: null });
  });

  it("asks which page to open only for what is written, and takes any page that cites those lines", async () => {
    const w = wiki([page("a/1", { cites: [cite("s1", 1, 2)] }), page("a/2", { cites: [{ source: "s1", from: null, to: null }] }), page("b/1", { cites: [cite("s1", 3, 4), cite("s2")] })]);
    const asked: string[] = [], questions = [question("q1"), question("q2", { cites: ["src:s2#L1"] }), question("q3", { cites: ["src:s9#L1-L1"] }), question("q4", { from: "none", cites: [] }), question("q5")];
    const found = await findPages(w, questions, async some => { asked.push(...some.map(q => q.id)); return some.map(q => q.id === "q1" ? ["b/1", "x", "a/2", "a/1"] : q.id === "q2" ? ["b/1"] : null); });
    expect(asked).toEqual(["q1", "q2", "q5"]);
    expect(found.map(f => [f.id, f.right])).toEqual([["q1", ["a/1", "a/2"]], ["q2", ["b/1"]], ["q3", []], ["q5", ["a/1", "a/2"]]]);
    expect(scoreFind(found)).toEqual({ total: 4, first: 0.5, top: 1, nowhere: 1, unanswered: 1 });
  });
});

it("keeps the points and the exam of a frozen library beside it", async () => {
  const evals = mkdtempSync(join(tmpdir(), "omem-evals-"));
  expect([readPoints(evals, "w1"), readExam(evals, "w1")]).toEqual([[], { questions: [], conversations: [] }]);
  savePoints(evals, "w1", [point("p1")]);
  saveExam(evals, "w1", { questions: [question("q1")], conversations: ["c1"] });
  expect([readPoints(evals, "w1"), readExam(evals, "w1").conversations]).toEqual([[point("p1")], ["c1"]]);
  const file = await exportPoints(evals, "w1", () => null);
  writeFileSync(file, readFileSync(file, "utf8").replace("- [x] `p1` 说法 p1", "- [ ] `p1` 换个说法"));
  importPoints(evals, "w1");
  expect(readPoints(evals, "w1")).toEqual([point("p1", { claim: "换个说法", confirmed: false })]);
  expect(() => savePoints(evals, "w1", [point("p1", { group: "带（括号）" })])).toThrow();
  expect(() => readPoints(evals, "../w1")).toThrow("冻结库的 id 不对");
});
