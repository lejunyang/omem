import { sha256Prefix } from "./watch-sha256.ts";
import { describe, expect, it } from "vitest";
import { fingerprintWatchText, normalizeWatchText, WATCH_TEXT_MAX } from "./watch-text.ts";

describe("观察文字归一化", () => {
  it.each([
    ["通过\n\t   待核对", "通过 待核对"],
    ["通过 9:30 23:59:59 3:15pm 待核对", "通过 待核对"],
    ["通过 3 分钟前 2小时前 刚刚 待核对", "通过 待核对"],
    ["通过 2 minutes ago just now 待核对", "通过 待核对"],
    ["通过 2026-11-29T12:30:04.123+08:00 2026/11/29 12:30Z 待核对", "通过 待核对"],
    ["通过 2026年11月29日 2026.11.29 待核对", "通过 待核对"],
    ["剩余 12 件，比例 1:3，版本 2.0，编号 123:456", "剩余 12 件，比例 1:3，版本 2.0，编号 123:456"]
  ])("归一化 %s", (raw, normalized) => {
    expect(normalizeWatchText(raw)).toBe(normalized);
  });

  it("使用 SHA-256 的前 32 位十六进制", async () => {
    expect(await fingerprintWatchText(" abc  20:00 ")).toEqual({
      text: "abc", hash: "ba7816bf8f01cfea414140de5dae2223", truncated: false
    });
  });

  it.each([0, 55, 56, 64, 3000])("HTTP 页的指纹与 Web Crypto 一致（长度 %s）", async (length) => {
    const text = length < 100 ? "a".repeat(length) : "通过🙌".repeat(length);
    expect(sha256Prefix(new TextEncoder().encode(text))).toBe((await fingerprintWatchText(text)).hash);
  });

  it("文本截断保留标记，哈希覆盖截断后的部分", async () => {
    const prefix = "x".repeat(WATCH_TEXT_MAX - 1);
    const a = await fingerprintWatchText(prefix + "😀甲");
    const b = await fingerprintWatchText(prefix + "😀乙");
    expect(a).toMatchObject({ text: prefix, truncated: true });
    expect(b.text).toBe(a.text);
    expect(b.hash).not.toBe(a.hash);
  });
});
