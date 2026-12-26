import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildSnapshot } from "../../../src/kernel/peers/pull-transfer.ts";
import { testApp } from "../../helpers.ts";

it("a snapshot whose caller hung up stops copying the database and leaves nothing behind", async () => {
  const app = await testApp();
  const into = mkdtempSync(join(tmpdir(), "omem-abort-"));
  try {
    const gone = new AbortController();
    const built = buildSnapshot(app, undefined, into, gone.signal);
    gone.abort();
    await expect(built).rejects.toThrow();
    expect(readdirSync(into)).toEqual([]);
  } finally {
    rmSync(into, { recursive: true, force: true });
    app.db.close();
  }
});
