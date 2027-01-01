import { describe, expect, it } from "vitest";
import { EMBED_CHARS } from "../../../src/context/search/vectors/embed-limit.ts";
import { chunkMarkdown, chunkSource } from "../../../src/context/sources/chunk.ts";
import { parseCode } from "../../../src/context/sources/code/code.ts";
import { line, talk, uncovered } from "./chat/chat-lines.ts";

describe("chunkMarkdown", () => {
  it("keeps heading paths and exact line ranges", () => {
    const md = "# Title\nintro\n\n## A\na1\n\n### A.1\ndeep\n## B\nb1\n```\n# not a heading\n```\n";
    const chunks = chunkMarkdown(md, "doc");
    const paths = chunks.map((c) => c.path);
    expect(paths).toEqual(["Title", "Title / A", "Title / A / A.1", "Title / B"]);
    const b = chunks.find((c) => c.path === "Title / B")!;
    expect(md.split("\n").slice(b.lineStart - 1, b.lineEnd).join("\n")).toBe(b.text);
    expect(b.text).toContain("# not a heading");
  });
  it("splits long sections into windows that cover every line", () => {
    const body = Array.from({ length: 300 }, (_, i) => (i % 10 === 9 ? "" : `line ${i} ${"x".repeat(40)}`)).join("\n");
    const chunks = chunkMarkdown(`# Big\n${body}`, "big");
    expect(chunks.length).toBeGreaterThan(3);
    for (let i = 1; i < chunks.length; i++) expect(chunks[i].lineStart).toBe(chunks[i - 1].lineEnd + 1);
  });
});

describe("a chat", () => {
  const TITLE = "退款群", cut = (lines: string[], title = TITLE) => chunkSource("chat", "lark:oc_cut", title, lines.join("\n")).chunks;
  const stored = (lines: string[]) => cut(lines).map((c) => ({ line_start: c.lineStart, line_end: c.lineEnd, text: c.text }));

  it("is cut so that all of every segment is embedded, and nothing said is left out", () => {
    const lines = talk(400);
    lines.splice(120, 0, "", "  ", "");
    const chunks = cut(lines);
    for (const c of chunks) expect(`${c.title}\n${c.text}`.length).toBeLessThanOrEqual(EMBED_CHARS);
    expect(uncovered(lines, stored(lines))).toEqual([]);
    expect(chunks.every((c) => c.text.trim() && c.kind === "message" && c.path === "")).toBe(true);
    // Of the segments that are not cut short by a long message most are about what is aimed at.
    const whole = chunks.filter((c) => c.lineEnd > c.lineStart).map((c) => c.text.length).sort((a, b) => a - b);
    expect(whole[Math.floor(whole.length / 2)]).toBeGreaterThanOrEqual(1400);
    // A name as long as a sentence leaves the less room.
    const long = "退款流程的每一步谁来确认".repeat(20);
    for (const c of cut(lines, long)) expect(`${long}\n${c.text}`.length).toBeLessThanOrEqual(EMBED_CHARS);
  });

  it("repeats the last messages of a segment in the next, a fifth of it at most", () => {
    const chunks = cut(Array.from({ length: 200 }, (_, i) => line(i, "，这一句说的是退款。")));
    expect(chunks.length).toBeGreaterThan(5);
    for (let i = 1; i < chunks.length; i++) {
      const before = chunks[i - 1], again = before.text.split("\n").slice(chunks[i].lineStart - before.lineEnd - 1).join("\n");
      expect(chunks[i].lineStart).toBeLessThanOrEqual(before.lineEnd);
      expect(chunks[i].text.startsWith(again)).toBe(true);
      expect(again.length).toBeLessThanOrEqual(before.text.length / 5);
      expect(chunks[i].lineEnd).toBeGreaterThan(before.lineEnd);
    }
  });

  it("is cut from the front: what comes later changes the last segment only", () => {
    const lines = talk(260), all = cut(lines);
    for (const n of [1, 2, 9, 30, 57, 101, 190, 259]) {
      const before = cut(lines.slice(0, n));
      expect(before.slice(0, -1)).toEqual(all.slice(0, before.length - 1));
    }
  });

  it("has a message longer than a segment in pieces, all on its line", () => {
    const said = `[2026-11-01 10:00] 小王: ${Array.from({ length: 260 }, (_, i) => `第 ${i} 步先查订单，再退款🧾。`).join(" ⏎ ")} (om_long)`;
    const lines = [line(1), line(2), said, line(3)], chunks = cut(lines);
    const pieces = chunks.filter((c) => c.lineStart === 3 && c.lineEnd === 3);
    expect(pieces.length).toBe(Math.ceil(said.length / 1400));
    expect(pieces.map((c) => c.text).join("")).toBe(said);
    for (const c of pieces) expect(c.text.length).toBeGreaterThan(700);
    // Between two lines of it, not in the middle of a word.
    for (const c of pieces.slice(0, -1)) expect(c.text.endsWith(" ⏎ ")).toBe(true);
    expect(chunks.filter((c) => !pieces.includes(c)).map((c) => [c.lineStart, c.lineEnd])).toEqual([[1, 2], [4, 4]]);
    // With nothing to end a piece at, still not through the middle of a character.
    const emoji = cut(["🧾".repeat(1501)]);
    expect(emoji.map((c) => c.text).join("")).toBe("🧾".repeat(1501));
    for (const c of emoji) expect(c.text).toMatch(/^(?:🧾)+$/u);
  });

  it("has the time of the latest message in each segment", () => {
    const at = (lines: string[]) => cut(lines).map((c) => c.at);
    expect(at(["[2026-12-30 23:58] 小王: 能退吗", "[2026-12-31 00:02] 小林: 能退", "没有时间的一行"])).toEqual(["2026-12-31T00:02:00.000Z"]);
    // Captured later than what was said after it.
    expect(at(["[2026-12-31 09:00 话题 omt_1] 小王: 新的", "[2026-06-01 09:00] 小林: 后来才补收的"])).toEqual(["2026-12-31T09:00:00.000Z"]);
    expect(at(["**本人**（2026-12-30 10:03）：查一下退款", "", "**Agent**（2026-12-30 10:05）：查到了", "一共三笔"])).toEqual(["2026-12-30T10:05:00.000Z"]);
    expect(at(["只有一句话", "又一句"])).toEqual([undefined]);
    // Over several days, with a message of several pieces: each segment by the lines in it.
    const lines = Array.from({ length: 200 }, (_, i) => `[2026-12-${10 + Math.floor(i / 30)} ${10 + Math.floor((i % 30) / 6)}:0${i % 6}] 小王: 第 ${i} 条${i % 7 ? "" : "，这一句说的是退款流程。".repeat(i === 105 ? 300 : 20)}`);
    const chunks = cut(lines);
    expect(chunks.filter((c) => c.lineStart === 106 && c.lineEnd === 106).length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.at).toBe(`${lines[c.lineEnd - 1].slice(1, 17).replace(" ", "T")}:00.000Z`);
    expect(new Set(chunks.map((c) => c.at!.slice(0, 10))).size).toBe(7);
    // A document goes by when it was changed.
    expect(chunkSource("doc", "docs/refund.md", "退款说明", "[2026-12-30 10:03] 小王: 抄来的一句").chunks.map((c) => c.at)).toEqual([undefined]);
  });

  it("leaves out stretches with no words", () => {
    expect(cut([""])).toEqual([]);
    expect(cut([...Array(3000).fill(""), line(1), "", ""]).map((c) => [c.lineStart, c.lineEnd, c.text])).toEqual([[3001, 3001, line(1)]]);
  });
});

