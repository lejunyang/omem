import { describe, expect, it } from "vitest";
import { one, run } from "../../../src/core/db.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { modelDisplayName } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { aiUsageText } from "../../../src/kernel/agent/types.ts";
import { backendLabel } from "../../../src/kernel/agent/ai/model-names.ts";
import { loadProbedModelNames, saveProbe } from "../../../src/loops/improve/probe.ts";
import { createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { recordRunAI } from "../../../src/kernel/agent/run/runner.ts";
import { testApp } from "../../helpers.ts";

const names = { "71110001": "GPT 6.2 Sol", "71110002": "GPT 6.1 Sol" };
const runAi = async (app: Awaited<ReturnType<typeof testApp>>, id: string) => JSON.parse((await one<{ ai: string }>(app.db, "select ai from runs where id=?", id))!.ai);

describe("model IDs a probe named", () => {
  it("show as names, are written next to new runs' IDs, and old runs get them without changing their times", async () => {
    const app = await testApp();
    const old = await createRun(app, { userId: "owner", kind: "ask", title: "旧的" });
    const cli = await createRun(app, { userId: "owner", kind: "ask", title: "命令行记的同一个 ID" });
    await run(app.db, "update runs set ai=?, profile_id='doubao', finished_at='2026-12-01T00:00:00.000Z' where id=?", JSON.stringify({ profile: "doubao", model: "71110001", effort: "high" }), old.id);
    await run(app.db, "update runs set ai=?, profile_id='doubao-cli' where id=?", JSON.stringify({ profile: "doubao-cli", model: "71110002" }), cli.id);
    const other = await createRun(app, { userId: "owner", kind: "ask", title: "别的模型" });
    await run(app.db, "update runs set ai=?, profile_id='codex' where id=?", JSON.stringify({ profile: "codex", model: "gpt-6.1-sol" }), other.id);
    const before = (await one<{ finished_at: string }>(app.db, "select finished_at from runs where id=?", old.id))!.finished_at;

    await saveProbe(app, "doubao", { at: "", agent: "豆包 OpenAPI", models: Object.keys(names), efforts: [], modelNames: names });
    expect(await modelDisplayName("71110001")).toBe("GPT 6.2 Sol");
    const profile = agentProfileSchema.parse({ id: "doubao", transport: "doubao", command: "doubao-openapi", model: "71110001", effort: "high" });
    // The status line says how the backend runs, by its name: “使用 AI：豆包 (OpenAPI) · GPT 6.2 Sol · high”.
    expect(await aiUsageText(profile)).toContain(`使用 AI：${backendLabel("doubao")} · GPT 6.2 Sol · high`);
    expect(backendLabel("doubao")).not.toBe("doubao");

    expect(await runAi(app, old.id)).toMatchObject({ model: "71110001", modelName: "GPT 6.2 Sol", effort: "high" });
    expect(await runAi(app, cli.id)).toMatchObject({ model: "71110002", modelName: "GPT 6.1 Sol" });
    expect((await runAi(app, other.id)).modelName).toBeUndefined();
    expect((await one<{ finished_at: string }>(app.db, "select finished_at from runs where id=?", old.id))!.finished_at).toBe(before);
    expect((await getRun(app, old.id)).ai).toMatchObject({ modelName: "GPT 6.2 Sol" });

    const fresh = await createRun(app, { userId: "owner", kind: "ask", title: "新的" });
    await recordRunAI(app, fresh.id, profile, true);
    expect(await runAi(app, fresh.id)).toMatchObject({ model: "71110001", modelName: "GPT 6.2 Sol" });

    // Names already written are not looked for again; a run recorded later is named at the next start.
    const late = await createRun(app, { userId: "owner", kind: "ask", title: "后来的" });
    await run(app.db, "update runs set ai=? where id=?", JSON.stringify({ profile: "doubao", model: "71110001" }), late.id);
    await saveProbe(app, "doubao", { at: "", agent: "豆包 OpenAPI", models: Object.keys(names), efforts: [], modelNames: names });
    expect((await runAi(app, late.id)).modelName).toBeUndefined();
    await run(app.db, "delete from kv where key='run-model-names'");
    await loadProbedModelNames(app);
    expect((await runAi(app, late.id)).modelName).toBe("GPT 6.2 Sol");
  });
});
