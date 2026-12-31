import { seqMap } from "../../core/seq.ts";
/**
 * Recognizing deleted text where it was copied to (docs/v2/context/capture-privacy.md 4.2): the hashes of every stretch
 * of 12 characters, which find a passage again and cannot give it back. Kept with the deletion (`erasure_prints`)
 * while records are gone through and while pages wait to be rewritten.
 *
 * Spaces, quotes and Markdown marks do not count. Addresses, ids and times never match: they start alike everywhere.
 */
const WINDOW = 12;
/** A name or a code word is shorter. Looked for only while the deleted text is at hand: so few characters could be guessed back from a hash, so these are never kept. */
const SHORT = 6;
/** Away from anything known to have read the material, only a stretch this long, or a whole message, is taken for it. */
const SURE = 20;
/** Past this many stretches they are sampled; what is found then has to be a little longer. */
const MAX_WINDOWS = 600_000;
/** A short one is a single stretch and would be missed: far more are looked at, as they are not kept. */
const MAX_SHORT = 5 * MAX_WINDOWS;
const SKIP = /[\s"'“”‘’\\*_`>|#⏎「」]/;
const ALIKE = /(?:https?|omem):\/\/[^\s)\]>"'，。；）]+|\b(?:src|mem|msg|wiki|item):[\w-]+(?:#L\d+(?:-L?\d+)?)?|\b(?:om|omt|oc|ou|on|img|file)_[\w-]+|\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z?/g;
export const REMOVED = "［已删除］";

type Text = { codes: number[]; at: number[] };
/** The characters that count and where each was; what is alike everywhere leaves a 0, which nothing matches across. */
function plain(text: string): Text {
  const codes: number[] = [], at: number[] = [];
  let from = 0;
  const take = (to: number) => {
    for (let i = from; i < to; i++) if (!SKIP.test(text[i])) { codes.push(text.charCodeAt(i)); at.push(i); }
  };
  for (const m of text.matchAll(ALIKE)) {
    take(m.index);
    codes.push(0);
    at.push(m.index);
    from = m.index + m[0].length;
  }
  take(text.length);
  return { codes, at };
}

const A = 0x01000193, B = 0x5bd1e995;
const both = (h: number, g: number) => (h >>> 0) * 0x200000 + (g >>> 11);
function hashOf(codes: number[], from = 0, to = codes.length) {
  let h = 0, g = 0;
  for (let i = from; i < to; i++) { h = Math.imul(h, A) + codes[i] | 0; g = Math.imul(g, B) + codes[i] | 0; }
  return both(h, g);
}
const power = (base: number, n: number) => { let p = 1; for (let i = 1; i < n; i++) p = Math.imul(p, base); return p; };
const TOP = new Map([WINDOW, SHORT].map((n) => [n, [power(A, n), power(B, n)] as const]));
/** The hash of each stretch of `size` characters, by where it starts. */
function windows(codes: number[], size: number, each: (start: number, hash: number) => void) {
  const [topA, topB] = TOP.get(size)!;
  let h = 0, g = 0, clear = 0;
  for (let i = 0; i < codes.length; i++) {
    if (i >= size) { h = h - Math.imul(codes[i - size], topA) | 0; g = g - Math.imul(codes[i - size], topB) | 0; }
    h = Math.imul(h, A) + codes[i] | 0;
    g = Math.imul(g, B) + codes[i] | 0;
    clear = codes[i] ? clear + 1 : 0;
    if (clear >= size) each(i - size + 1, both(h, g));
  }
}

/** Only the characters that count, for asking whether one text has another in it. */
export const bare = (text: string) => plain(text).codes.map((c) => String.fromCharCode(c)).join("");
/** `text` with these places taken out, or null when there are none. */
export function without(text: string, spans: readonly [number, number][]): string | null {
  if (!spans.length) return null;
  let out = "", at = 0;
  for (const [a, b] of spans) {
    if (b <= at) continue;
    out += text.slice(at, Math.max(at, a)) + (a >= at ? REMOVED : "");
    at = b;
  }
  return out + text.slice(at);
}

/** What someone said on one line of a chat: without its time and name, a quote in it, and the message id at the end. */
export function chatBody(line: string) {
  const head = /^.*?\[\d{4}-\d\d-\d\d[^\]]*\]\s*/.exec(line);
  if (!head) return line;
  const rest = line.slice(head[0].length).replace(/((?: → src:[\w-]+)*) \([\w-]+\)$/, "");
  const said = rest.includes(" ↩ 回复") ? rest.lastIndexOf("」: ") + 3 : rest.search(/[:：]/) + 1;
  return rest.slice(Math.max(0, said)).trim();
}

export class Passages {
  private readonly found = new Set<number>();
  /** Whole messages and titles of 4 to SURE characters. */
  private readonly whole = new Set<number>();
  private step = 1;
  private size = WINDOW;

  /** Each a passage on its own: a message, a document's text, a memory. `short`: names and code words, for `stretches` alone. */
  static of(texts: Iterable<string>, short = false): Passages {
    const p = new Passages();
    if (short) p.size = SHORT;
    const all = [...texts].map((t) => plain(t).codes);
    p.step = Math.max(1, Math.ceil(all.reduce((n, c) => n + c.length, 0) / (short ? MAX_SHORT : MAX_WINDOWS)));
    for (const codes of all) {
      if (codes.length >= 4 && codes.length < SURE) p.whole.add(hashOf(codes));
      windows(codes, p.size, (start, hash) => { if (start % p.step === 0) p.found.add(hash); });
    }
    return p;
  }

