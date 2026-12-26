import { describe, expect, it } from "vitest";
import { createRun, listRuns, runAis } from "../../../src/kernel/agent/run/runs.ts";
import { run } from "../../../src/core/db.ts";
import { testApp } from "../../helpers.ts";

describe("runs by backend and model", () => {
  it("lists the backends and models of recent runs and filters by them", async () => {
    const app = await testApp();
    const a = await createRun(app, { userId: "owner", kind: "ingest", title: "整理 A" });
    const b = await createRun(app, { userId: "owner", kind: "ingest", title: "整理 B" });
    const c = await createRun(app, { userId: "owner", kind: "ingest", title: "整理 C" });
    const old = await createRun(app, { userId: "owner", kind: "ingest", title: "更早的" });
    const d = await createRun(app, { userId: "owner", kind: "ingest", title: "整理 D" });
    await run(app.db, "update runs set ai = ? where id = ?", JSON.stringify({ profile: "codex", model: "model-a", effort: "high" }), a.id);
    await run(app.db, "update runs set ai = ? where id = ?", JSON.stringify({ profile: "codex", model: "model-b" }), b.id);
    await run(app.db, "update runs set ai = ? where id = ?", JSON.stringify({ profile: "codex", model: "model-a" }), d.id);
    await run(app.db, "update runs set ai = ? where id = ?", JSON.stringify({ profile: "claude" }), c.id);
    // An older run recorded only the profile it was queued with.
    await run(app.db, "update runs set profile_id = 'claude' where id = ?", old.id);

    expect(await runAis(app)).toEqual([
      { profile: "codex", label: "Codex (ACP)", runs: 3, models: [{ model: "model-a", label: "model-a", value: "codex · model-a", runs: 2 }, { model: "model-b", label: "model-b", value: "codex · model-b", runs: 1 }] },
      { profile: "claude", label: "Claude Code (ACP)", runs: 2, models: [] },
    ]);
    expect((await listRuns(app, { ai: "codex" })).map((r) => r.id).sort()).toEqual([a.id, b.id, d.id].sort());
    expect((await listRuns(app, { ai: "codex", model: "model-b" })).map((r) => r.id)).toEqual([b.id]);
    expect((await listRuns(app, { ai: "claude" })).map((r) => r.id).sort()).toEqual([c.id, old.id].sort());
  });
});
