import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { modelDisplayName } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { backendLabel, modelLabel, modelNameTable, modelOption, withModelLabel } from "../../../../src/kernel/agent/ai/model-names.ts";
import { allProfiles } from "../../../../src/core/config.ts";
import { saveProbe } from "../../../../src/loops/improve/probe.ts";
import { openHome, testApp } from "../../../helpers.ts";

const names = { "71110001": "GPT 6.2 Sol" };

describe("model names, one place", () => {
  it("shows a probed numeric ID and an endpoint ID by name after a restart, before any probe", () => {
    const app = testApp();
    saveProbe(app, "doubao", { at: "", agent: "豆包 OpenAPI", models: Object.keys(names), efforts: [], modelNames: names });
    // An endpoint a key's check answered as a listed model (ai-keys.ts noteModelAccess keeps it in the model cache).
    mkdirSync(join(app.home, "cache"), { recursive: true });
    writeFileSync(join(app.home, "cache", "ai-models.json"), JSON.stringify({ ark: { at: Date.now(), models: ["glm-5"], endpoints: { "ep-20261201-abc": "glm-5" } } }));
    app.db.close();

    // A new process: a fresh App on the same data, no probe run, no startup loading of probes.
    const again = openHome(app.home);
    expect(modelDisplayName("71110001")).toBe("GPT 6.2 Sol");
    expect(modelLabel("71110001")).toBe("GPT 6.2 Sol");
    expect(modelLabel("ep-20261201-abc")).toBe("glm-5");
    expect(modelLabel("gpt-6.1-sol")).toBe("gpt-6.1-sol");
    expect(modelLabel(undefined)).toBe("");
    expect(modelNameTable()).toMatchObject({ "71110001": "GPT 6.2 Sol", "ep-20261201-abc": "glm-5" });
    again.db.close();
  });

  it("keeps the same model through two backends apart, each with its backend's name", () => {
    const app = testApp();
    saveProbe(app, "doubao", { at: "", agent: "豆包 OpenAPI", models: Object.keys(names), efforts: [], modelNames: names });
    const [a, b] = ["codex", "codex-cli"].map((id) => allProfiles(app.config).find((p) => p.id === id)!);
    const viaA = modelOption("71110001", a.id), viaB = modelOption("71110001", b.id);
    expect(viaA).toMatchObject({ value: "codex · 71110001", label: "GPT 6.2 Sol", backend: "codex" });
    expect(viaB).toMatchObject({ value: "codex-cli · 71110001", label: "GPT 6.2 Sol", backend: "codex-cli" });
    expect(viaA.value).not.toBe(viaB.value);
    expect(viaA.backendLabel).not.toBe(viaB.backendLabel);
    expect(backendLabel("codex")).toBe(a.name);
    expect(backendLabel("no-such-backend")).toBe("no-such-backend");
    expect(modelOption("gpt-6.1-sol")).toEqual({ value: "gpt-6.1-sol", label: "gpt-6.1-sol" });
    // A recorded `ai` gets both names; a run pulled with a name this device does not know keeps it.
    expect(withModelLabel({ profile: "codex", model: "71110001" })).toMatchObject({ modelLabel: "GPT 6.2 Sol", backendLabel: viaA.backendLabel });
    expect(withModelLabel({ profile: "codex", model: "71119999", modelName: "GPT 7" })).toMatchObject({ modelLabel: "GPT 7" });
  });
});