  /**
   * The stretches of `text` that are deleted passages, as [from, to). `close`: this text is known to come from who
   * read the material, so a short stretch counts, and a line that is a whole short message.
   */
  find(text: string, close: boolean): [number, number][] {
    const t = plain(text);
    const out: [number, number][] = [];
    for (const [from, to] of this.stretches(t)) if (close || to - from >= SURE || this.whole.has(hashOf(t.codes, from, to))) out.push([t.at[from], t.at[to - 1] + 1]);
    if (!close || !this.whole.size) return out;
    let at = 0;
    for (const line of text.split("\n")) {
      const body = chatBody(line), codes = plain(body).codes;
      if (codes.length >= 4 && codes.length < WINDOW && this.whole.has(hashOf(codes))) {
        const i = at + line.lastIndexOf(body);
        out.push([i, i + body.length]);
      }
      at += line.length + 1;
    }
    return out.sort((a, b) => a[0] - b[0]);
  }

  /** Every stretch it shares with the deleted text, by the characters that count. */
  private stretches(t: Text): [number, number][] {
    const out: [number, number][] = [];
    let from = -1, last = -1;
    const end = () => { if (from >= 0) out.push([from, last + this.size]); from = -1; };
    windows(t.codes, this.size, (start, hash) => {
      if (!this.found.has(hash)) return;
      if (from >= 0 && start - last > this.step) end();
      if (from < 0) from = start;
      last = start;
    });
    end();
    return out;
  }
  /** The same, as places in `text`. */
  shared(text: string): [number, number][] {
    const t = plain(text);
    return this.stretches(t).map(([from, to]) => [t.at[from], t.at[to - 1] + 1]);
  }

  /** What several deletions share one look for. */
  static join(list: readonly Passages[]): Passages {
    const p = new Passages();
    for (const one of list) {
      p.step = Math.max(p.step, one.step);
      for (const h of one.found) p.found.add(h);
      for (const h of one.whole) p.whole.add(h);
    }
    return p;
  }
  get empty() { return !this.found.size && !this.whole.size; }

  /** The text without them, or null when it has none. */
  scrub(text: string, close: boolean): string | null {
    return without(text, this.find(text, close));
  }

  /** The same through every string of a stored JSON value (or a plain text), as it is to be stored; null when unchanged. */
  async scrubStored(stored: string, close: boolean): Promise<string | null> {
    return takeStored(stored, (text) => this.scrub(text, close));
  }

  encode(): string {
    const pack = (s: Set<number>) => Buffer.from(Float64Array.from(s).buffer).toString("base64");
    return JSON.stringify({ step: this.step, found: pack(this.found), whole: pack(this.whole) });
  }
  static decode(text: string | null): Passages {
    const p = new Passages();
    if (!text) return p;
    const o = JSON.parse(text) as { step: number; found: string; whole: string };
    const unpack = (s: string, into: Set<number>) => {
      const bytes = Buffer.from(s, "base64");
      for (let i = 0; i < bytes.length; i += 8) into.add(bytes.readDoubleLE(i));
    };
    p.step = o.step;
    unpack(o.found, p.found);
    unpack(o.whole, p.whole);
    return p;
  }
}
const mapped = (s: string | null) => (s === null ? null : JSON.stringify(s));

/** `take` through every string of a stored JSON value (or a plain text), as it is to be stored; null when unchanged. */
export async function takeStored(stored: string, take: (text: string) => string | null | Promise<string | null>): Promise<string | null> {
  let value: unknown;
  try { value = JSON.parse(stored); } catch { return await take(stored); }
  if (value === null || typeof value !== "object") return typeof value === "string" ? mapped(await take(value)) : null;
  let changed = false;
  const walk = async (v: unknown): Promise<unknown> => {
    if (typeof v === "string") {
      // A tool's output is often JSON kept as a string.
      const next = /^\s*[{[]/.test(v) ? await takeStored(v, take) : await take(v);
      if (next === null) return v;
      changed = true;
      return next;
    }
    if (Array.isArray(v)) return seqMap(v, walk);
    if (v && typeof v === "object") return Object.fromEntries(await seqMap(Object.entries(v), async ([k, x]) => [k, await walk(x)]));
    return v;
  };
  const next = await walk(value);
  return changed ? JSON.stringify(next) : null;
}

const NAMES = new Set(["type", "status", "kind", "id", "ids", "seq", "at", "name", "tool", "toolCallId", "source", "sourceId", "sourceIds", "version", "model", "profile", "ai", "run", "runId", "spaceId", "userId", "conversationId", "messageId", "messageIds", "code"]);
/** Every text in a stored JSON value taken out, names and ids left: the records of a run that read nothing but deleted material. */
export function blankStored(stored: string): string {
  let value: unknown;
  try { value = JSON.parse(stored); } catch { return REMOVED; }
  const walk = (v: unknown, key: string): unknown =>
    typeof v === "string" ? (NAMES.has(key) || !v ? v : REMOVED)
      : Array.isArray(v) ? v.map((x) => walk(x, key))
        : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)])) : v;
  return JSON.stringify(walk(value, ""));
}
