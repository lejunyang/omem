import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { crc32 as zlibCrc32, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { artifactFile, listArtifacts } from "../../../src/kernel/agent/run/artifacts.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { crc32, encodeQr, qrByteCapacity, qrInternals, qrPng, qrSvg, type QrLevel } from "../../../src/kernel/base/media/qr.ts";
import { testApp } from "../../helpers.ts";

/**
 * The QR encoder (src/kernel/base/media/qr.ts) against values published with the standard and tutorials, and a decoder
 * written here on its own (function patterns, format and version information, unmasking, the zigzag,
 * de-interleaving, Reed–Solomon syndromes, byte mode) that reads back every version at every level.
 */

const LEVELS: QrLevel[] = ["L", "M", "Q", "H"];
const I = qrInternals;

// ---- an independent GF(256) for the syndromes --------------------------------------------------------
const gexp: number[] = [], glog: number[] = [];
for (let i = 0, x = 1; i < 255; i++) { gexp[i] = x; glog[x] = i; x = x << 1; if (x & 256) x ^= 285; }
const gmul = (a: number, b: number) => (a && b ? gexp[(glog[a] + glog[b]) % 255] : 0);
/** c(α^i) for i = 0 … n-1 of a codeword (highest coefficient first): all zero when nothing is wrong. */
const syndromes = (cw: number[], n: number) => Array.from({ length: n }, (_, i) => cw.reduce((acc, c) => gmul(acc, gexp[i]) ^ c, 0));

/** Byte-mode capacity of every version (L, M, Q, H), as published with the standard's Table 7. */
const CAPACITY: number[][] = [
  [17, 14, 11, 7], [32, 26, 20, 14], [53, 42, 32, 24], [78, 62, 46, 34], [106, 84, 60, 44], [134, 106, 74, 58], [154, 122, 86, 64], [192, 152, 108, 84], [230, 180, 130, 98], [271, 213, 151, 119],
  [321, 251, 177, 137], [367, 287, 203, 155], [425, 331, 241, 177], [458, 362, 258, 194], [520, 412, 292, 220], [586, 450, 322, 250], [644, 504, 364, 280], [718, 560, 394, 310], [792, 624, 442, 338], [858, 666, 482, 382],
  [929, 711, 509, 403], [1003, 779, 565, 439], [1091, 857, 611, 461], [1171, 911, 661, 511], [1273, 997, 715, 535], [1367, 1059, 751, 593], [1465, 1125, 805, 625], [1528, 1190, 868, 658], [1628, 1264, 908, 698], [1732, 1370, 982, 742],
  [1840, 1452, 1030, 790], [1952, 1538, 1112, 842], [2068, 1628, 1168, 898], [2188, 1722, 1228, 958], [2303, 1809, 1283, 983], [2431, 1911, 1351, 1051], [2563, 1989, 1423, 1093], [2699, 2099, 1499, 1139], [2809, 2213, 1579, 1219], [2953, 2331, 1663, 1273],
];

/** The format information after masking (level, mask 0–7), as tabulated in the standard's Annex C. */
const FORMAT: Record<QrLevel, string[]> = {
  L: ["111011111000100", "111001011110011", "111110110101010", "111100010011101", "110011000101111", "110001100011000", "110110001000001", "110100101110110"],
  M: ["101010000010010", "101000100100101", "101111001111100", "101101101001011", "100010111111001", "100000011001110", "100111110010111", "100101010100000"],
  Q: ["011010101011111", "011000001101000", "011111100110001", "011101000000110", "010010010110100", "010000110000011", "010111011011010", "010101111101101"],
  H: ["001011010001001", "001001110111110", "001110011100111", "001100111010000", "000011101100010", "000001001010101", "000110100001100", "000100000111011"],
};

/** Remainder bits after the last codeword (Table 1). */
const remainderBits = (v: number) => (v === 1 ? 0 : v <= 6 ? 7 : v <= 13 ? 0 : v <= 20 ? 3 : v <= 27 ? 4 : v <= 34 ? 3 : 0);

/** Alignment centres by the usual closed form, to check the encoder's Annex E table against. */
function alignmentByFormula(v: number): number[] {
  if (v === 1) return [];
  const n = Math.floor(v / 7) + 2, size = v * 4 + 17;
  const step = Math.floor((v * 8 + n * 3 + 5) / (n * 4 - 4)) * 2;
  const out = [6];
  for (let pos = size - 7; out.length < n; pos -= step) out.splice(1, 0, pos);
  return out;
}

/** Which modules are not data, written from the standard's figures. */
function functionMap(v: number): boolean[][] {
  const size = v * 4 + 17;
  const f = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const box = (x0: number, y0: number, w: number) => { for (let y = y0; y < y0 + w; y++) for (let x = x0; x < x0 + w; x++) if (x >= 0 && y >= 0 && x < size && y < size) f[y][x] = true; };
  box(0, 0, 9); box(size - 8, 0, 8); box(0, size - 8, 8); // finders, separators, format areas
  for (let i = 0; i < size; i++) { f[6][i] = true; f[i][6] = true; }
  for (let y = size - 8; y < size; y++) f[y][8] = true; // lower format copy and the dark module
  for (let x = size - 8; x < size; x++) f[8][x] = true; // right format copy
  const at = alignmentByFormula(v);
  for (const cy of at) for (const cx of at) {
    if ((cx === 6 && cy === 6) || (cx === 6 && cy === size - 7) || (cx === size - 7 && cy === 6)) continue;
    box(cx - 2, cy - 2, 5);
  }
  if (v >= 7) { box(size - 11, 0, 3); for (let y = 0; y < 6; y++) for (let x = size - 11; x < size - 8; x++) f[y][x] = true; for (let y = size - 11; y < size - 8; y++) for (let x = 0; x < 6; x++) f[y][x] = true; }
  return f;
}

/** Mask conditions with i = row, j = column, as Table 10 writes them. */
const MASK: ((i: number, j: number) => boolean)[] = [
  (i, j) => (i + j) % 2 === 0, (i) => i % 2 === 0, (_i, j) => j % 3 === 0, (i, j) => (i + j) % 3 === 0,
  (i, j) => (Math.floor(i / 2) + Math.floor(j / 3)) % 2 === 0, (i, j) => ((i * j) % 2) + ((i * j) % 3) === 0,
  (i, j) => (((i * j) % 2) + ((i * j) % 3)) % 2 === 0, (i, j) => (((i * j) % 3) + ((i + j) % 2)) % 2 === 0,
];

/** Reads a symbol back to its text; fails the test on anything that a scanner would trip over. */
function decode(m: boolean[][]): { text: string; version: number; level: QrLevel; mask: number } {
  const size = m.length, v = (size - 17) / 4;
  expect(Number.isInteger(v) && v >= 1 && v <= 40).toBe(true);
  // Format information, first copy: bit 14 first along column 8 then row 8 (Figure 25).
  const pos: [number, number][] = [];
  for (let i = 0; i <= 5; i++) pos.push([8, i]);
  pos.push([8, 7], [8, 8], [7, 8]);
  for (let i = 9; i < 15; i++) pos.push([14 - i, 8]);
  const pos2: [number, number][] = [];
  for (let i = 0; i < 8; i++) pos2.push([size - 1 - i, 8]);
  for (let i = 8; i < 15; i++) pos2.push([8, size - 15 + i]);
  const read = (p: [number, number][]) => p.reduceRight((s, [x, y]) => s + (m[y][x] ? "1" : "0"), "");
  const fmt = read(pos);
  expect(read(pos2)).toBe(fmt);
  const hit = LEVELS.flatMap((l) => FORMAT[l].map((s, mask) => ({ l, mask, s }))).find((x) => x.s === fmt);
  expect(hit, `format bits ${fmt}`).toBeTruthy();
  const { l: level, mask } = hit!;
  expect(m[size - 8][8]).toBe(true); // dark module
  // Finder patterns and timing.
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) expect(m[cy + dy][cx + dx]).toBe(Math.max(Math.abs(dx), Math.abs(dy)) !== 2);
  for (let i = 8; i < size - 8; i++) { expect(m[6][i]).toBe(i % 2 === 0); expect(m[i][6]).toBe(i % 2 === 0); }
  if (v >= 7) {
    let a = 0, b = 0;
    for (let i = 17; i >= 0; i--) { a = (a << 1) | (m[Math.floor(i / 3)][size - 11 + (i % 3)] ? 1 : 0); b = (b << 1) | (m[size - 11 + (i % 3)][Math.floor(i / 3)] ? 1 : 0); }
    expect(a).toBe(b);
    expect(a >>> 12).toBe(v);
    // A valid BCH(18,6) codeword: divisible by the generator 0x1F25.
    let r = a;
    for (let bit = 17; bit >= 12; bit--) if (r & (1 << bit)) r ^= 0x1f25 << (bit - 12);
    expect(r).toBe(0);
  }
  // Data modules in the zigzag, unmasked.
  const f = functionMap(v);
  const bits: number[] = [];
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right--;
    const up = ((size - 1 - right) >> 1) % 2 === 0 ? true : false;
    for (let k = 0; k < size; k++) {
      const y = up ? size - 1 - k : k;
      for (const x of [right, right - 1]) if (!f[y][x]) bits.push((m[y][x] ? 1 : 0) ^ (MASK[mask](y, x) ? 1 : 0));
    }
  }
  const total = I.TOTAL_CODEWORDS[v];
  expect(bits.length).toBe(total * 8 + remainderBits(v));
  const cw = Array.from({ length: total }, (_, n) => bits.slice(n * 8, n * 8 + 8).reduce((s, b) => (s << 1) | b, 0));
  // De-interleave: short blocks first, data columns then error correction columns.
  const nb = I.BLOCKS[level][v], ec = I.EC_PER_BLOCK[level][v];
  const long = total % nb, shortLen = Math.floor(total / nb) - ec;
  const blocks = Array.from({ length: nb }, (_, b) => ({ data: [] as number[], ec: [] as number[], len: shortLen + (b >= nb - long ? 1 : 0) }));
  let at = 0;
  for (let i = 0; i <= shortLen; i++) for (const b of blocks) if (i < b.len) b.data.push(cw[at++]);
  for (let i = 0; i < ec; i++) for (const b of blocks) b.ec.push(cw[at++]);
  expect(at).toBe(total);
  for (const b of blocks) expect(syndromes([...b.data, ...b.ec], ec).every((s) => s === 0)).toBe(true);
  // Byte mode.
  const data = blocks.flatMap((b) => b.data);
  const stream = data.flatMap((byte) => Array.from({ length: 8 }, (_, k) => (byte >> (7 - k)) & 1));
  let p = 0;
  const take = (n: number) => { let x = 0; for (let k = 0; k < n; k++) x = (x << 1) | stream[p++]; return x; };
  expect(take(4)).toBe(0b0100);
  const len = take(v <= 9 ? 8 : 16);
  const out = Uint8Array.from({ length: len }, () => take(8));
  return { text: new TextDecoder("utf-8", { fatal: true }).decode(out), version: v, level, mask };
}

