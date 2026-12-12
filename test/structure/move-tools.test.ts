import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omem-tool-move-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  writeFileSync(join(root, "src/registry.ts"), [
    'export const tools = [];',
    'export const def = tool => tools.push(tool);',
  ].join("\n"));
  writeFileSync(join(root, "src/message.ts"), 'export const text = "message";');
  const source = [
    'import { def, tools } from "./registry.ts";',
    'function title() { return "first"; }',
    'def({ name: "a", description: title() });',
    'def({ name: "b", description: `line 1',
    'line 2` });',
    'def({ name: "middle" });',
    'def({ name: "c", handler: () => import("./message.ts") });',
    'console.log(JSON.stringify([tools, (await tools.at(-1).handler()).text]));',
    '',
  ].join("\r\n");
  writeFileSync(join(root, "src/tools.ts"), source);
  const args = [resolve("scripts/restructure/move-tools.ts"), "--from", "src/tools.ts", "--to", "src/group/index.ts",
    "--match", "^(a|b|c)$", "--with", "title", "--register"];
  const run = (...more: string[]) => spawnSync(process.execPath, [...args, ...more], { cwd: root, encoding: "utf8" });
  const result = () => execFileSync(process.execPath, ["src/tools.ts"], { cwd: root, encoding: "utf8" });
  return { root, source, run, result };
}

describe("工具分段登记", () => {
  it("保留顺序、多行文案和动态引入，工具共用的函数随迁", () => {
    const { root, source, run, result } = fixture();
    try {
      const before = result();
      const names = "registerFirst,registerLast";
      expect(run(names, "--dry").status).toBe(0);
      expect(readFileSync(join(root, "src/tools.ts"), "utf8")).toBe(source);
      expect(existsSync(join(root, "src/group"))).toBe(false);
      const moved = run(names);
      expect(moved.status, moved.stderr).toBe(0);
      expect(result()).toBe(before);
      expect(readFileSync(join(root, "src/group/index.ts"), "utf8")).toContain("function title()");
      expect(readFileSync(join(root, "src/tools.ts"), "utf8")).not.toContain("function title()");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it("段数不匹配、函数名重复或占用已有名称时保留原文件", () => {
    const { root, source, run } = fixture();
    try {
      for (const names of ["one", "same,same", "tools,next", "one,title", "return,next", "foo-bar,next"]) {
        expect(run(names).status).not.toBe(0);
      }
      expect(run().status).not.toBe(0);
      expect(readFileSync(join(root, "src/tools.ts"), "utf8")).toBe(source);
      expect(existsSync(join(root, "src/group"))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
