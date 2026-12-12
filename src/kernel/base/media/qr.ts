import { deflateSync } from "node:zlib";

/**
 * QR Code (ISO/IEC 18004) encoder for the make_qr tool: byte mode (UTF-8), versions 1–40, the four
 * error correction levels, the smallest version that holds the text, and the mask with the lowest
 * penalty. Pure functions, no dependency: a matrix of modules, drawn as PNG (node:zlib for IDAT) or SVG.
 *
 * Coordinates: `modules[y][x]`, true = dark. Tables below are the standard's (Table 9 for the block
 * structure, Annex E for the alignment patterns); test/kernel/base/qr.test.ts checks them against the published
 * capacities, decodes what this writes and checks every block's Reed–Solomon syndromes.
 */

export type QrLevel = "L" | "M" | "Q" | "H";
export type QrCode = { version: number; level: QrLevel; mask: number; size: number; modules: boolean[][] };

const LEVELS: QrLevel[] = ["L", "M", "Q", "H"];
/** The two format bits of each level (Table 12): L 01, M 00, Q 11, H 10. */
const LEVEL_BITS: Record<QrLevel, number> = { L: 1, M: 0, Q: 3, H: 2 };

/** Error correction codewords per block, by level and version (index 0 unused). */
const EC_PER_BLOCK: Record<QrLevel, readonly number[]> = {
  L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  Q: [0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  H: [0, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
};
/** Error correction blocks, by level and version (index 0 unused). */
const BLOCKS: Record<QrLevel, readonly number[]> = {
  L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  Q: [0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  H: [0, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
};
/** Total codewords of each version (Table 1), index 0 unused. */
const TOTAL_CODEWORDS = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466, 532, 581, 655, 733, 815, 901, 991, 1085, 1156, 1258, 1364, 1474, 1588, 1706, 1828, 1921, 2051, 2185, 2323, 2465, 2611, 2761, 2876, 3034, 3196, 3362, 3532, 3706];
/** Row / column coordinates of the alignment pattern centres (Annex E), index 0 unused. */
const ALIGNMENT: readonly (readonly number[])[] = [
  [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78], [6, 30, 56, 82], [6, 30, 58, 86], [6, 34, 62, 90],
  [6, 28, 50, 72, 94], [6, 26, 50, 74, 98], [6, 30, 54, 78, 102], [6, 28, 54, 80, 106], [6, 32, 58, 84, 110], [6, 30, 58, 86, 114], [6, 34, 62, 90, 118],
  [6, 26, 50, 74, 98, 122], [6, 30, 54, 78, 102, 126], [6, 26, 52, 78, 104, 130], [6, 30, 56, 82, 108, 134], [6, 34, 60, 86, 112, 138], [6, 30, 58, 86, 114, 142], [6, 34, 62, 90, 118, 146],
  [6, 30, 54, 78, 102, 126, 150], [6, 24, 50, 76, 102, 128, 154], [6, 28, 54, 80, 106, 132, 158], [6, 32, 58, 84, 110, 136, 162], [6, 26, 54, 82, 110, 138, 166], [6, 30, 58, 86, 114, 142, 170],
];

const MIN_VERSION = 1, MAX_VERSION = 40;

/** Data codewords of a version and level: what is left of the total after the error correction. */
const dataCodewords = (version: number, level: QrLevel) => TOTAL_CODEWORDS[version] - EC_PER_BLOCK[level][version] * BLOCKS[level][version];
/** Bits of the character count in byte mode (Table 3). */
const countBits = (version: number) => (version <= 9 ? 8 : 16);
/** Bytes a version and level hold in byte mode. */
export const qrByteCapacity = (version: number, level: QrLevel) => Math.floor((dataCodewords(version, level) * 8 - 4 - countBits(version)) / 8);

// ---- GF(256) with the field polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D) ----------------------------
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

/** The generator polynomial of `degree` (roots α^0 … α^(degree-1)), coefficients from the highest term down, leading 1 left out. */
function rsGenerator(degree: number): Uint8Array {
  const g = new Uint8Array(degree);
  g[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      g[j] = gfMul(g[j], root);
      if (j + 1 < degree) g[j] ^= g[j + 1];
    }
    root = gfMul(root, 2);
  }
  return g;
}

/** The error correction codewords of one block: the remainder of data·x^degree divided by the generator. */
function rsRemainder(data: ArrayLike<number>, degree: number): Uint8Array {
  const g = rsGenerator(degree);
  const r = new Uint8Array(degree);
  for (let n = 0; n < data.length; n++) {
    const factor = data[n] ^ r[0];
    r.copyWithin(0, 1);
    r[degree - 1] = 0;
    for (let i = 0; i < degree; i++) r[i] ^= gfMul(g[i], factor);
  }
  return r;
}

/** Mode, count, the bytes, terminator, then the pad codewords 0xEC 0x11 (section 7.4). */
function encodeData(bytes: Uint8Array, version: number, level: QrLevel): Uint8Array {
  const capacity = dataCodewords(version, level);
  const bits: number[] = [];
  const put = (value: number, n: number) => { for (let i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  put(0b0100, 4);
  put(bytes.length, countBits(version));
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, capacity * 8 - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  const out = new Uint8Array(capacity);
  for (let i = 0; i < bits.length; i++) out[i >>> 3] |= bits[i] << (7 - (i & 7));
  for (let i = bits.length / 8, pad = 0xec; i < capacity; i++, pad ^= 0xec ^ 0x11) out[i] = pad;
  return out;
}

/** Split into blocks (short ones first), add each block's error correction, interleave (section 7.6). */
function addErrorCorrection(data: Uint8Array, version: number, level: QrLevel): Uint8Array {
  const blocks = BLOCKS[level][version], ecLen = EC_PER_BLOCK[level][version], total = TOTAL_CODEWORDS[version];
  const longBlocks = total % blocks, shortData = Math.floor(total / blocks) - ecLen;
  const dataBlocks: Uint8Array[] = [], ecBlocks: Uint8Array[] = [];
  for (let b = 0, at = 0; b < blocks; b++) {
    const len = shortData + (b >= blocks - longBlocks ? 1 : 0);
    const block = data.subarray(at, at + len);
    at += len;
    dataBlocks.push(block);
    ecBlocks.push(rsRemainder(block, ecLen));
  }
  const out: number[] = [];
  for (let i = 0; i <= shortData; i++) for (const block of dataBlocks) if (i < block.length) out.push(block[i]);
  for (let i = 0; i < ecLen; i++) for (const block of ecBlocks) out.push(block[i]);
  return Uint8Array.from(out);
}

/** The 15 format bits: level and mask, BCH(15,5) with 0x537, masked with 0x5412 (section 7.9). */
function formatBits(level: QrLevel, mask: number): number {
  const data = (LEVEL_BITS[level] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | (rem & 0x3ff)) ^ 0x5412;
}

/** The 18 version bits (versions 7 and up): BCH(18,6) with 0x1F25 (section 7.10). */
function versionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | (rem & 0xfff);
}

/** Whether mask pattern `mask` flips the module at column x, row y (Table 10). */
function masked(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

type Grid = { size: number; dark: boolean[][]; fixed: boolean[][] };

/** Finder, separators, timing, alignment, the dark module, and room for format and version information. */
function functionPatterns(version: number): Grid {
  const size = version * 4 + 17;
  const dark = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, on: boolean) => { dark[y][x] = on; fixed[y][x] = true; };
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy;
      if (x < 0 || y < 0 || x >= size || y >= size) continue;
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      set(x, y, d !== 2 && d !== 4);
    }
  }
  const at = ALIGNMENT[version], last = at.length - 1;
  for (let i = 0; i <= last; i++) for (let j = 0; j <= last; j++) {
    // The three corners with a finder pattern have none.
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(at[i] + dx, at[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  placeFormat({ size, dark, fixed }, 0);
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const on = ((bits >>> i) & 1) === 1, a = size - 11 + (i % 3), b = Math.floor(i / 3);
      set(a, b, on);
      set(b, a, on);
    }
  }
  return { size, dark, fixed };
}

/** Both copies of the format information, and the dark module beside the lower one. */
function placeFormat(g: Grid, bits: number) {
  const { size, dark, fixed } = g;
  const set = (x: number, y: number, i: number) => { dark[y][x] = ((bits >>> i) & 1) === 1; fixed[y][x] = true; };
  for (let i = 0; i <= 5; i++) set(8, i, i);
  set(8, 7, 6);
  set(8, 8, 7);
  set(7, 8, 8);
  for (let i = 9; i < 15; i++) set(14 - i, 8, i);
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, i);
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, i);
  dark[size - 8][8] = true;
  fixed[size - 8][8] = true;
}

