import { afterEach, expect, it, vi } from "vitest";
import { apiScores } from "../../../../src/context/search/rerank.ts";
import { testEmbedding } from "../../../../src/context/search/vectors/embeddings.ts";
import { scoreText } from "../../../../src/context/sources/guard.ts";
import { setJudgeUrlForTests } from "../../../../src/context/sources/judge.ts";
import { GUARD_CHECKS } from "../../../../src/kernel/config/guard.ts";
import { all } from "../../../../src/core/db.ts";
import { setKey, tryBackendModel } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { clearOutOfQuota } from "../../../../src/kernel/agent/backends/capacity.ts";
import { generateImage } from "../../../../src/kernel/base/media/images.ts";
import { transcribe } from "../../../../src/kernel/base/media/voice.ts";
import { testApp } from "../../../helpers.ts";

afterEach(() => { vi.restoreAllMocks(); setJudgeUrlForTests(null); });

it("counts a request to the local decision model once", async () => {
  const app = await testApp();
  app.config.guard = { ...app.config.guard, modelDir: "/nowhere", judge: { use: "local", provider: "", model: "" } };
  setJudgeUrlForTests("https://example.org");
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ answers: { c1: { type: "choice", probabilities: { 没有: 0.8, "看着像，但不算": 0.1, 有: 0.1 } } } }));
  try {
    expect(await scoreText(app, "material", "材料", [GUARD_CHECKS.at(-1)!])).toEqual({ injection: 0.1 });
    expect(await all(app.db, "select site,task,provider,model,outcome,sends from model_sends")).toEqual([
      { site: "decision", task: "injection-guard", provider: "startlux", model: "StartLux-Decision", outcome: "ok", sends: 1 },
    ]);
  } finally { app.db.close(); }
});

it("counts each search request, keeping input-only usage but never estimating a split from total tokens", async () => {
  const app = await testApp();
  const connection = { apiKeyEnv: "DEMO_KEY", url: "https://example.org/v1", timeoutMs: 5000 };
  vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 7, total_tokens: 7 } }))
    .mockResolvedValueOnce(Response.json({ results: [{ index: 0, score: 1 }], usage: { total_tokens: 12 } }));
  try {
    await testEmbedding(app, { ...app.config.embeddings, ...connection, provider: "api", model: "vec", dimensions: 2 });
    await apiScores(app, { ...app.config.rerank, api: { ...connection, model: "rank" } }, "问题", ["材料"], 5000);
    expect(await all(app.db, "select task,provider,model,outcome,sends,tokens_in,tokens_out from model_sends where site='oneoff' order by task")).toEqual([
      { task: "embed", provider: "example.org", model: "vec", outcome: "ok", sends: 1, tokens_in: 7, tokens_out: 0 },
      { task: "rerank", provider: "example.org", model: "rank", outcome: "ok", sends: 1, tokens_in: 0, tokens_out: 0 },
    ]);
  } finally { app.db.close(); }
});

it("counts media calls and model probes by configured provider, including quota errors and plain text replies", async () => {
  const app = await testApp();
  const provider = { id: "demo", kind: "openai" as const, name: "", backends: [] };
  app.config.ai.providers = [provider];
  app.config.ai.image.provider = app.config.ai.voice.provider = provider.id;
  setKey(app.home, provider.id, "demo-key");
  vi.spyOn(globalThis, "fetch")
    .mockImplementationOnce(async (_url, init) => { throw init!.signal!.reason; })
    .mockResolvedValueOnce(Response.json({ error: { code: "insufficient_quota" } }, { status: 403 }))
    .mockResolvedValueOnce(new Response("文字"))
    .mockResolvedValueOnce(Response.json({ usage: { input_tokens: 4, output_tokens: 1 } }));
  try {
    await expect(generateImage(app, "owner", { prompt: "项目 A", signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    await expect(generateImage(app, "owner", { prompt: "项目 A" })).rejects.toThrow("403");
    await clearOutOfQuota(app, `key:${provider.id}`);
    expect(await transcribe(app, Buffer.from("audio"), "audio/webm")).toBe("文字");
    await tryBackendModel({ baseUrl: "https://example.org", model: "demo" }, "key", fetch, provider.kind, { app, provider });
    expect(await all(app.db, "select task,outcome,sends,tokens_in,tokens_out from model_sends where site='oneoff' and provider='demo' order by task")).toEqual([
      { task: "image", outcome: "refused", sends: 1, tokens_in: 0, tokens_out: 0 },
      { task: "model-test", outcome: "ok", sends: 1, tokens_in: 4, tokens_out: 1 },
      { task: "voice", outcome: "ok", sends: 1, tokens_in: 0, tokens_out: 0 },
    ]);
  } finally { app.db.close(); }
});
