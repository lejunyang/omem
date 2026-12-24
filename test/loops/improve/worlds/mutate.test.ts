import { describe, expect, it } from "vitest";
import type { Finding } from "../../../../src/context/wiki/verify.ts";
import { catches, MUTATIONS, mutatePage, scoreChecks, type Mutation } from "../../../../src/loops/improve/worlds/mutate.ts";

const PAGE = `签收 7 天内可以自己申请退款，超过后找主管批准。[退款说明](src:s1#L3-L5)

## 第 2 类情况

- 已经开票的不能直接退。[开票](src:s2#L10)功能可能不同。

1. 先查 \`refund-api\` 的返回。
2. 再看 \`order-worker\` 有没有重试。
3. 最后找值班的人。

\`\`\`sh
curl example.test/refunds?limit=50
\`\`\`
`;
const finding = (quote: string): Finding => ({ quote, kind: "cite", problem: "和材料对不上", basis: "src:s1#L3" });
const rest = ({ body, line, after }: Mutation) => body.split("\n").toSpliced(line - 1, after.split("\n").length);

describe("a page with one thing made wrong", () => {
  it("changes only the line it says it changed, and the same seed changes the same thing", () => {
    for (const kind of MUTATIONS) for (let seed = 0; seed < 20; seed++) {
      const m = mutatePage(PAGE, kind, seed)!;
      expect(m, kind).toEqual(mutatePage(PAGE, kind, seed));
      expect(m.body, kind).not.toBe(PAGE);
      expect(m.before, kind).toBe(PAGE.split("\n").slice(m.line - 1, m.line - 1 + m.before.split("\n").length).join("\n"));
      expect(rest(m), kind).toEqual(PAGE.split("\n").toSpliced(m.line - 1, m.before.split("\n").length));
    }
  });

  it("changes what a reader could check: not headings, list numbers, link targets or code", () => {
    const seen = (kind: (typeof MUTATIONS)[number]) => [...new Set(Array.from({ length: 60 }, (_, seed) => { const m = mutatePage(PAGE, kind, seed)!; return `${m.line}:${m.from}`; }))].sort();
    expect(seen("number")).toEqual(["1:7"]);
    expect(seen("negation")).toEqual(["5:不能"]);
    expect(seen("cite")).toEqual(["1:#L3-L5", "5:#L10"]);
    expect(seen("name")).toEqual(["7:refund-api", "8:order-worker"]);
    expect(mutatePage(PAGE, "negation", 1)!.after).toBe("- 已经开票的能直接退。[开票](src:s2#L10)功能可能不同。");
    const cite = mutatePage(PAGE, "cite", 0)!, [from, to] = /#L(\d+)(?:-L(\d+))?/.exec(cite.to)!.slice(1).map(Number);
    expect(from).toBeGreaterThan(5);
    if (cite.line === 1) expect(to - from).toBe(2);
    const steps = mutatePage(PAGE, "steps", 3)!;
    expect(steps.after.split("\n").map(l => l[0])).toEqual(steps.before.split("\n").map(l => l[0]));
    expect(steps.after.split("\n").map(l => l.slice(3)).reverse()).toEqual(steps.before.split("\n").map(l => l.slice(3)));
  });

  it("takes the names it is given, and gives nothing where there is nothing to change", () => {
    const m = mutatePage("由小王批准，再由小林核对。", "name", 5, ["小王", "小林", "小周"])!;
    expect(["小王", "小林"]).toContain(m.from);
    expect(m.to).not.toBe(m.from);
    for (const kind of MUTATIONS) expect(mutatePage("## 概览\n\n先看 [[guide/start|入门]]，问能不能退。", kind, 1), kind).toBeNull();
  });

  it("counts a wrong place as found only by a finding on that sentence, and a wrong fact on an unchanged page as a false alarm", () => {
    const number = mutatePage(PAGE, "number", 1)!, cite = [...Array(20).keys()].map(seed => mutatePage(PAGE, "cite", seed)!).find(m => m.line === 1)!;
    expect(catches(number, finding(number.after))).toBe(true);
    expect(catches(number, finding(`签收 ${number.to} 天内可以自己申请退款`))).toBe(true);
    expect(catches(number, finding("已经开票的不能直接退"))).toBe(false);
    // The citation stands after the full stop; the sentence it is for is what a checker quotes.
    expect(catches(cite, finding("签收 7 天内可以自己申请退款，超过后找主管批准。"))).toBe(true);
    const steps = mutatePage(PAGE, "steps", 1)!;
    expect(catches(steps, finding(steps.after.split("\n")[1]))).toBe(true);
    const good = { verdict: "ok" as const, findings: [] }, wrong = (quote: string) => ({ verdict: "wrong" as const, findings: [finding(quote)] });
    expect(scoreChecks([
      { mutation: number, result: wrong(number.after) }, { mutation: number, result: wrong("已经开票的不能直接退") }, { mutation: number, result: { verdict: "unchecked", findings: [] } },
      { mutation: cite, result: good }, { mutation: null, result: good }, { mutation: null, result: wrong("随便一句") }, { mutation: null, result: { verdict: null, findings: [] } },
    ])).toEqual({ kinds: { number: { caught: 1, missed: 1, unchecked: 1 }, cite: { caught: 0, missed: 1, unchecked: 0 } }, good: { pages: 3, falseAlarms: 1, unchecked: 1 } });
  });
});