/** The codewords in two-module columns from the bottom right, up and down in turn, skipping the timing column (section 7.7.3). */
function placeCodewords(g: Grid, codewords: Uint8Array) {
  const { size, dark, fixed } = g;
  let i = 0;
  const total = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let v = 0; v < size; v++) {
      const y = upward ? size - 1 - v : v;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (fixed[y][x]) continue;
        // Remainder bits past the last codeword stay light.
        dark[y][x] = i < total && ((codewords[i >>> 3] >>> (7 - (i & 7))) & 1) === 1;
        i++;
      }
    }
  }
}

function applyMask(g: Grid, mask: number) {
  for (let y = 0; y < g.size; y++) for (let x = 0; x < g.size; x++) if (!g.fixed[y][x] && masked(mask, x, y)) g.dark[y][x] = !g.dark[y][x];
}

/** The four penalty rules (section 7.8.3): runs of 5+, 2×2 blocks, finder-like 1:1:3:1:1 with 4 light, dark share away from 50 %. */
function penalty(m: boolean[][]): number {
  const size = m.length;
  let score = 0;
  const line = (get: (i: number) => boolean) => {
    let run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && get(i) === get(i - 1)) run++;
      else {
        if (run >= 5) score += 3 + run - 5;
        run = 1;
      }
    }
    for (let i = 0; i + 11 <= size; i++) {
      const seq = Array.from({ length: 11 }, (_, k) => get(i + k));
      const core = seq[0] && !seq[1] && seq[2] && seq[3] && seq[4] && !seq[5] && seq[6];
      if (core && !seq[7] && !seq[8] && !seq[9] && !seq[10]) score += 40;
      const core2 = seq[4] && !seq[5] && seq[6] && seq[7] && seq[8] && !seq[9] && seq[10];
      if (core2 && !seq[0] && !seq[1] && !seq[2] && !seq[3]) score += 40;
    }
  };
  for (let y = 0; y < size; y++) line((x) => m[y][x]);
  for (let x = 0; x < size; x++) line((y) => m[y][x]);
  let dark = 0;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (m[y][x]) dark++;
    if (x + 1 < size && y + 1 < size && m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) score += 3;
  }
  const total = size * size;
  score += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
  return score;
}

