import { expect, it } from "vitest";
import { sweepLap, sweepText, type SweepOutput } from "../../../../web/src/modules/wiki/lib/gate.ts";

const drop = (slug: string) => ({ slug, title: slug, verdict: "drop" as const, reason: "过后不会再查", quote: "周三沟通过一次" });
const keep = { verdict: "keep" as const, reason: "", quote: "" };
const once = (found: string[], kept: string[], left: number, missed: string[] = []): SweepOutput => ({
  items: found.map(drop), judged: [...found, ...kept, ...missed], left, gates: Object.fromEntries([...found.map(s => [s, drop(s)]), ...kept.map(s => [s, keep])]) });

it("接着看的几次合成一份清单，只到这一圈开始的那次", () => {
  const lap = sweepLap([once(["e"], ["f"], 0), once([], ["d"], 2), once(["a"], ["b"], 3), once(["old"], [], 0), once(["older"], [], 1)]);
  expect(lap.items!.map(i => i.slug)).toEqual(["a", "e"]);
  expect(sweepText(lap)).toEqual({ title: "看了 5 页，其中 2 页可以不单独成页", hint: "页面都没有动，要不要并、要不要删由你定" });
  // 上一圈看完之后又从头来，还没看完。
  expect(sweepLap([once(["a"], [], 4), once(["old"], [], 0)]).items!.map(i => i.slug)).toEqual(["a"]);
  expect(sweepLap([]).items).toEqual([]);
});

it("没找到、没看完、有几页没判出来都说得出来", () => {
  expect(sweepText(once([], ["a", "b"], 0))).toEqual({ title: "看了 2 页，都该单独成页", hint: "" });
  expect(sweepText(once(["a"], ["b"], 7, ["c"]))).toEqual({ title: "看了 2 页，其中 1 页可以不单独成页", hint: "另有 1 页这次没有判出来；还有 7 页没看；页面都没有动，要不要并、要不要删由你定" });
});
