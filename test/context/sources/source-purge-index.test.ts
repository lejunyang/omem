import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ensurePersonalSpace } from "../../../src/core/spaces.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { purgeSource } from "../../../src/context/sources/store.ts";
import { openHome } from "../../helpers.ts";
import { postgresPlan, sqlitePlan, usesIndex } from "../../db-backends.ts";
import { run, one } from "../../../src/core/db.ts";

it("purging a source uses indexed lookups and preserves other sources", { timeout: 120_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-purge-index-"));
  const app = await openHome(home);
  try {
    await ensurePersonalSpace(app);
    const make = (uri: string) => importText(app, "personal", { uri, kind: "code", text: "export function example() { return 1; }" });
    const removed = await make("removed.ts"), kept = await make("kept.ts");
    for (const source of [removed, kept]) await run(app.db, "insert into source_locations(origin_space,uri,source_id) values('personal',?,?)", source.id, source.id);
    for (const table of ["symbols", "source_locations"]) {
      const plan = await sqlitePlan(app.db, `delete from ${table} where source_id=?`, removed.id);
      if (plan) {
        expect(plan.some((detail) => detail.includes(`SEARCH ${table} USING`))).toBe(true);
        expect(plan.some((detail) => detail.includes(`SCAN ${table}`))).toBe(false);
      } else {
        // EXPLAIN of the delete's lookup: the same condition as a read.
        const index = `${table}_source`, pg = (await postgresPlan(app.db, `select 1 from ${table} where source_id=?`, [removed.id], [index]))!;
        expect(usesIndex(pg, index), pg).toBe(true);
      }
    }
    expect((await one(app.db, "select count(*) as n from symbols where source_id=?", kept.id))?.n).toBeGreaterThan(0);
    await purgeSource(app, removed.id);
    for (const table of ["sources", "symbols", "source_locations"]) {
      const column = table === "sources" ? "id" : "source_id";
      expect((await one(app.db, `select count(*) as n from ${table} where ${column}=?`, removed.id))?.n).toBe(0);
      expect((await one(app.db, `select count(*) as n from ${table} where ${column}=?`, kept.id))?.n).toBeGreaterThan(0);
    }
  } finally {
    app.db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
