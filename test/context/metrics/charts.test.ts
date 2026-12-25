import { describe, expect, it } from "vitest";
import { dialTicks, rungUnit } from "../../../packages/plugin-sdk/charts.ts";

describe("countable units in charts", () => {
  it("a rung is one unit while the largest value can be counted, else a round number of units", () => {
    expect(rungUnit(14, true)).toBe(1);
    expect(rungUnit(45, true)).toBe(1);
    // The largest column gets about half to all of 45 rungs.
    expect(rungUnit(168, true)).toBe(5);
    expect(rungUnit(60, true)).toBe(2);
    expect(rungUnit(2300, true)).toBe(100);
    for (const top of [46, 99, 168, 731, 12_000, 3.4e6]) {
      const u = rungUnit(top, true);
      expect(top / u).toBeLessThanOrEqual(45);
      expect(top / u).toBeGreaterThan(45 / 2.5 - 1e-9);
      expect(String(u)).toMatch(/^[125]0*$/);
    }
    // Rates may take a fraction; whole counts never do.
    expect(rungUnit(4.6, false)).toBe(0.2);
    expect(rungUnit(3, true)).toBe(1);
    expect(rungUnit(0, true)).toBe(1);
  });

  it("a dial shares out a hundred ticks, every part above zero getting at least one", () => {
    expect(dialTicks([341, 97, 30, 14])).toEqual([71, 20, 6, 3]);
    expect(dialTicks([1, 1, 1])).toEqual([34, 33, 33]);
    const tiny = dialTicks([9990, 5, 5]);
    expect(tiny.reduce((a, b) => a + b, 0)).toBe(100);
    expect(tiny[1]).toBe(1);
    expect(tiny[2]).toBe(1);
    expect(dialTicks([0, 0])).toEqual([0, 0]);
    expect(dialTicks([5, 0, -2])).toEqual([100, 0, 0]);
  });
  it("折线是曲线，但不会冲过数据点：两个 0 之间不低于 0，峰值不被画高", async () => {
    const { curve } = await import("../../../packages/plugin-sdk/charts.ts");
    const pts: [number, number][] = [[0, 100], [10, 100], [20, 20], [30, 100], [40, 100], [50, 60]];
    const d = curve(pts);
    expect(d.startsWith("M0.0,100.0")).toBe(true);
    const segments = [...d.matchAll(/C([\d.-]+),([\d.-]+) ([\d.-]+),([\d.-]+) ([\d.-]+),([\d.-]+)/g)].map((m) => m.slice(1).map(Number));
    expect(segments).toHaveLength(pts.length - 1);
    // Every segment ends on a data point, and its control points stay between the two values it joins.
    segments.forEach(([, c1y, , c2y, x, y], i) => {
      expect([x, y]).toEqual(pts[i + 1]);
      const lo = Math.min(pts[i][1], pts[i + 1][1]), hi = Math.max(pts[i][1], pts[i + 1][1]);
      for (const c of [c1y, c2y]) { expect(c).toBeGreaterThanOrEqual(lo - 0.05); expect(c).toBeLessThanOrEqual(hi + 0.05); }
    });
    expect(curve([[0, 1], [5, 2]])).toBe("M0.0,1.0 L5.0,2.0");
  });

  it("标注：发生的事不把折线断开，挤在一起的字错成几行；换了口径的那种仍然断开", async () => {
    const { cartesian } = await import("../../../packages/plugin-sdk/charts/cartesian.ts");
    // Just enough of a document to draw into.
    class El { attrs: Record<string, string> = {}; kids: (El | string)[] = []; style = {}; dataset = {}; classList = { add() {}, remove() {}, toggle() {} };
      setAttribute(k: string, v: unknown) { this.attrs[k] = String(v); } getAttribute(k: string) { return this.attrs[k] ?? null; } append(...k: (El | string)[]) { this.kids.push(...k); } appendChild(k: El) { this.kids.push(k); return k; } addEventListener() {} getBoundingClientRect() { return { width: 0 }; }
      set textContent(t: string) { this.kids = [t]; } set className(c: string) { this.attrs.class = c; } }
    const doc = { createElement: () => new El(), createElementNS: () => new El(), createTextNode: (t: string) => t } as unknown as Document;
    const all = (e: El): El[] => [e, ...e.kids.filter((k): k is El => k instanceof El).flatMap(all)];
    const labels = Array.from({ length: 10 }, (_, k) => `2026-03-${String(k + 1).padStart(2, "0")}`);
    const draw = (marks: object[]) => (cartesian(doc, { kind: "line", labels, series: [{ name: "访问", values: labels.map((_, k) => k * 3 + 2) }], marks } as never, 400) as unknown as El[]).flatMap(all);
    // The line is one path; every stretch of it starts with an M.
    const curves = (els: El[]) => els.find((e) => e.attrs.d && e.attrs.fill === "none")!.attrs.d.split("M").length - 1;
    const at = (els: El[], text: string) => Number(els.find((e) => e.kids[0] === text)!.attrs.y);
    const plain = draw([]), events = draw([{ label: labels[4], text: "新页面全量上线", on: true, joined: true }, { label: labels[5], text: "发布公告", on: true, joined: true }]), changed = draw([{ label: labels[5], text: "换了口径" }]);
    expect(curves(plain)).toBe(1);
    expect(curves(events)).toBe(1);
    expect(curves(changed)).toBe(2);
    expect(at(events, "新页面全量上线")).not.toBe(at(events, "发布公告"));
  });
});