/** Deterministic ASCII text of n bytes (printable, URL-ish) so different versions carry different data. */
function sample(n: number, seed: number): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~/?=&";
  let s = "", x = seed * 2654435761 >>> 0;
  for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) >>> 0; s += chars[(x >>> 16) % chars.length]; }
  return s;
}

describe("QR tables", () => {
  it("hold the published byte capacities of every version and level", () => {
    for (let v = 1; v <= 40; v++) expect(LEVELS.map((l) => qrByteCapacity(v, l)), `version ${v}`).toEqual(CAPACITY[v - 1]);
  });

  it("have the Annex E alignment centres and consistent totals", () => {
    for (let v = 1; v <= 40; v++) {
      expect(I.ALIGNMENT[v], `version ${v}`).toEqual(alignmentByFormula(v));
      // Raw data modules of a version (the standard's formula) are its codewords and remainder bits.
      let raw = (16 * v + 128) * v + 64;
      if (v >= 2) { const n = Math.floor(v / 7) + 2; raw -= (25 * n - 10) * n - 55; if (v >= 7) raw -= 36; }
      expect(raw, `version ${v}`).toBe(I.TOTAL_CODEWORDS[v] * 8 + remainderBits(v));
      // Every level leaves at least one data codeword in each block, and blocks differ by at most one.
      for (const l of LEVELS) expect(Math.floor(I.TOTAL_CODEWORDS[v] / I.BLOCKS[l][v])).toBeGreaterThan(I.EC_PER_BLOCK[l][v]);
    }
  });
});

