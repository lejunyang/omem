/**
 * How near many stored vectors (vector-codec.ts: one signed byte a dimension, and a scale) are to one query. Multiplied
 * one dimension at a time, 40,000 rows of 1024 take about 80 ms; here sixteen are multiplied at once by the SIMD
 * instructions of WebAssembly, in about a sixth of that. The module is one function and written out below, so nothing
 * has to be built or shipped beside the code.
 *
 * The query is rounded to 16-bit integers, as fine as the sums allow without overflowing 32 bits. What comes out is
 * therefore only a limit no row is above, a few parts in ten thousand too high at most: whoever picks the nearest
 * asks for the exact score of the few rows it does not rule out, and gets what multiplying them all would give.
 */
const local = { get: 0x20, set: 0x21, tee: 0x22 }, i32 = { const: 0x41, add: 0x6a, lt: 0x49, store: [0x36, 2, 0] };
const simd = {
  zero: [0xfd, 0x0c, ...Array<number>(16).fill(0)],
  load: (offset: number) => [0xfd, 0x00, 0, offset],
  /** Eight signed bytes, as 16-bit integers. */
  widen: (offset: number) => [0xfd, 0x01, 0, offset],
  /** Products of eight pairs, added up two by two. */
  dot: [0xfd, 0xba, 1],
  add: [0xfd, 0xae, 1],
  lane: (n: number) => [0xfd, 0x1b, n],
};
const ROW = 0, END = 1, WIDTH = 2, OUT = 3, AT = 4, QUERY = 5, LAST = 6, SUM = 7;
const LOOP = [0x03, 0x40], AGAIN_IF = [0x0d, 0], DONE = 0x0b;
/** For each row from ROW to END, WIDTH bytes apart: its products with the 16-bit query at 0 summed up, stored at OUT. */
const code = [
  2, 3, 0x7f, 1, 0x7b,
  ...LOOP,
  local.get, ROW, local.tee, AT, local.get, WIDTH, i32.add, local.set, LAST,
  i32.const, 0, local.set, QUERY,
  ...simd.zero, local.set, SUM,
  ...LOOP,
  local.get, SUM,
  local.get, AT, ...simd.widen(0), local.get, QUERY, ...simd.load(0), ...simd.dot, ...simd.add,
  local.get, AT, ...simd.widen(8), local.get, QUERY, ...simd.load(16), ...simd.dot, ...simd.add,
  local.set, SUM,
  local.get, QUERY, i32.const, 32, i32.add, local.set, QUERY,
  local.get, AT, i32.const, 16, i32.add, local.tee, AT, local.get, LAST, i32.lt, ...AGAIN_IF,
  DONE,
  local.get, OUT,
  ...[0, 1, 2, 3].flatMap((n) => [local.get, SUM, ...simd.lane(n), ...(n ? [i32.add] : [])]),
  ...i32.store,
  local.get, OUT, i32.const, 4, i32.add, local.set, OUT,
  local.get, LAST, local.tee, ROW, local.get, END, i32.lt, ...AGAIN_IF,
  DONE,
  DONE,
];
const PAGE = 65_536, CODES = PAGE, BLOCK = 4 * PAGE, SUMS = CODES + BLOCK, PAGES = 6;
const sized = (bytes: number[]) => [...(bytes.length > 127 ? [bytes.length & 127 | 128, bytes.length >> 7] : [bytes.length]), ...bytes];
const section = (id: number, bytes: number[]) => [id, ...sized(bytes)];
const module = () => Uint8Array.from([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  ...section(1, [1, 0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 0]),
  ...section(3, [1, 0]),
  ...section(5, [1, 0, PAGES]),
  ...section(7, [2, 1, 0x6d, 2, 0, 1, 0x64, 0, 0]),
  ...section(10, [1, ...sized(code)]),
]);

type Kernel = { bytes: Int8Array; query: Int16Array; sums: Int32Array; run: (row: number, end: number, width: number, out: number) => void };
let kernel: Kernel | null | undefined;
/** Null where WebAssembly cannot start, as under a limit on address space: the same sums are then made one at a time. */
function start(): Kernel | null {
  try {
    const { m, d } = new WebAssembly.Instance(new WebAssembly.Module(module())).exports as { m: WebAssembly.Memory; d: Kernel["run"] };
    return { bytes: new Int8Array(m.buffer), query: new Int16Array(m.buffer, 0, CODES / 2), sums: new Int32Array(m.buffer, SUMS), run: d };
  } catch { return null; }
}

/** Scores rows against one query. */
export class Nearness {
  private readonly q: Float32Array;
  private readonly query: Int16Array;
  private readonly unit: number;
  private readonly width: number;
  /** What rounding the query can take off a sum, and adding it up in another order. */
  private readonly slack: number;
  private out = new Float64Array(0);

  constructor(q: Float32Array) {
    this.q = q;
    this.width = Math.ceil(q.length / 16) * 16;
    let max = 0, sum = 0, off = 0;
    for (const v of q) { max = Math.max(max, Math.abs(v)); sum += Math.abs(v); }
    this.unit = Math.max(max / 32_767, sum * 128 / (2 ** 31 - 1 - 64 * q.length)) || 1;
    this.query = Int16Array.from(q, (v) => Math.round(v / this.unit));
    for (let k = 0; k < q.length; k++) off += Math.abs(q[k] - this.query[k] * this.unit);
    this.slack = 128 * (off + sum * 1e-12);
  }

  /** How near one row is. */
  exact(codes: Int8Array, scales: Float32Array, row: number): number {
    const { q } = this, { length } = q;
    let sum = 0;
    for (let k = 0, at = row * length; k < length; k++) sum += codes[at + k] * q[k];
    return sum * scales[row];
  }

  /**
   * For each row from `from` to `to` a number that `exact` is not above, and hardly below. The array is used again by
   * the next call. Not across an `await`: all of them share one memory.
   */
  atMost(codes: Int8Array, scales: Float32Array, from: number, to: number): Float64Array {
    const { width, query, unit, slack } = this, dims = query.length, n = to - from;
    if (this.out.length < n) this.out = new Float64Array(n);
    const out = this.out;
    kernel ??= kernel === undefined ? start() : null;
    if (!kernel || width > CODES / 2) {
      for (let i = 0; i < n; i++) out[i] = this.exact(codes, scales, from + i);
      return out;
    }
    const { bytes, sums, run } = kernel, rows = Math.floor(BLOCK / width);
    kernel.query.fill(0, dims, width);
    kernel.query.set(query);
    for (let i = 0; i < n; i += rows) {
      const some = Math.min(rows, n - i), first = from + i;
      if (width === dims) bytes.set(codes.subarray(first * dims, (first + some) * dims), CODES);
      else {
        bytes.fill(0, CODES, CODES + some * width);
        for (let r = 0; r < some; r++) bytes.set(codes.subarray((first + r) * dims, (first + r + 1) * dims), CODES + r * width);
      }
      run(CODES, CODES + some * width, width, SUMS);
      for (let r = 0; r < some; r++) out[i + r] = (sums[r] * unit + slack) * scales[first + r];
    }
    return out;
  }
}
