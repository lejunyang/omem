import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { toolCommand, toolFile } from "../../../src/core/tools.ts";
import { shimManager } from "../../../src/kernel/agent/commands/program-path.ts";

// The command executor runs aad in a sandbox that does not see osdk's state: a shim that works on the
// host fails there with "no backend provides", so the sandbox needs the installed program itself.
describe.skipIf(process.platform === "win32")("toolFile", () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-tool-file-"));
  const shims = join(dir, "shims"), inst = join(dir, "inst"), bin = join(dir, "bin");
  const saved = process.env.PATH;
  beforeAll(() => {
    for (const d of [shims, inst, bin]) mkdirSync(d, { recursive: true });
    writeFileSync(join(bin, "osdk-shim"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, "osdk-shim"), 0o755);
    symlinkSync(join(bin, "osdk-shim"), join(shims, "aad"));
    writeFileSync(join(inst, "aad"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(inst, "aad"), 0o755);
    process.env.PATH = [shims, inst, "/usr/bin", "/bin"].join(delimiter);
  });
  afterAll(() => { process.env.PATH = saved; });

  it("skips osdk's shim that answers on the host and names the installed program", () => {
    expect(toolCommand("aad")).toEqual(["aad"]);
    expect(shimManager(join(shims, "aad"))).toBeNull();
    expect(shimManager(join(inst, "aad"))).toBeUndefined();
    expect(toolFile("aad")).toBe(join(inst, "aad"));
  });
});
