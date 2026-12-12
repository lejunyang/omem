import { describe, expect, it } from "vitest";
import { estimatedAiTokens } from "../../../src/kernel/agent/ai/ai-request.ts";
import { imageSize, imageTokens, inlineImages } from "../../../src/kernel/base/media/image-tokens.ts";

function png(width: number, height: number, padding = 0) {
  const b = Buffer.alloc(33 + padding, 7);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

/** A JPEG whose frame header sits after a large EXIF block, as phone photos have. */
function jpeg(width: number, height: number, exif = 40_000) {
  const app1 = Buffer.alloc(4 + exif - 2, 0);
  app1[0] = 0xff; app1[1] = 0xe1; app1.writeUInt16BE(exif, 2);
  const sof = Buffer.from([0xff, 0xc2, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof, Buffer.alloc(200_000, 9)]);
}

function gif(width: number, height: number) {
  const b = Buffer.alloc(16);
  b.write("GIF89a", 0, "latin1");
  b.writeUInt16LE(width, 6);
  b.writeUInt16LE(height, 8);
  return b;
}

function webpX(width: number, height: number) {
  const b = Buffer.alloc(40);
  b.write("RIFF", 0, "latin1");
  b.write("WEBP", 8, "latin1");
  b.write("VP8X", 12, "latin1");
  b.writeUIntLE(width - 1, 24, 3);
  b.writeUIntLE(height - 1, 27, 3);
  return b;
}

describe("inline image tokens", () => {
  it("reads the size from PNG, JPEG, GIF and WebP headers", () => {
    expect(imageSize(png(1250, 626))).toEqual({ width: 1250, height: 626 });
    expect(imageSize(jpeg(1242, 2688))).toEqual({ width: 1242, height: 2688 });
    expect(imageSize(gif(320, 200))).toEqual({ width: 320, height: 200 });
    expect(imageSize(webpX(3360, 1314))).toEqual({ width: 3360, height: 1314 });
    expect(imageSize(Buffer.from("not an image at all"))).toBeNull();
  });

  it("counts one token per 28-pixel patch, with a ceiling and a fallback", () => {
    expect(imageTokens({ width: 1250, height: 626 })).toBe(45 * 23);
    expect(imageTokens({ width: 20_000, height: 20_000 })).toBe(16_384);
    expect(imageTokens(null)).toBe(2_048);
  });

  it("counts an OpenAI data URL by its size, not its base64 length", () => {
    const shot = png(1250, 626, 400_000).toString("base64");
    const fields = {
      model: "m",
      input: [{ role: "user", content: [{ type: "input_text", text: "看看这张图" }, { type: "input_image", image_url: `data:image/png;base64,${shot}` }] }],
      max_output_tokens: 1000,
    };
    const body = JSON.stringify(fields);
    const found = inlineImages(fields);
    expect(found).toMatchObject({ count: 1, tokens: 45 * 23 });
    const estimate = estimatedAiTokens(body, fields);
    // About 133k counted as text before; now the picture plus the short text and the output.
    expect(estimate).toBeGreaterThan(1000 + 45 * 23);
    expect(estimate).toBeLessThan(1000 + 45 * 23 + 200);
  });

  it("counts Anthropic base64 blocks and a JPEG past its EXIF", () => {
    const fields = {
      model: "m",
      messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: jpeg(1242, 2688).toString("base64") } }] }],
      max_tokens: 0,
    };
    expect(inlineImages(fields)).toMatchObject({ count: 1, tokens: 45 * 96 });
    expect(estimatedAiTokens(JSON.stringify(fields), fields)).toBeLessThan(45 * 96 + 100);
  });

  it("leaves requests without images as they were", () => {
    const fields = { model: "m", messages: [{ role: "user", content: "x".repeat(4000) }], max_tokens: 10 };
    const body = JSON.stringify(fields);
    expect(estimatedAiTokens(body, fields)).toBe(Math.ceil(Buffer.byteLength(body) / 4) + 10);
  });
});
