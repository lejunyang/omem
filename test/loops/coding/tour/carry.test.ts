import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { carriedText, carryOver, findAgain } from "../../../../src/loops/coding/tour/carry.ts";
import { fileChanges } from "../../../../src/loops/coding/tour/changes.ts";
import type { Tour } from "../../../../src/loops/coding/tour/format.ts";
import { piecesOf } from "../../../../src/loops/coding/tour/notes.ts";

const dir = mkdtempSync(join(tmpdir(), "omem-carry-"));
const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
/** The change from the first version to this one. */
const change = (files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  git("add", "-A");
  return [{ space: "shop", patch: git("diff", "--cached", "--no-color", "HEAD") }];
};
const body = (n: number, tag = "a") => Array.from({ length: n }, (_, i) => `  ${tag}${i + 1}();`).join("\n");
git("init", "-q", "-b", "main");
writeFileSync(join(dir, "pay.ts"), `import a from "a";\nconst gone = 1;\n${body(12, "old")}\n`);
git("add", "-A");
git("commit", "-q", "-m", "init");

const first = change({
  "pay.ts": `import a from "a";\n${body(12, "old")}\nexport function pay() {\n${body(3, "pay")}\n}\n`,
  "new.ts": `export function one() {\n${body(4, "one")}\n}\n\nexport function two() {\n${body(4, "two")}\n}\n`,
});
const second = change({
  "pay.ts": `import a from "a";\nimport b from "b";\n${body(12, "old")}\nexport function pay() {\n${body(3, "pay")}\n}\n`,
  "new.ts": `export function one() {\n  check();\n${body(4, "one")}\n}\n\n\nexport function two() {\n${body(4, "two")}\n}\n`,
});
const was = fileChanges(first), now = fileChanges(second);
const at = (file: string, start?: number, end?: number, side?: "old") => ({ space: "shop", file, ...(start ? { start, end } : {}), ...(side ? { side } : {}) });

describe("explanations kept when a tour is written anew", () => {
  it("finds the code again by its lines, also inside a new file something else changed in", () => {
    expect(findAgain(was, now, at("pay.ts", 14, 18))).toEqual(at("pay.ts", 15, 19));
    expect(findAgain(was, now, at("new.ts", 8, 13))).toEqual(at("new.ts", 10, 15));
    expect(findAgain(was, now, at("new.ts", 1, 6))).toBeNull();
    expect(findAgain(was, now, at("new.ts"))).toBeNull();
    // Another line went in where this one was taken out: no longer the same change.
    expect(findAgain(was, was, at("pay.ts", 2, 2, "old"))).toEqual(at("pay.ts", 2, 2, "old"));
    expect(findAgain(was, now, at("gone.ts", 1, 2))).toBeNull();
  });

  const seg = (r: object, what: string) => ({ ...r, what, why: [{ source: "guess" as const, text: "可能" }] }) as Tour["steps"][0]["segments"][0];
  const tour = {
    background: { problem: "付款", why: [], compare: [], watch: [], missing: [] }, skim: [],
    steps: [
      { id: "S1", title: "付款", tags: [], segments: [seg(at("pay.ts", 14, 18), "付款入口"), seg(at("pay.ts", 2, 2, "old"), "删掉没用的常量")] },
      { id: "S2", title: "两个函数", tags: [], segments: [seg(at("new.ts", 1, 6), "第一个"), seg(at("new.ts", 8, 13), "第二个")] },
    ],
  } as unknown as Tour;

  it("keeps what still holds and names what is left to write", () => {
    const c = carryOver({ tour, patches: first }, second, new Set())!;
    expect(c.draft.steps.map((s) => s.segments.map((g) => [g.what, g.start]))).toEqual([[["付款入口", 15], ["删掉没用的常量", 2]], [["第二个", 10]]]);
    const text = carriedText(c, second, false);
    expect(text).toMatch(/S2 两个函数\n {2}- K3 new\.ts:10-15 第二个/);
    expect(text).toMatch(/只写这些：\n\n- new\.ts:1-7\n- pay\.ts:2\n/);
  });

  it("explains again what the reader kept an answer for, and writes it whole when little still holds", () => {
    const pieces = piecesOf({ tour, patches: first });
    expect(carryOver({ tour, patches: first }, second, new Set([pieces[1].key]))!.draft.steps[0].segments.map((g) => g.what)).toEqual(["付款入口"]);
    expect(carryOver({ tour, patches: first }, second, new Set([pieces[0].key, pieces[3].key]))).toBeNull();
  });
});