/**
 * Text (UTF-8, byte mode) as a QR Code: the smallest version that holds it at `level` (default M),
 * with the lowest-penalty mask unless `mask` is given. Throws when no version holds it.
 */
export function encodeQr(text: string, opts: { level?: QrLevel; mask?: number } = {}): QrCode {
  const level = opts.level ?? "M";
  if (!LEVELS.includes(level)) throw new Error(`纠错等级只能是 L、M、Q、H，收到 ${String(level)}`);
  if (opts.mask !== undefined && !(Number.isInteger(opts.mask) && opts.mask >= 0 && opts.mask <= 7)) throw new Error(`掩码只能是 0–7，收到 ${opts.mask}`);
  const bytes = new TextEncoder().encode(text);
  let version = MIN_VERSION;
  while (version <= MAX_VERSION && bytes.length > qrByteCapacity(version, level)) version++;
  if (version > MAX_VERSION) throw new Error(`内容有 ${bytes.length} 字节，超过二维码的容量：纠错等级 ${level} 最多 ${qrByteCapacity(MAX_VERSION, level)} 字节`);
  const codewords = addErrorCorrection(encodeData(bytes, version, level), version, level);
  const base = functionPatterns(version);
  placeCodewords(base, codewords);
  let best: { mask: number; dark: boolean[][]; score: number } | null = null;
  for (const mask of opts.mask === undefined ? [0, 1, 2, 3, 4, 5, 6, 7] : [opts.mask]) {
    const g: Grid = { size: base.size, dark: base.dark.map((r) => r.slice()), fixed: base.fixed };
    applyMask(g, mask);
    placeFormat(g, formatBits(level, mask));
    const score = opts.mask === undefined ? penalty(g.dark) : 0;
    if (!best || score < best.score) best = { mask, dark: g.dark, score };
  }
  return { version, level, mask: best!.mask, size: base.size, modules: best!.dark };
}

