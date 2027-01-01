import { describe, expect, it } from "vitest";
import { splitPatch } from "../../web/src/lib/patch.ts";
import { ideTour } from "../../web/src/modules/coding/lib/ide.ts";
import { commentsText, rangeName, roundText, slicePatch, type TourItem } from "../../web/src/modules/coding/lib/tour.ts";

const patch = [
  "diff --git a/refund.ts b/refund.ts", "index 1111111..2222222 100644", "--- a/refund.ts", "+++ b/refund.ts",
  "@@ -1,7 +1,8 @@", " a1", " a2", " a3", "-old4", "+new4", "+new5", " a5", " a6", " a7",
  "@@ -20,5 +21,4 @@ export function refund", " b20", " b21", "-gone22", " b23", " b24", "",
].join("\n");
const [file] = splitPatch(patch);
const at = (start: number, end: number, side?: "old", around = 1) => slicePatch(file, { space: "shop-api", file: "refund.ts", start, end, ...(side ? { side } : {}) }, around).slice(3);

describe("the code a tour shows beside a paragraph", () => {
  it("is the range with a few lines around it, numbered as in the file", () => {
    expect(at(4, 5)).toEqual(["@@ -3,3 +3,4 @@", " a3", "-old4", "+new4", "+new5", " a5"]);
    // One of two changed lines: the other is not shown as if it were unchanged.
    expect(at(5, 5)).toEqual(["@@ -5,1 +5,2 @@", "+new5", " a5"]);
    expect(slicePatch(file, { space: "shop-api", file: "refund.ts" })).toEqual(file.lines);
  });

  it("finds code that was taken out by where it was", () => {
    expect(at(22, 22, "old")).toEqual(["@@ -21,3 +22,2 @@", " b21", "-gone22", " b23"]);
  });

  it("names a place by file and lines", () => {
    expect(rangeName({ space: "shop-api", file: "refund.ts" })).toBe("refund.ts");
    expect(rangeName({ space: "shop-api", file: "refund.ts", start: 3, end: 9 })).toBe("refund.ts:3–9");
    expect(rangeName({ space: "shop-api", file: "refund.ts", start: 3, end: 3 })).toBe("refund.ts:3");
  });
});

describe("what the last page hands on", () => {
  const item = (kind: TourItem["kind"], text: string, start?: number): TourItem => ({ id: text, kind, text, key: null, sent: null, where: start ? { space: "shop-api", file: "refund.ts", start, end: start } : null });
  const items = [item("fix", "和导入那份合在一起", 4), item("fix", "文案统一用“退款”"), item("ask", "部分发货怎么算？", 9)];

  it("gives the next round numbered changes, and questions apart from them", () => {
    const text = roundText(items, rangeName);
    // The first line is what the task is called; the editor says the same (vscode/test/tour.test.cjs).
    expect(text.split("\n")[0]).toBe("读完代码导读后要改 2 处（和导入那份合在一起；文案统一用“退款”）：");
    expect(text).toMatch(/\[1\] refund\.ts:4：和导入那份合在一起\n\n\[2\] 文案统一用“退款”/);
    expect(text).toMatch(/不一定要改代码[^]*- refund\.ts:9：部分发货怎么算？$/);
    expect(roundText(items.slice(2), rangeName)).not.toContain("读完代码导读");
    expect(roundText([], rangeName)).toBe("");
  });

  it("gives a colleague one comment for each place", () => {
    expect(commentsText(items, rangeName).split("\n\n")).toEqual(["`refund.ts:4`\n和导入那份合在一起", "文案统一用“退款”", "`refund.ts:9`\n部分发货怎么算？"]);
  });
});

it("opens a piece in the editor by the work and the piece; VS Code in the browser has no such links", () => {
  expect(ideTour("cursor", "r1", "0123456789ab")).toBe("cursor://omem.omem-vscode/tour?run=r1&key=0123456789ab");
  expect(ideTour("web", "r1", "0123456789ab")).toBeUndefined();
});
