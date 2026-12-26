import { expect, it } from "vitest";
import { all } from "../../../src/core/db.ts";
import { testApp } from "../../helpers.ts";

it("the runs of a work handed to an agent, and the sources of a space, are counted without reading the tables", async () => {
  const app = await testApp();
  try {
    const plan = async (sql: string, ...p: string[]) => (await all<{ detail: string }>(app.db, `explain query plan ${sql}`, ...p)).map((r) => r.detail).join("\n");
    expect(await plan("select max(coalesce(finished_at, created_at)) at from runs where json_extract(input, '$.agentWorkId') = ?", "w")).toContain("runs_agent_work");
    // sources/catalog.ts sameSources: `updated_at` is stored after the text, so an index has to have it.
    expect(await plan("select count(*) from sources where space_id = ? and deleted_at is null", "s")).toContain("COVERING INDEX");
    expect(await plan("select updated_at from sources where space_id = ? and deleted_at is null order by updated_at desc limit 1", "s")).toContain("sources_recent_in_space");
  } finally { app.db.close(); }
});
