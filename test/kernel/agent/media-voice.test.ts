import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { boot } from "../../../src/main.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { createUser } from "../../../src/core/users.ts";
import { storedFileReadable } from "../../../src/kernel/identity/stored-files.ts";
import { answerAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { createRun, stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { readyHome, rested } from "../../helpers.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { generateImage, setImageFetchForTests } from "../../../src/kernel/base/media/images.ts";
import { liveConnect, listVoiceSessions, realtimeSecret, saveVoiceSession, setVoiceFetchForTests, transcribe, voiceTool } from "../../../src/kernel/base/media/voice.ts";
import { listSkills, skillIndex, skillUsable } from "../../../src/kernel/agent/prompt/specs.ts";
import { all, run } from "../../../src/core/db.ts";
import type { App } from "../../../src/core/app.ts";

afterEach(() => {
  setImageFetchForTests(null);
  setVoiceFetchForTests(null);
});

async function appWithOpenAI(): Promise<App> {
  const home = mkdtempSync(join(tmpdir(), "omem-media-"));
  const b = await boot(await readyHome(home), { port: 0, quiet: true, background: false });
  onTestFinished(async () => { stopWorker(); await b.server.close(); await rested(); b.app.db.close(); });
  b.app.config.ai.providers = [{ id: "o", name: "", kind: "openai", backends: [] }];
  setKey(home, "o", "sk-1");
  return b.app;
}

type Call = { url: string; init: RequestInit };
function fake(answer: (c: Call) => unknown, setter: (f: typeof fetch) => void) {
  const calls: Call[] = [];
  setter((async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(answer({ url, init })), { status: 200 });
  }) as unknown as typeof fetch);
  return calls;
}

describe("image generation", () => {
  it("draws with the Images API and keeps the picture as a stored file", async () => {
    const app = await appWithOpenAI();
    await expect(generateImage(app, "owner", { prompt: "流程图" })).rejects.toThrow(/图片生成模型不可用/);
    app.config.ai.image = { provider: "o", model: "", size: "1536x1024", quality: "" };
    const png = Buffer.from("fake-png-bytes");
    const calls = fake(() => ({ data: [{ b64_json: png.toString("base64"), revised_prompt: "a flow chart" }] }), setImageFetchForTests);
    const img = await generateImage(app, "owner", { prompt: "退款流程示意图", quality: "low" });
    expect(calls[0].url).toBe("https://api.openai.com/v1/images/generations");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ model: "gpt-image-2.6-flare", prompt: "退款流程示意图", n: 1, size: "1536x1024", quality: "low", output_format: "png" });
    expect(img).toMatchObject({ url: `/api/files/${img.name}`, revisedPrompt: "a flow chart", model: "gpt-image-2.6-flare" });
    expect(readFileSync(img.path)).toEqual(png);
    // Served like any other stored file.
    const r = await fetch(`${app.baseUrl}${img.url}`, { headers: { connection: "close" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await r.arrayBuffer())).toEqual(png);

    const userId = "artist", spaceId = "personal-artist";
    await createUser(app, { id: userId, name: "小林" });
    await createUser(app, { id: "reader", name: "小王" });
    const job = await createRun(app, { userId, spaceId, kind: "ask", title: "示意图", taken: true });
    const ctx = { app, actor: "agent" as const, runId: job.id, userId, spaceId, spaces: [spaceId], tools: null };
    app.config.approvals.waitSeconds = 0;
    const draw = () => callTool(ctx, "generate_image", { prompt: "画一扇窗" });
    expect((await draw()).isError).toBe(true);
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?, 'media.images.generate', 'global','','allow',?, 'owner')", userId, new Date().toISOString());
    const pending = async () => (await listAsks(app, { status: "pending", runId: job.id }))[0];
    const reply = await draw();
    expect(reply.isError, reply.text).toBe(false);
    const ask = await pending();
    expect(ask.userId).toBe("owner");
    expect(calls).toHaveLength(1);
    app.config.ai.image.size = "1024x1024";
    expect((await answerAsk(app, ask.id, { by: "owner", approved: true })).result).toContain("有变化");
    expect(calls).toHaveLength(1);
    await draw();
    const answer = await answerAsk(app, (await pending()).id, { by: "owner", approved: true });
    expect(answer.result).toContain(img.url);
    expect(answer.result).not.toContain(app.filesDir);
    expect(calls).toHaveLength(2);
    expect(await storedFileReadable(app, userId, img.name)).toBe(true);
    expect(await storedFileReadable(app, "reader", img.name)).toBe(false);
  });

  it("offers the image skill only once an image model is configured", async () => {
    const app = await appWithOpenAI();
    const skill = listSkills(app).find((s) => s.name === "image-generation")!;
    expect(skill.requires).toEqual(["ai:image"]);
    expect(await skillUsable(app, skill)).toBe(false);
    expect(await skillIndex(app)).not.toContain("image-generation");
    app.config.ai.image.provider = "o";
    expect(await skillUsable(app, skill)).toBe(true);
    expect(await skillIndex(app)).toContain("image-generation");
  });
});

