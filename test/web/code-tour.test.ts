import { describe, expect, it } from "vitest";
import { splitPatch } from "../../web/src/lib/patch.ts";
import { rangeName, slicePatch } from "../../web/src/modules/coding/lib/tour.ts";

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
