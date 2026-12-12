import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyShellGate, gateFiles, SHELL_GATE_BLOCK, withBlock } from "../../../../src/kernel/agent/commands/shell-gate.ts";

describe("shell gate block", () => {
  it("adds once, updates in place and removes cleanly", () => {
    const base = "export PATH=\"$HOME/.local/bin:$PATH\"\n";
    const added = withBlock(base, true);
    expect(added).toBe(`${base}\n${SHELL_GATE_BLOCK}\n`);
    expect(withBlock(added, true)).toBe(added);
    const old = added.replace("Keeps omem", "Old text keeps omem");
    expect(withBlock(old, true)).toBe(added);
    expect(withBlock(added, false)).toBe(base);
    expect(withBlock(base, false)).toBe(base);
  });

  it("picks the login file bash actually reads and the zsh files", () => {
    const home = mkdtempSync(join(tmpdir(), "omem-shell-gate-"));
    writeFileSync(join(home, ".profile"), "# profile\n");
    writeFileSync(join(home, ".bash_profile"), "# bash profile\n");
    writeFileSync(join(home, ".zshrc"), "# zshrc\n");
    const files = gateFiles(home, { bash: true, zsh: true }).map((f) => f.file.slice(home.length + 1));
    expect(files).toEqual([".bash_profile", ".zlogin", ".zshrc"]);
  });

  it("writes, keeps and removes the block across the files", () => {
    const home = mkdtempSync(join(tmpdir(), "omem-shell-gate-"));
    writeFileSync(join(home, ".profile"), "# profile\n");
    writeFileSync(join(home, ".bashrc"), "# bashrc");
    const files = gateFiles(home, { bash: true, zsh: true });
    expect(applyShellGate(home, true, files).map((c) => c.action)).toEqual(["added", "added", "added"]);
    expect(readFileSync(join(home, ".bashrc"), "utf8")).toBe(`# bashrc\n\n${SHELL_GATE_BLOCK}\n`);
    expect(readFileSync(join(home, ".zlogin"), "utf8")).toBe(`${SHELL_GATE_BLOCK}\n`);
    expect(applyShellGate(home, true, files).map((c) => c.action)).toEqual(["unchanged", "unchanged", "unchanged"]);
    expect(applyShellGate(home, false, files).map((c) => c.action)).toEqual(["removed", "removed", "removed"]);
    expect(readFileSync(join(home, ".profile"), "utf8")).toBe("# profile\n");
    expect(existsSync(join(home, ".zlogin"))).toBe(true);
  });
});