// ---- PNG ---------------------------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 as PNG uses it (ISO 3309, over the chunk type and data). */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

const pixelOpts = (opts: { scale?: number; margin?: number }) => {
  const scale = opts.scale ?? 8, margin = opts.margin ?? 4;
  if (!Number.isInteger(scale) || scale < 1 || scale > 64) throw new Error("scale 要是 1–64 的整数");
  if (!Number.isInteger(margin) || margin < 0 || margin > 32) throw new Error("margin 要是 0–32 的整数");
  return { scale, margin };
};

/** The modules as a 1-bit grayscale PNG: `scale` pixels a module (default 8), a quiet zone of `margin` modules (default 4). */
export function qrPng(modules: boolean[][], opts: { scale?: number; margin?: number } = {}): Uint8Array {
  const { scale, margin } = pixelOpts(opts);
  const n = modules.length, width = (n + margin * 2) * scale;
  const rowBytes = Math.ceil(width / 8);
  const raw = new Uint8Array((rowBytes + 1) * width);
  for (let py = 0; py < width; py++) {
    const row = py * (rowBytes + 1);
    raw[row] = 0; // filter: none
    const my = Math.floor(py / scale) - margin;
    for (let px = 0; px < width; px++) {
      const mx = Math.floor(px / scale) - margin;
      const isDark = my >= 0 && my < n && mx >= 0 && mx < n && modules[my][mx];
      // Grayscale 1 bit: 1 is white.
      if (!isDark) raw[row + 1 + (px >>> 3)] |= 0x80 >>> (px & 7);
    }
  }
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, width);
  ihdr[8] = 1; // bit depth
  ihdr[9] = 0; // grayscale
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // deflate, adaptive filtering, no interlace
  const parts = [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", new Uint8Array(deflateSync(raw))), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** The modules as SVG: one path of the dark modules on white, `margin` modules of quiet zone (default 4), `scale` user units a module. */
export function qrSvg(modules: boolean[][], opts: { scale?: number; margin?: number } = {}): string {
  const { scale, margin } = pixelOpts(opts);
  const n = modules.length, w = n + margin * 2;
  const d: string[] = [];
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (modules[y][x]) d.push(`M${x + margin} ${y + margin}h1v1h-1z`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${w}" width="${w * scale}" height="${w * scale}" shape-rendering="crispEdges"><rect width="${w}" height="${w}" fill="#fff"/><path fill="#000" d="${d.join("")}"/></svg>`;
}

/** The steps by themselves, for test/kernel/base/qr.test.ts. */
export const qrInternals = { EC_PER_BLOCK, BLOCKS, TOTAL_CODEWORDS, ALIGNMENT, dataCodewords, countBits, rsRemainder, encodeData, addErrorCorrection, formatBits, versionBits, masked, penalty };
