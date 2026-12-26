import { seqMap } from "../../../../src/core/seq.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { modelDisplayName } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { aiLine, backendLabel, modelLabel, modelNameTable, modelOption, withModelLabel } from "../../../../src/kernel/agent/ai/model-names.ts";
import { allProfiles } from "../../../../src/core/config.ts";
import { saveProbe } from "../../../../src/loops/improve/probe.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createRun, getRun, listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { followAiLabel } from "../../../../src/loops/supervise/long-tasks.ts";
import { runCommand } from "../../../../src/loops/chat/commands.ts";
import { createThread, getThread, updateThread } from "../../../../src/kernel/agent/session/threads.ts";
import { answerNote } from "../../../../src/adapters/channels/lark/bot/messages.ts";
import { createUser } from "../../../../src/core/users.ts";
import { setMemberThreadAi } from "../../../../src/kernel/agent/accounts/member-ai.ts";
import { memoryQualityStats } from "../../../../src/context/memory/quality.ts";
import { aiUsageText } from "../../../../src/kernel/agent/types.ts";
import { openHome, testApp, testHome } from "../../../helpers.ts";

const names = { "71110001": "GPT 6.2 Sol" };

describe("model names, one place", () => {
  it("shows a probed numeric ID and an endpoint ID by name after a restart, before any probe", async () => {
    const app = await testApp();
    await saveProbe(app, "doubao", { at: "", agent: "豆包 OpenAPI", models: Object.keys(names), efforts: [], modelNames: names });
    // An endpoint a key's check answered as a listed model (ai-keys.ts noteModelAccess keeps it in the model cache).
    mkdirSync(join(app.home, "cache"), { recursive: true });
    writeFileSync(join(app.home, "cache", "ai-models.json"), JSON.stringify({ ark: { at: Date.now(), models: ["glm-5"], endpoints: { "ep-20261201-abc": "glm-5" } } }));
    app.db.close();

    // A new process: a fresh App on the same data, no probe run, no startup loading of probes.
    const again = await openHome(app.home);
    expect(await modelDisplayName("71110001")).toBe("GPT 6.2 Sol");
    expect(await modelLabel("71110001")).toBe("GPT 6.2 Sol");
    expect(await modelLabel("ep-20261201-abc")).toBe("glm-5");
    expect(await modelLabel("gpt-6.1-sol")).toBe("gpt-6.1-sol");
    expect(await modelLabel(undefined)).toBe("");
    expect(await modelNameTable()).toMatchObject({ "71110001": "GPT 6.2 Sol", "ep-20261201-abc": "glm-5" });
    again.db.close();
  });

  it("keeps the same model through two backends apart, each with its backend's name", async () => {
    const app = await testApp();
    await saveProbe(app, "doubao", { at: "", agent: "豆包 OpenAPI", models: Object.keys(names), efforts: [], modelNames: names });
    const [a, b] = ["codex", "codex-cli"].map((id) => allProfiles(app.config).find((p) => p.id === id)!);
    const viaA = await modelOption("71110001", a.id), viaB = await modelOption("71110001", b.id);
    expect(viaA).toMatchObject({ value: "codex · 71110001", label: "GPT 6.2 Sol", backend: "codex" });
    expect(viaB).toMatchObject({ value: "codex-cli · 71110001", label: "GPT 6.2 Sol", backend: "codex-cli" });
    expect(viaA.value).not.toBe(viaB.value);
    expect(viaA.backendLabel).not.toBe(viaB.backendLabel);
    expect(backendLabel("codex")).toBe(a.name);
    expect(backendLabel("no-such-backend")).toBe("no-such-backend");
    expect(await modelOption("gpt-6.1-sol")).toEqual({ value: "gpt-6.1-sol", label: "gpt-6.1-sol" });
    // A recorded `ai` gets both names; a run pulled with a name this device does not know keeps it.
    expect(await withModelLabel({ profile: "codex", model: "71110001" })).toMatchObject({ modelLabel: "GPT 6.2 Sol", backendLabel: viaA.backendLabel });
    expect(await withModelLabel({ profile: "codex", model: "71119999", modelName: "GPT 7" })).toMatchObject({ modelLabel: "GPT 7" });
    // A long task's follow-up AI on its card, in the notices and in `/跟进`.
    expect(await followAiLabel({ profile: "codex", model: "71110001", effort: "high" })).toBe("Codex (ACP) · GPT 6.2 Sol · high");
    // Every line that shows a chosen or recorded AI (cards, commands, notices) says how the backend runs.
    expect(await aiLine({ profile: "codex", model: "71110001" })).toBe("Codex (ACP) · GPT 6.2 Sol");
    expect(await aiLine({ profile: "codex-cli", model: "71110001" })).toBe("Codex (CLI) · GPT 6.2 Sol");
    expect(await aiLine({ profile: "codex-cli", model: "71119999", modelName: "GPT 7" })).toBe("Codex (CLI) · GPT 7");
  });

  it("says how the backend runs in `/model` and `/agent` outside Feishu, for the owner and for a member", async () => {
    const app = await testApp();
    try {
      await saveProbe(app, "codex-cli", { at: "", agent: "示例后端", models: Object.keys(names), efforts: [], modelNames: names });
      app.config.agents.default = "codex-cli";
      const owner = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web", key: "w-owner" });
      const asOwner = { userId: "owner", channel: "web", text: "", isGroup: false };
      const shown = await runCommand(app, owner, "/model", asOwner);
      expect(shown).toContain("后端：Codex (CLI)");
      expect(shown).toContain("71110001（GPT 6.2 Sol）");
      // `/agent` lists the IDs one types, each with its name; what it switched to is said by name.
      expect(await runCommand(app, owner, "/agent", asOwner)).toContain("codex-cli（Codex (CLI) · ");
      expect(await runCommand(app, owner, "/agent codex-cli", asOwner)).toBe("本会话改用 Codex (CLI)。");
      expect(await runCommand(app, await getThread(app, owner.id), "/agent", asOwner)).toContain("当前：Codex (CLI)\n");
      const member = await createUser(app, { name: "小王", id: "xiaowang" });
      const theirs = await createThread(app, { userId: member.id, spaceId: "personal", channel: "web", key: "w-member" });
      const asMember = { userId: member.id, channel: "web", text: "", isGroup: false };
      expect(await runCommand(app, theirs, "/model", asMember)).toContain("当前后端：Codex (CLI) · ");
      await setMemberThreadAi(app, theirs.id, member.id, { profile: "codex-cli" });
      expect(await runCommand(app, await getThread(app, theirs.id), "/agent", asMember)).toMatch(/^当前：Codex \(CLI\)\n/);
    } finally { app.db.close(); }
  });

  it("names the backend in `/status` and under a Feishu answer, where they used to read the recorded ID", async () => {
    const app = await testApp();
    try {
      await saveProbe(app, "codex-cli", { at: "", agent: "示例后端", models: Object.keys(names), efforts: [], modelNames: names });
      const r = await createRun(app, { userId: "owner", kind: "ask", title: "示例" });
      await run(app.db, "update runs set ai=?, profile_id='codex-cli' where id=?", JSON.stringify({ profile: "codex-cli", model: "71110001", effort: "high" }), r.id);
      expect(await answerNote(app, r.id)).toBe(`id ${r.id} · Codex (CLI) · GPT 6.2 Sol · high`);
      const t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web", key: "w-status" });
      await updateThread(app, t.id, { agentProfile: "codex-cli|assistant", agentSession: "s-1" });
      expect(await runCommand(app, await getThread(app, t.id), "/status", { userId: "owner", channel: "web", text: "", isGroup: false })).toContain("可恢复（Codex (CLI) / assistant）");
    } finally { app.db.close(); }
  });

  it("names the backend and the model in a run's “使用 AI” line and in the memory statistics", async () => {
    const app = await testApp();
    try {
      await saveProbe(app, "codex-cli", { at: "", agent: "示例后端", models: Object.keys(names), efforts: [], modelNames: names });
      const cli = allProfiles(app.config).find((p) => p.id === "codex-cli")!;
      expect(await aiUsageText({ ...cli, model: "71110001", effort: "high" })).toBe("使用 AI：Codex (CLI) · GPT 6.2 Sol · high");
      await run(app.db, "insert into memory_rejections(id,space_id,tool,kind,content,codes,run_id,agent_profile,model,effort,shadow,at) values(?,?,?,?,?,?,?,?,?,?,?,?)",
        "rej1", "personal", "remember", "fact", "示例内容", JSON.stringify(["empty"]), null, "codex-cli", "71110001", null, 0, new Date().toISOString());
      expect((await memoryQualityStats(app)).map((s) => s.model)).toEqual(["Codex (CLI) · GPT 6.2 Sol"]);
    } finally { app.db.close(); }
  });

  it("shows a review's AI on the work page by the backend's and the model's names the server gave", async () => {
    const { reviewAi, checkRows } = (await import("../../../../web/src/modules/coding/lib/" + "reviews.ts")) as {
      reviewAi: (r: unknown) => string; checkRows: (round: unknown, reviews: unknown[]) => { ai: string }[];
    };
    const review = { check_name: "reviewer", verdict: "approved", profile_id: "codex-cli", backendLabel: "Codex (CLI)", model: "71110001", modelLabel: "GPT 6.2 Sol", effort: "high", findings: [] };
    expect(reviewAi(review)).toBe("Codex (CLI) · GPT 6.2 Sol · high");
    expect(checkRows({ plan: { checks: ["reviewer"] }, stage: "done" }, [review]).map((r) => r.ai)).toEqual(["Codex (CLI) · GPT 6.2 Sol · high"]);
  });

  it("gives pages the whole table, and runs carry their model's and backend's names", async () => {
    const app = await testApp();
    await saveProbe(app, "doubao", { at: "", agent: "豆包 OpenAPI", models: Object.keys(names), efforts: [], modelNames: names });
    mkdirSync(join(app.home, "cache"), { recursive: true });
    writeFileSync(join(app.home, "cache", "ai-models.json"), JSON.stringify({ ark: { at: Date.now(), models: ["glm-5"], endpoints: { "ep-20261201-abc": "glm-5" } } }));
    const viaA = await createRun(app, { userId: "owner", kind: "ask", title: "经 Codex ACP" });
    const viaB = await createRun(app, { userId: "owner", kind: "ask", title: "经 Codex 命令行" });
    await run(app.db, "update runs set ai=?, profile_id='codex' where id=?", JSON.stringify({ profile: "codex", model: "71110001" }), viaA.id);
    await run(app.db, "update runs set ai=?, profile_id='codex-cli' where id=?", JSON.stringify({ profile: "codex-cli", model: "71110001" }), viaB.id);
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const table = (await server.inject({ url: "/api/ai/model-names" })).json();
      expect(table.names).toMatchObject({ "71110001": "GPT 6.2 Sol", "ep-20261201-abc": "glm-5" });
      expect(table.backends.codex).toBe(backendLabel("codex"));
      const one = (await server.inject({ url: `/api/runs/${viaA.id}` })).json();
      expect((one.run ?? one).ai).toMatchObject({ model: "71110001", modelLabel: "GPT 6.2 Sol", backendLabel: backendLabel("codex") });
      const list = (await server.inject({ url: "/api/runs?all=true" })).json().runs as { id: string; ai: { modelLabel?: string } }[];
      expect(list.find((r) => r.id === viaB.id)?.ai).toMatchObject({ modelLabel: "GPT 6.2 Sol", backendLabel: backendLabel("codex-cli") });
      // The run detail shows what the server named (web/src/api.ts aiLabel → model-names.ts aiLine).
      // The web client uses bundler resolution; the root test project uses NodeNext.
      const { aiLabel } = (await import("../../../../web/src/" + "api.ts")) as { aiLabel: (r: unknown) => string };
      const shownB = (await server.inject({ url: `/api/runs/${viaB.id}` })).json();
      expect(aiLabel((one.run ?? one))).toBe("Codex (ACP) · GPT 6.2 Sol");
      expect(aiLabel((shownB.run ?? shownB))).toBe("Codex (CLI) · GPT 6.2 Sol");
      // The names are the responses': a run as code reads (and copies into another run) keeps only the IDs.
      expect((await getRun(app, viaA.id)).ai).toEqual({ profile: "codex", model: "71110001" });
      expect((await listRuns(app, { id: viaB.id }))[0].ai).toEqual({ profile: "codex-cli", model: "71110001" });
      const ais = (await server.inject({ url: "/api/runs/ais" })).json().backends as { profile: string; label: string; models: { value: string; label: string }[] }[];
      const values = ais.flatMap((b) => b.models.map((m) => m.value));
      expect(values).toEqual(expect.arrayContaining(["codex · 71110001", "codex-cli · 71110001"]));
      expect(ais.find((b) => b.profile === "codex-cli")).toMatchObject({ label: backendLabel("codex-cli"), models: [{ label: "GPT 6.2 Sol" }] });
    } finally { await server.close(); }
  });

  it("names a pulled run's model by the name it recorded, in its detail and in the filter alike", async () => {
    // This device never probed these models: its name table is empty, the runs came from another device.
    const app = await testApp();
    expect(await modelNameTable()).toEqual({});
    const recorded = { "71110001": "Model A", "71110002": "Model B" };
    const ids = await seqMap(Object.entries(recorded), async ([model, modelName]) => {
      const r = await createRun(app, { userId: "owner", kind: "ask", title: `拉来的 ${model}` });
      await run(app.db, "update runs set ai=?, profile_id='doubao' where id=?", JSON.stringify({ profile: "doubao", model, modelName }), r.id);
      return r.id;
    });
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const detail = (await server.inject({ url: `/api/runs/${ids[1]}` })).json();
      expect((detail.run ?? detail).ai).toMatchObject({ model: "71110002", modelLabel: "Model B" });
      const ais = (await server.inject({ url: "/api/runs/ais" })).json().backends as { profile: string; models: { model: string; label: string; value: string }[] }[];
      const models = ais.find((b) => b.profile === "doubao")!.models;
      expect(models.map(({ model, label, value }) => ({ model, label, value })).sort((a, b) => a.model.localeCompare(b.model))).toEqual([
        { model: "71110001", label: "Model A", value: "doubao · 71110001" },
        { model: "71110002", label: "Model B", value: "doubao · 71110002" },
      ]);
    } finally { await server.close(); }
  });

  /** An older data directory: the probe kept its names under `probe:<backend>`, there is no `model-names` yet. */
  async function olderHome(fill?: (app: Awaited<ReturnType<typeof openHome>>) => unknown) {
    const home = await testHome({ agents: { default: "numeric", profiles: [{ id: "numeric", transport: "acp", command: process.execPath, args: [], model: "71110001" }] } });
    const old = await openHome(home);
    await run(old.db, "insert into kv(key, value) values(?, ?)", "probe:numeric", JSON.stringify({ at: "", agent: "示例后端", models: ["71110001"], efforts: [], modelNames: names }));
    await run(old.db, "delete from kv where key = 'model-names'");
    await fill?.(old);
    old.db.close();
    return home;
  }
  const cli = (home: string, args: string[]) =>
    spawnSync(process.execPath, ["src/cli.ts", ...args], { env: { ...process.env, OMEM_URL: "", OMEM_TOKEN: "", OMEM_HOME: home }, windowsHide: true, encoding: "utf8", timeout: 60000 });

  it("shows an older version's probed names on the first command after an upgrade, before the service ever started", async () => {
    const home = await olderHome();
    const out = cli(home, ["agents"]);
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("model=71110001（GPT 6.2 Sol）");
    const after = await openHome(home);
    try {
      expect(JSON.parse((await one<{ value: string }>(after.db, "select value from kv where key = 'model-names'"))!.value)).toMatchObject(names);
    } finally { after.db.close(); }
  }, 90_000);

  it("names the model in `memories rejections` run first on an older data directory, opened through its own --home", async () => {
    const home = await olderHome((app) =>
      run(app.db, "insert into memory_rejections(id,space_id,tool,kind,content,codes,run_id,agent_profile,model,effort,shadow,at) values(?,?,?,?,?,?,?,?,?,?,?,?)",
        "rej1", "personal", "remember", "fact", "示例内容", JSON.stringify(["empty"]), null, "numeric", "71110001", null, 0, new Date().toISOString()));
    // --home on `memories` itself, and an OMEM_HOME pointing elsewhere: the command's own directory is the one opened.
    const out = spawnSync(process.execPath, ["src/cli.ts", "memories", "--home", home, "rejections"], {
      env: { ...process.env, OMEM_URL: "", OMEM_TOKEN: "", OMEM_HOME: join(home, "not-this-one") }, windowsHide: true, encoding: "utf8", timeout: 60000,
    });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("GPT 6.2 Sol [empty] 示例内容");
    expect(out.stdout).not.toContain("71110001");
  }, 90_000);
});
