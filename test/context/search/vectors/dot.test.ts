import { afterEach, describe, expect, it, vi } from "vitest";
import { Nearness } from "../../../../src/context/search/vectors/dot.ts";

// 固定的随机数。
let state = 7;
const random = () => { state = Math.imul(state ^ (state >>> 15), 2246822519) + 0x6d2b79f5 | 0; return ((state ^ (state >>> 13)) >>> 0) / 4294967296; };
const query = (dims: number) => Float32Array.from({ length: dims }, () => random() * 2 - 1);
const stored = (dims: number, rows: number) => ({ codes: Int8Array.from({ length: dims * rows }, () => Math.round(random() * 254) - 127), scales: Float32Array.from({ length: rows }, () => 0.001 + random() / 100) });
/** 一维一维老实乘。 */
const plain = (q: Float32Array, codes: Int8Array, scales: Float32Array, from: number, to: number) => Array.from({ length: to - from }, (_, n) => {
  let sum = 0;
  for (let k = 0; k < q.length; k++) sum += codes[(from + n) * q.length + k] * q[k];
  return sum * scales[from + n];
});
/** 准的分数和老实乘的一字不差；成批算的不低于它，也只高出满分的万分之几。 */
function right(one: Nearness, q: Float32Array, { codes, scales }: ReturnType<typeof stored>, from: number, to: number) {
  const most = Array.from(one.atMost(codes, scales, from, to).subarray(0, to - from)), want = plain(q, codes, scales, from, to);
  const full = 127 * q.reduce((a, b) => a + Math.abs(b), 0) * Math.max(...scales);
  expect(want.map((_, n) => one.exact(codes, scales, from + n))).toEqual(want);
  for (const [n, w] of want.entries()) { expect(most[n]).toBeGreaterThanOrEqual(w); expect(most[n] - w).toBeLessThanOrEqual(full * 3e-4); }
}

afterEach(() => { vi.restoreAllMocks(); vi.resetModules(); });

describe("存下的向量和问题有多近", () => {
  it.each([1, 3, 16, 20, 384, 1000, 1024, 3072])("%i 维：从头算起、从中间几行算起，和一维一维乘的对得上", (dims) => {
    const rows = dims > 1000 ? 300 : 700, q = query(dims), some = stored(dims, rows), one = new Nearness(q);
    right(one, q, some, 0, rows);
    right(one, q, some, 37, 290);
    expect(one.atMost(some.codes, some.scales, 5, 5)).toBeDefined();
  });

  it("每一维都到顶时加得下，全是零时也不出错", () => {
    const dims = 4096, some = { codes: new Int8Array(dims).fill(-127), scales: Float32Array.of(1) };
    for (const q of [new Float32Array(dims).fill(1), new Float32Array(dims).fill(-3), Float32Array.from({ length: dims }, (_, i) => i ? 0 : 50), new Float32Array(dims)])
      right(new Nearness(q), q, some, 0, 1);
  });

  it("几个问题轮着算，各算各的", () => {
    const dims = 100, [a, b] = [query(dims), query(dims)], some = stored(dims, 50), one = new Nearness(a), other = new Nearness(b);
    for (let n = 0; n < 2; n++) { right(one, a, some, 0, 50); right(other, b, some, 0, 50); }
  });

  it("这台机器起不了 WebAssembly 时逐个乘", async () => {
    const dims = 300, q = query(dims), some = stored(dims, 80);
    vi.spyOn(WebAssembly, "Module").mockImplementation(() => { throw new Error("no memory"); });
    vi.resetModules();
    const again = await import("../../../../src/context/search/vectors/dot.ts"), one = new again.Nearness(q);
    right(one, q, some, 0, 80);
    right(one, q, some, 10, 20);
    expect(WebAssembly.Module).toHaveBeenCalledOnce();
  });
});