describe("QR steps against known values", () => {
  it("computes Reed–Solomon codewords of the standard's and the tutorials' examples", () => {
    // ISO/IEC 18004 Annex I: "01234567", 1-M.
    expect([...I.rsRemainder([16, 32, 12, 86, 97, 128, 236, 17, 236, 17, 236, 17, 236, 17, 236, 17], 10)]).toEqual([165, 36, 212, 193, 237, 54, 199, 135, 44, 85]);
    // "HELLO WORLD", 1-M and 1-Q (alphanumeric data codewords, the error correction does not care).
    expect([...I.rsRemainder([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], 10)]).toEqual([196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
    expect([...I.rsRemainder([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236], 13)]).toEqual([168, 72, 22, 82, 217, 54, 156, 0, 46, 15, 180, 122, 16]);
  });

  it("writes byte-mode data with terminator and pad codewords", () => {
    // "A" in 1-L: 0100 00000001 01000001 0000, then 0xEC 0x11 … up to 19 codewords.
    const pads = Array.from({ length: 16 }, (_, i) => (i % 2 ? 0x11 : 0xec));
    expect([...I.encodeData(new TextEncoder().encode("A"), 1, "L")]).toEqual([0x40, 0x14, 0x10, ...pads]);
    // Version 10 counts in 16 bits.
    const d = I.encodeData(new TextEncoder().encode("hi"), 10, "M");
    expect([...d.subarray(0, 4)]).toEqual([0x40, 0x00, 0x26, 0x86]);
    expect(d[4] >> 4).toBe(0x9);
  });

  it("has the format information of Annex C and the version information of Annex D", () => {
    for (const l of LEVELS) for (let mask = 0; mask < 8; mask++) expect(I.formatBits(l, mask).toString(2).padStart(15, "0"), `${l}${mask}`).toBe(FORMAT[l][mask]);
    expect(I.versionBits(7).toString(2).padStart(18, "0")).toBe("000111110010010100");
    expect(I.versionBits(8).toString(2).padStart(18, "0")).toBe("001000010110111100");
    expect(I.versionBits(21).toString(2).padStart(18, "0")).toBe("010101011010000011");
    expect(I.versionBits(40).toString(2).padStart(18, "0")).toBe("101000110001101001");
  });

  it("interleaves blocks of different lengths as 5-Q does (2 blocks of 15, 2 of 16)", () => {
    const data = Uint8Array.from({ length: 62 }, (_, i) => i + 1);
    const out = I.addErrorCorrection(data, 5, "Q");
    expect(out.length).toBe(134);
    // Column 0 of the four blocks, … , then the 16th codewords of the two long blocks only.
    expect([...out.subarray(0, 8)]).toEqual([1, 16, 31, 47, 2, 17, 32, 48]);
    expect([...out.subarray(56, 62)]).toEqual([15, 30, 45, 61, 46, 62]);
    expect([...out.subarray(62, 66)]).toEqual([...I.rsRemainder(data.subarray(0, 15), 18).subarray(0, 1), ...I.rsRemainder(data.subarray(15, 30), 18).subarray(0, 1), ...I.rsRemainder(data.subarray(30, 46), 18).subarray(0, 1), ...I.rsRemainder(data.subarray(46, 62), 18).subarray(0, 1)]);
  });
});

describe("encodeQr", () => {
  it("reads back at every version and level, filled to the last byte", () => {
    for (let v = 1; v <= 40; v++) LEVELS.forEach((level, li) => {
      const text = sample(qrByteCapacity(v, level), v * 4 + li);
      // Every mask once per version; the penalty-chosen mask on every fifth version.
      const qr = encodeQr(text, { level, ...(v % 5 ? { mask: (v + li) % 8 } : {}) });
      expect([qr.version, qr.size, qr.level]).toEqual([v, v * 4 + 17, level]);
      const back = decode(qr.modules);
      expect(back).toEqual({ text, version: v, level, mask: qr.mask });
    });
  }, 60_000);

  it("has a decoder that notices one wrong module", () => {
    for (const v of [2, 7, 25]) {
      const qr = encodeQr(sample(qrByteCapacity(v, "M"), v), { level: "M" });
      const m = qr.modules.map((r) => r.slice());
      m[qr.size - 1][qr.size - 1] = !m[qr.size - 1][qr.size - 1]; // the first data bit
      expect(() => decode(m)).toThrow();
    }
  });

  it("takes the next version for one byte more, and says the limit past version 40", () => {
    expect(encodeQr(sample(14, 1)).version).toBe(1);
    expect(encodeQr(sample(15, 1)).version).toBe(2);
    expect(encodeQr(sample(qrByteCapacity(9, "H"), 2), { level: "H" }).version).toBe(9);
    expect(encodeQr(sample(qrByteCapacity(9, "H") + 1, 2), { level: "H" }).version).toBe(10); // and the count grows to 16 bits
    expect(encodeQr(sample(2953, 3), { level: "L" }).version).toBe(40);
    expect(() => encodeQr(sample(2954, 3), { level: "L" })).toThrow("内容有 2954 字节，超过二维码的容量：纠错等级 L 最多 2953 字节");
    expect(() => encodeQr(sample(2332, 3))).toThrow(/纠错等级 M 最多 2331 字节/);
  });

  it("encodes UTF-8 (Chinese, emoji) and a link", () => {
    for (const text of ["退款详情页（测试环境）", "https://shop.example.test/refund/detail?id=42&from=qr", "小林 👋 扫一下", ""]) {
      const qr = encodeQr(text);
      expect(decode(qr.modules).text).toBe(text);
    }
    // Chinese is 3 bytes a character: 5 characters need 15 bytes, past 1-M (14).
    expect(encodeQr("一二三四五").version).toBe(2);
  });

  it("picks the mask with the lowest penalty", () => {
    const text = "https://shop.example.test/refund/detail?id=42";
    const chosen = encodeQr(text, { level: "Q" });
    const scores = Array.from({ length: 8 }, (_, mask) => I.penalty(encodeQr(text, { level: "Q", mask }).modules));
    expect(scores[chosen.mask]).toBe(Math.min(...scores));
  });

  it("scores the four penalty rules", () => {
    // All light 21×21: rule 1 is 21 runs of 21 each way (3 + 16 each), rule 2 is 20×20 blocks, rule 4 is 50 % off.
    const light = Array.from({ length: 21 }, () => new Array<boolean>(21).fill(false));
    expect(I.penalty(light)).toBe(42 * 19 + 400 * 3 + 100);
    // A finder-like row 1011101 with four light on its right, in an otherwise checkered symbol.
    const m = Array.from({ length: 21 }, (_, y) => Array.from({ length: 21 }, (_, x) => (x + y) % 2 === 0));
    const base = I.penalty(m);
    [true, false, true, true, true, false, true, false, false, false, false].forEach((on, x) => { m[0][x] = on; });
    expect(I.penalty(m)).toBeGreaterThanOrEqual(base + 40);
  });

  it("stays the same matrix for the same input (regression pins)", () => {
    const pin = (text: string, level: QrLevel) => {
      const qr = encodeQr(text, { level });
      return `${qr.version}-${qr.mask}-${createHash("sha256").update(qr.modules.map((r) => r.map((b) => (b ? "1" : "0")).join("")).join("\n")).digest("hex").slice(0, 16)}`;
    };
    expect({
      hello: pin("HELLO WORLD", "Q"),
      link: pin("https://shop.example.test/refund/detail?id=42", "M"),
      zh: pin("退款改造：测试环境入口", "H"),
    }).toMatchInlineSnapshot(`
      {
        "hello": "1-2-6e8544fb296df439",
        "link": "4-2-42f4a2dda0dc2dfc",
        "zh": "4-2-d0d0dc0323d1ecb5",
      }
    `);
  });
});

describe("qrPng and qrSvg", () => {
  it("writes a PNG whose chunks check and whose pixels are the modules", () => {
    const qr = encodeQr("https://shop.example.test/refund/detail?id=42");
    const scale = 3, margin = 2;
    const png = Buffer.from(qrPng(qr.modules, { scale, margin }));
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const chunks: { type: string; data: Buffer }[] = [];
    for (let at = 8; at < png.length;) {
      const len = png.readUInt32BE(at), type = png.subarray(at + 4, at + 8).toString("latin1"), data = png.subarray(at + 8, at + 8 + len);
      // CRC over type and data, checked with zlib's own crc32 as well.
      expect(png.readUInt32BE(at + 8 + len)).toBe(zlibCrc32(png.subarray(at + 4, at + 8 + len)));
      chunks.push({ type, data });
      at += 12 + len;
    }
    expect(chunks.map((c) => c.type)).toEqual(["IHDR", "IDAT", "IEND"]);
    const w = (qr.size + margin * 2) * scale;
    const ihdr = chunks[0].data;
    expect([ihdr.readUInt32BE(0), ihdr.readUInt32BE(4), ihdr[8], ihdr[9], ihdr[12]]).toEqual([w, w, 1, 0, 0]);
    const raw = inflateSync(chunks[1].data), rowBytes = Math.ceil(w / 8);
    expect(raw.length).toBe((rowBytes + 1) * w);
    for (let py = 0; py < w; py++) {
      expect(raw[py * (rowBytes + 1)]).toBe(0);
      for (let px = 0; px < w; px++) {
        const white = ((raw[py * (rowBytes + 1) + 1 + (px >> 3)] >> (7 - (px & 7))) & 1) === 1;
        const mx = Math.floor(px / scale) - margin, my = Math.floor(py / scale) - margin;
        const dark = mx >= 0 && my >= 0 && mx < qr.size && my < qr.size && qr.modules[my][mx];
        expect(white).toBe(!dark);
      }
    }
  });

  it("defaults to 8 pixels a module and a quiet zone of 4", () => {
    const qr = encodeQr("x");
    const png = Buffer.from(qrPng(qr.modules));
    expect(png.readUInt32BE(16)).toBe((21 + 8) * 8);
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(() => qrPng(qr.modules, { scale: 0 })).toThrow(/scale/);
  });

  it("draws an SVG of the dark modules", () => {
    const qr = encodeQr("x");
    const svg = qrSvg(qr.modules);
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="0 0 29 29" width="232" height="232"/);
    const dark = qr.modules.flat().filter(Boolean).length;
    expect(svg.match(/h1v1h-1z/g)?.length).toBe(dark);
    expect(svg).toContain("M4 4h1v1h-1z"); // the top-left finder's corner, after the quiet zone
  });
});

describe("make_qr", () => {
  const ctx = (app: Awaited<ReturnType<typeof testApp>>, runId: string | null, userId = "owner") => ({ app, runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const, userId });

  it("keeps the PNG on the run and says how to send and show it", async () => {
    const app = await testApp();
    const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "发链接" });
    const out = await callTool(ctx(app, r.id), "make_qr", { text: "https://shop.example.test/refund/detail?id=42", caption: "退款详情页" });
    expect(out.isError).toBe(false);
    const [art] = await listArtifacts(app, r.id);
    expect(art).toMatchObject({ kind: "image", mime: "image/png", caption: "退款详情页", source: "agent", spaceId: "personal" });
    expect(art.name).toMatch(/^qr-[0-9a-f]{10}\.png$/);
    expect(out.text).toContain(`地址：${art.url}`);
    expect(out.text).toContain(`lark_send_file(path="${art.url}")`);
    expect(out.text).toContain(`![退款详情页](${art.url})`);
    expect(out.text).not.toContain("很密");
    const [token, ...rest] = art.url.replace("/api/artifacts/", "").split("/");
    const file = (await artifactFile(app, token, rest.join("/")))!.file;
    const png = readFileSync(file);
    expect([...png.subarray(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
    expect(png.readUInt32BE(16)).toBeGreaterThanOrEqual(340);
  });

  it("warns on long text, refuses what does not fit, and needs a run", async () => {
    const app = await testApp();
    const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "长链接" });
    const long = await callTool(ctx(app, r.id), "make_qr", { text: `https://shop.example.test/?q=${"汉".repeat(400)}` });
    expect(long.isError).toBe(false);
    expect(long.text).toContain("内容较长，二维码很密");
    const tooBig = await callTool(ctx(app, r.id), "make_qr", { text: "汉".repeat(1000), level: "H" });
    expect(tooBig.isError).toBe(true);
    expect(tooBig.text).toContain("内容有 3000 字节，超过二维码的容量：纠错等级 H 最多 1273 字节");
    const tooLong = await callTool(ctx(app, r.id), "make_qr", { text: "x".repeat(2001) });
    expect(tooLong.isError).toBe(true);
    const noRun = await callTool(ctx(app, null), "make_qr", { text: "https://shop.example.test/" });
    expect(noRun.isError).toBe(true);
    expect(noRun.text).toContain("只在运行里可用");
  });

  it("is a tool of the media group that anyone with the assistant may use", async () => {
    const { toolCapability } = await import("../../../src/kernel/identity/tools.ts");
    const { TOOL_GROUPS, expandTools } = await import("../../../src/agents/tool-help.ts");
    expect(TOOL_GROUPS.find((g) => g.tools.includes("make_qr"))?.id).toBe("media");
    expect(toolCapability("make_qr")).toBe("ask.send");
    // generate_image in the same group stays the owner's (it costs money).
    expect(toolCapability("generate_image")).toBe("owner");
    expect(expandTools(["group:media"])).toContain("make_qr");
    // A member's run keeps make_qr and loses generate_image.
    const { trimTools } = await import("../../../src/kernel/identity/tools.ts");
    const { createUser } = await import("../../../src/core/users.ts");
    const app = await testApp();
    await createUser(app, { id: "lin", name: "小林", role: "observer" });
    const names = new Set(["make_qr", "generate_image"]);
    await trimTools(app, "lin", names);
    expect([...names]).toEqual(["make_qr"]);
  });

  it("lets lark_send_file and show take this run's artifact address, and nobody else's", async () => {
    const app = await testApp();
    const mine = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "我的" });
    const other = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "别人的" });
    await callTool(ctx(app, other.id), "make_qr", { text: "https://shop.example.test/other" });
    const [theirs] = await listArtifacts(app, other.id);
    const { runSendFile } = await import("../../../src/agents/tools.ts");
    await expect(runSendFile(ctx(app, mine.id) as never, theirs.url)).rejects.toThrow(/找不到这次运行的产物/);
    expect(await runSendFile(ctx(app, other.id) as never, theirs.url)).toMatch(/qr-[0-9a-f]{10}\.png$/);
    const shown = await callTool(ctx(app, mine.id), "show", { components: [{ type: "image", path: theirs.url }] });
    expect(shown.isError).toBe(true);
    expect(shown.text).toContain("找不到这次运行的产物");
  });
});