describe("voice", () => {
  it("mints a Realtime client secret carrying the session, with omem's read tools for a chat", async () => {
    const app = await appWithOpenAI();
    app.config.ai.voice = { ...app.config.ai.voice, provider: "o", api: "realtime" };
    const calls = fake(() => ({ value: "ek_123", expires_at: 1900000000 }), setVoiceFetchForTests);
    const s = await realtimeSecret(app, { kind: "chat" });
    expect(s).toEqual({ api: "realtime", model: "gpt-realtime-2.1", secret: "ek_123", expiresAt: 1900000000, callsUrl: "https://api.openai.com/v1/realtime/calls" });
    const body = JSON.parse(String(calls[0].init.body));
    expect(calls[0].url).toBe("https://api.openai.com/v1/realtime/client_secrets");
    expect(body.session).toMatchObject({ type: "realtime", model: "gpt-realtime-2.1", audio: { output: { voice: "marin" } }, tool_choice: "auto" });
    expect(body.session.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(["search", "read_source", "recall"]));
    expect(body.session.tools[0]).toMatchObject({ type: "function", parameters: { type: "object" } });
    // A plugin's conversation: its own instructions, as given, and no tools.
    await realtimeSecret(app, { kind: "plugin", plugin: "english", instructions: "Scene: ordering at a restaurant." });
    const p = JSON.parse(String(calls[1].init.body)).session;
    expect(p.tools).toBeUndefined();
    expect(p.instructions).toBe("Scene: ordering at a restaurant.");
    await expect(liveConnect(app, { kind: "chat" }, "v=0 offer")).rejects.toThrow(/Realtime，不是 GPT-Live/);
  });

  it("opens a GPT-Live session for the browser's SDP, delegating tools to a Responses model", async () => {
    const app = await appWithOpenAI();
    app.config.ai.voice = { ...app.config.ai.voice, provider: "o", api: "live", delegateModel: "gpt-6-sol" };
    const calls = fake(() => ({ session: { id: "live_1" }, transport: { type: "webrtc", sdp: "v=0 answer" } }), setVoiceFetchForTests);
    expect(await liveConnect(app, { kind: "chat" }, "v=0 offer")).toEqual({ api: "live", model: "gpt-live-1", sessionId: "live_1", sdp: "v=0 answer" });
    expect(calls[0].url).toBe("https://api.openai.com/v1/live/sessions");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.transport).toEqual({ type: "webrtc", sdp: "v=0 offer" });
    expect(body.session).toMatchObject({ model: "gpt-live-1", delegation: { type: "responses", responses: { model: "gpt-6-sol", tool_choice: "auto" } } });
    expect(body.session.delegation.responses.tools.some((t: { name: string }) => t.name === "search")).toBe(true);
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer sk-1");
    // A plugin's: no tools for the delegated model either.
    await liveConnect(app, { kind: "plugin", plugin: "english", instructions: "Play a waiter." }, "v=0 offer");
    const plugin = JSON.parse(String(calls[1].init.body)).session;
    expect(plugin.instructions).toBe("Play a waiter.");
    expect(plugin.delegation.responses.tools).toBeUndefined();
  });

  it("transcribes a recording for the input box", async () => {
    const app = await appWithOpenAI();
    app.config.ai.voice = { ...app.config.ai.voice, provider: "o" };
    const calls = fake(() => ({ text: " 明天的评审几点 " }), setVoiceFetchForTests);
    expect(await transcribe(app, Buffer.from("webm"), "audio/webm;codecs=opus")).toBe("明天的评审几点");
    const form = calls[0].init.body as FormData;
    expect(calls[0].url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(form.get("model")).toBe("gpt-transcribe");
    expect((form.get("file") as File).name).toBe("speech.webm");
  });

  it("runs only read tools for the voice model", async () => {
    const app = await appWithOpenAI();
    expect(await voiceTool(app, "owner", "personal", "remember", {})).toMatchObject({ isError: true, text: expect.stringMatching(/不能用工具 remember/) });
    const r = await voiceTool(app, "owner", "personal", "list_spaces", {});
    expect(r.isError).toBe(false);
    expect(r.text).toContain("personal");
  });

  it("keeps the assistant's conversations, without a review run", async () => {
    const app = await appWithOpenAI();
    const t0 = new Date(Date.now() - 5 * 60_000).toISOString();
    const chat = await saveVoiceSession(app, "owner", { api: "live", model: "gpt-live-1", startedAt: t0, transcript: [{ role: "assistant", text: "要查什么？" }, { role: "user", text: "明天的评审几点" }, { role: "user", text: "  " }] });
    expect(await all(app.db, "select id from runs where kind = 'speaking-review'")).toEqual([]);
    const list = await listVoiceSessions(app, "owner");
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: chat.id, purpose: "chat", transcript: [{ role: "assistant" }, { role: "user", text: "明天的评审几点" }] });
    // A practice kept by an older omem is not the assistant's.
    await run(app.db, "insert into voice_sessions(id, user_id, purpose, scenario, api, model, transcript, started_at, ended_at) values('voice_old','owner','practice','在餐厅点餐','live','m','[]',?,?)", t0, t0);
    expect(await listVoiceSessions(app, "owner")).toHaveLength(1);
    expect(await listVoiceSessions(app, "someone-else")).toEqual([]);
    expect(existsSync(join(app.home, "secrets", "ai-keys.json"))).toBe(true);
  });
});
