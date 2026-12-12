import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sweepTemp, TEMP_STALE_MS } from "../../../src/kernel/base/diagnostics/temp-sweep.ts";

it("removes our own temporary directories a day after anyone touched them, and nothing else", async () => {
  const base = mkdtempSync(join(tmpdir(), "omem-sweep-test-"));
  const old = new Date(Date.now() - TEMP_STALE_MS - 60_000);
  const make = (name: string, aged: boolean) => {
    const dir = join(base, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "part"), "x");
    if (aged) utimesSync(dir, old, old);
    return dir;
  };
  const stale = make("omem-snap-Ab12Cd", true), staleLong = make("omem-doc-raw-Zz99Yy", true);
  const fresh = make("omem-snap-Qq11Ww", false);
  const named = make("omem-home-1001", true), foreign = make("other-tool-Ab12Cd", true);
  const file = join(base, "omem-note-Ab12Cd");
  writeFileSync(file, "x");
  utimesSync(file, old, old);
  try {
    expect(await sweepTemp(base)).toBe(2);
    expect([stale, staleLong].map((d) => existsSync(d))).toEqual([false, false]);
    expect([fresh, named, foreign, file].map((d) => existsSync(d))).toEqual([true, true, true, true]);
    expect(await sweepTemp(join(base, "missing"))).toBe(0);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