describe("parseCode", () => {
  it("finds TypeScript declarations, members, calls and imports", () => {
    const src = `import { x } from "./x";\n/** doc */\nexport function foo(a: number) {\n  return bar(a) + x.baz();\n}\nclass K {\n  run() { foo(1); }\n}\nexport const handler = async () => { await foo(2) };\n`;
    const o = parseCode("a.ts", src);
    expect(o.symbols.map((s) => s.qname)).toEqual(["foo", "K", "K.run", "handler"]);
    const foo = o.symbols[0];
    expect([foo.docStart, foo.lineStart, foo.lineEnd, foo.exported]).toEqual([2, 3, 5, true]);
    expect(o.refs).toContainEqual({ fromQname: "", toName: "./x", kind: "import", line: 1, bindings: [{ local: "x", imported: "x" }] });
    expect(o.refs.filter((r) => r.fromQname === "foo").map((r) => r.toName)).toEqual(["bar", "baz"]);
    expect(o.refs.some((r) => r.fromQname === "K.run" && r.toName === "foo")).toBe(true);
  });
  it("outlines Python with the generic parser", () => {
    const o = parseCode("m.py", "import os\n\nclass A:\n    def f(self):\n        pass\n\n    def g(self):\n        return 1\n\ndef top():\n    pass\n");
    expect(o.symbols.map((s) => `${s.qname}:${s.lineStart}-${s.lineEnd}`)).toEqual(["A:3-8", "A.f:4-5", "A.g:7-8", "top:10-11"]);
  });
  it("chunks code by symbol and keeps leftovers as file windows", () => {
    const { chunks } = chunkSource("code", "a.ts", "a.ts", `import a from "a";\n\nexport function one() {\n  return 1;\n}\n`);
    expect(chunks.map((c) => [c.kind, c.lineStart, c.lineEnd])).toEqual([
      ["file", 1, 2],
      ["symbol", 3, 5],
    ]);
  });
});
