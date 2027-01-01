import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { coverage, fileChanges, hostSkim, isMoved, movedCode, touchesChange } from "../../../../src/loops/coding/tour/changes.ts";
import { spoken } from "../../../../src/loops/coding/tour/evidence.ts";

const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
/** The patch between two states of a repository, as git writes it. */
function patchOf(before: Record<string, string>, after: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "omem-tour-changes-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
  const put = (files: Record<string, string>) => { for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, f, ".."), { recursive: true }); writeFileSync(join(dir, f), text); } git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", "x"); };
  git("init", "-q", "-b", "main");
  put(before);
  git("rm", "-q", "-r", "--ignore-unmatch", ".");
  put(after);
  return [{ space: "shop-api", patch: git("diff", "--no-color", "HEAD~1", "HEAD") }];
}
const rules = Array.from({ length: 8 }, (_, i) => `.row-${i} { color: var(--ink-${i}); }`).join("\n");

describe("what a tour has to account for", () => {
  it("counts changed lines by the new numbering, and taken-out lines where they were", () => {
    const files = fileChanges(patchOf({ "refund.ts": "a\nb\nc\nd\n" }, { "refund.ts": "a\nB\nB2\nc\n" }));
    expect(files).toMatchObject([{ space: "shop-api", path: "refund.ts", add: 2, rm: 2 }]);
    const part = (start: number, end: number) => coverage(files, [{ space: "shop-api", file: "refund.ts", start, end }], []);
    expect(part(2, 2)).toMatchObject({ total: 4, covered: 2, missing: [{ start: 3, end: 3 }, { start: 4, end: 4, side: "old" }] });
    // The whole file: nothing left over, the deleted tail included.
    expect(coverage(files, [{ space: "shop-api", file: "refund.ts" }], [])).toEqual({ total: 4, covered: 4, missing: [] });
    expect(touchesChange(files[0], { space: "shop-api", file: "refund.ts", start: 1, end: 1 })).toBe(false);
    expect(touchesChange(files[0], { space: "shop-api", file: "refund.ts", start: 1, end: 2 })).toBe(true);
    expect(touchesChange(files[0], { space: "shop-api", file: "refund.ts", start: 4, end: 4, side: "old" })).toBe(true);
  });

  it("asks nothing about empty lines between two pieces, and still misses code an empty line replaced", () => {
    const files = fileChanges(patchOf({ "refund.ts": "a\n" }, { "refund.ts": "a\nb\n\nc\n\n" }));
    const part = (...ranges: [number, number][]) => coverage(files, ranges.map(([start, end]) => ({ space: "shop-api", file: "refund.ts", start, end })), []);
    expect(part([2, 2], [4, 4])).toEqual({ total: 4, covered: 4, missing: [] });
    expect(part()).toMatchObject({ covered: 2, missing: [{ start: 2, end: 4 }] });
    const gone = fileChanges(patchOf({ "refund.ts": "a\nb\nc\n" }, { "refund.ts": "a\n\nc\n" }));
    expect(coverage(gone, [], [])).toMatchObject({ missing: [{ start: 2, end: 2, side: "old" }] });
  });

  it("knows code that only moved, and never takes code that changed on the way for it", () => {
    const [same, changed] = [rules, rules.replace("--ink-3", "--accent").replace("--ink-5", "--ok")].map((css) => {
      const files = fileChanges(patchOf({ "List.vue": `<style>\n${rules}\n</style>\n` }, { "List.vue": "<style src=\"./list.css\" />\n", "list.css": `${css}\n` }));
      const moved = movedCode(files), to = files.find((f) => f.path === "list.css")!;
      return { moved, whole: isMoved(to, { start: 1, end: 8 }, moved) };
    });
    expect(same.moved).toMatchObject([{ from: { file: "List.vue" }, to: { file: "list.css", start: 1, end: 8 } }]);
    expect(same.whole).toBe(true);
    expect(changed.whole).toBe(false);
  });

  it("sets aside what nobody reads line by line", () => {
    const files = fileChanges(patchOf({ "src/a.ts": "1\n" }, { "src/a.ts": "2\n", "pnpm-lock.yaml": "lockfileVersion: 9\n" }));
    expect(hostSkim(files)).toMatchObject([{ file: "pnpm-lock.yaml", reason: "generated" }]);
  });
});

describe("what a file says about itself", () => {
  it("is its comments, not its code; a document or a test speaks for itself", () => {
    const code = "// 已发货的走售后\nconst note = 1; // 只算一次\n/*\n * 金额按行算\n */\nexport const refund = '退款';\n";
    const said = spoken("src/refund.ts", code);
    for (const words of ["已发货的走售后", "只算一次", "金额按行算"]) expect(said).toContain(words);
    expect(said).not.toContain("export const refund");
    expect(spoken("docs/refund.md", "已发货的走售后")).toBe("已发货的走售后");
    expect(spoken("test/refund.test.ts", "it('已发货的走售后')")).toContain("已发货的走售后");
  });
});
