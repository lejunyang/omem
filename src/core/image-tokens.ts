/**
 * How many tokens the images inline in a model request take. A base64 image is only how the picture
 * travels in JSON: the provider decodes it, scales it and cuts it into patches, so what it costs
 * follows the picture's size, not the length of its base64 (a 400 KB screenshot counted as text would
 * be about 130k tokens; the providers bill a few hundred to a few thousand).
 */

/** Side of one vision patch in pixels; one patch is about one token (Doubao, Qwen-VL and the like). */
const PATCH = 28;
/** Most a single image is counted for, however large: providers scale big pictures down first. */
const MAX_IMAGE_TOKENS = 16_384;
/** When the image's size cannot be read from its header. */
const UNKNOWN_IMAGE_TOKENS = 2_048;
/** Enough of the file to reach a JPEG's frame header past its EXIF block. */
const HEADER_BASE64 = 1 << 18;

export type InlineImages = { tokens: number; base64Chars: number; count: number };

/** Width and height from a PNG, JPEG, GIF or WebP header; null when it is none of those or cut short. */
export function imageSize(buf: Buffer): { width: number; height: number } | null {
  try {
    if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.toString("latin1", 12, 16) === "IHDR") {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (buf.length >= 10 && buf.toString("latin1", 0, 4) === "GIF8") return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    if (buf.length >= 30 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") {
      const chunk = buf.toString("latin1", 12, 16);
      if (chunk === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (chunk === "VP8L") {
        const b = buf.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1 };
      }
      if (chunk === "VP8X") return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
      return null;
    }
    if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) return null;
        const marker = buf[i + 1]!;
        if (marker === 0xff) { i++; continue; }
        // Markers without a length: the start-of-image, restarts and TEM.
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
        // Start of frame (every coding process; C4, C8 and CC are other segments).
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
  } catch {}
  return null;
}

/** Tokens one image is counted for, from its size: one per 28×28 patch, at most MAX_IMAGE_TOKENS. */
export function imageTokens(size: { width: number; height: number } | null) {
  if (!size || !(size.width > 0) || !(size.height > 0)) return UNKNOWN_IMAGE_TOKENS;
  return Math.min(MAX_IMAGE_TOKENS, Math.max(1, Math.ceil(size.width / PATCH) * Math.ceil(size.height / PATCH)));
}

function base64Tokens(data: string) {
  const head = data.slice(0, HEADER_BASE64);
  return imageTokens(imageSize(Buffer.from(head.slice(0, head.length - (head.length % 4)), "base64")));
}

const DATA_URL = /^data:image\/[\w.+-]+;base64,/i;

/**
 * The base64 images in a parsed request body: OpenAI-style `data:image/…;base64,` URLs anywhere, and
 * `{ media_type | mime_type | mimeType: "image/…", data }` blocks (Anthropic, Gemini). Their base64
 * length is returned too, so the caller can take it out of the text it counts by size.
 */
export function inlineImages(value: unknown): InlineImages {
  const found: InlineImages = { tokens: 0, base64Chars: 0, count: 0 };
  const seen = new Set<object>();
  const walk = (v: unknown, depth: number) => {
    if (depth > 64) return;
    if (typeof v === "string") {
      const m = v.length > 64 ? DATA_URL.exec(v) : null;
      if (m) {
        found.tokens += base64Tokens(v.slice(m[0].length));
        found.base64Chars += v.length;
        found.count++;
      }
      return;
    }
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    const o = v as Record<string, unknown>;
    const media = o.media_type ?? o.mime_type ?? o.mimeType;
    if (typeof media === "string" && /^image\//i.test(media) && typeof o.data === "string" && o.data.length > 64) {
      found.tokens += base64Tokens(o.data);
      found.base64Chars += o.data.length;
      found.count++;
    }
    for (const [k, x] of Object.entries(o)) if (!(k === "data" && typeof media === "string" && /^image\//i.test(media))) walk(x, depth + 1);
  };
  walk(value, 0);
  return found;
}
