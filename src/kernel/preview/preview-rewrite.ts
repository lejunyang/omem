import { Transform } from "node:stream";

/**
 * Body and header rewriting for a preview's own port (server/preview-direct.ts, docs/v2/loops/coding/preview.md):
 * development setups write their own address into what they serve (`http://localhost:5555/` as the asset
 * prefix, a micro-frontend's entry at `http://localhost:5556`). On the preview's port those become the
 * address the browser reached: the main port's `<host>:<own port>`, another port of the preview
 * `<host>:<own port>/~<port>`. Only `host:port` is replaced, so JSON-escaped addresses (`http:\/\/…`) stay
 * valid; only ports of this preview, other `localhost:<port>` are left alone.
 */

/** Responses whose text is rewritten; anything else (images, fonts, archives) passes untouched. */
export function isTextual(contentType: string): boolean {
  const ct = contentType.split(";")[0].trim().toLowerCase();
  return ct === "text/html" || ct === "text/css" || ct === "text/plain" || ct === "text/javascript" || ct === "application/javascript" ||
    ct === "application/x-javascript" || ct === "application/ecmascript" || ct === "text/ecmascript" || ct === "application/json" || ct.endsWith("+json");
}

/** A loopback `host:port`, not inside a longer host name or port. */
const LOOPBACK = /(?<![A-Za-z0-9.-])(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})(?!\d)/g;
/** Longer than any match plus the character after it: held back between chunks. */
const HOLD = 24;

/** What each port of the preview becomes: `<host>:<own>` for the main one, `<host>:<own>/~<port>` for the rest. */
export function directReplacements(ports: number[], main: number, host: string, own: number): Map<number, string> {
  const out = new Map<number, string>();
  for (const p of ports) out.set(p, p === main ? `${host}:${own}` : `${host}:${own}/~${p}`);
  if (!out.has(main)) out.set(main, `${host}:${own}`);
  return out;
}

/** The same replacement on a whole string (a redirect's `Location`). */
export function rewriteHosts(text: string, map: Map<number, string>): string {
  return text.replace(LOOPBACK, (m, port: string) => map.get(Number(port)) ?? m);
}

/**
 * The replacement as a stream: bytes are read as latin1 (every byte one character, so UTF-8 passes
 * through unchanged), and the last few characters of each chunk wait for the next one, so an address cut
 * between two chunks is still found.
 */
export function hostRewriter(map: Map<number, string>): Transform {
  let pending = "";
  /** The character just before `pending`, for the look-behind (already sent). */
  let before = "";
  const step = (t: Transform, final: boolean) => {
    const s = before + pending;
    const start = before.length;
    const cut = final ? s.length : Math.max(start, s.length - HOLD);
    let out = "";
    let at = start;
    LOOPBACK.lastIndex = start;
    for (let m = LOOPBACK.exec(s); m && m.index < cut; m = LOOPBACK.exec(s)) {
      out += s.slice(at, m.index) + (map.get(Number(m[1])) ?? m[0]);
      at = m.index + m[0].length;
    }
    const sent = Math.max(at, cut);
    out += s.slice(at, sent);
    pending = s.slice(sent);
    before = sent > 0 ? s.slice(sent - 1, sent) : before;
    if (out) t.push(Buffer.from(out, "latin1"));
  };
  return new Transform({
    transform(chunk: Buffer, _e, cb) {
      pending += chunk.toString("latin1");
      step(this, false);
      cb();
    },
    flush(cb) {
      step(this, true);
      cb();
    },
  });
}
