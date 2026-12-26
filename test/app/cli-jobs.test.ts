import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import * as library from "../../src/app/cli/open.ts";
import { cliRuntime } from "../../src/app/cli/runtime.ts";
import { sourceCommands } from "../../src/app/cli/sources.ts";
import { listSources } from "../../src/context/sources/store.ts";
import { updateSpace } from "../../src/core/spaces.ts";
import * as runs from "../../src/kernel/agent/run/runs.ts";
import { testApp } from "../helpers.ts";

const exitCode = process.exitCode;
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function fixture() {
  const app = await testApp();
  vi.spyOn(library, "openCliApp").mockResolvedValue(app);
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => url.endsWith("/api/settings")
    ? Response.json({ home: app.home })
    : new Response(": connected\n\n"));
  vi.stubGlobal("fetch", fetch);
  const program = new Command().exitOverride();
  const runtime = cliRuntime(program);
  sourceCommands(program, runtime);
  return { app, program, runtime, fetch };
}

it("omem add saves the note without waiting for an empty run id when automatic processing is off", async () => {
  const { app, program, fetch } = await fixture();
  try {
    await updateSpace(app, "personal", { settings: { autoIngest: false } });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await program.parseAsync(["add", "采购清单"], { from: "user" });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("已保存"));
    expect((await listSources(app, { spaceId: "personal" })).sources.map(s => s.title)).toContain("采购清单");
    expect(fetch.mock.calls.some(([url]) => url.includes("/api/events"))).toBe(false);
  } finally { app.db.close(); }
});

it("does not subscribe to events for a quiet command with no reply and no run", async () => {
  const { app, runtime, fetch } = await fixture();
  try {
    const result = await runtime.runJob(() => ({ runId: null, reply: null }), { answer: true });
    expect(result.status).toBe("done");
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally { app.db.close(); }
});

it.each([false, true])("prints a completed answer once with live text available: %s", async streamed => {
  const { app, runtime, fetch } = await fixture();
  try {
    const job = await runs.createRun(app, { kind: "ask", userId: "owner", title: "发布日", taken: true });
    app.config.token = "example";
    const event = { type: "run-event", runId: job.id, event: { type: "text-delta", data: { text: "周三发布。" } } };
    if (streamed) fetch.mockResolvedValueOnce(Response.json({ home: app.home })).mockResolvedValueOnce(new Response(`data: ${JSON.stringify(event)}\n\n`));
    vi.spyOn(runs, "waitForAnswerRun").mockImplementation(async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      return { ...job, status: "done", output: { answer: "周三发布" } };
    });
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await runtime.runJob(() => job, { answer: true });
    const text = out.mock.calls.map(([line]) => line).join("");
    out.mockRestore();
    expect(text).toBe(streamed ? "周三发布。\n" : "周三发布\n");
    const [url, init] = fetch.mock.calls[1];
    expect(url).toMatch(/\/api\/events\?run=[^&]+$/);
    expect(init?.headers).toEqual({ authorization: "Bearer example" });
    expect(init?.signal?.aborted).toBe(true);
  } finally { app.db.close(); }
});

it("stops listening for cancellation and progress when waiting fails", async () => {
  const { app, runtime, fetch } = await fixture();
  try {
    const previous = process.listenerCount("SIGINT");
    await expect(runtime.runJob(() => ({ runId: "missing" }))).rejects.toThrow(/运行记录不存在/);
    expect(process.listenerCount("SIGINT")).toBe(previous);
    expect(fetch.mock.calls[1][1]?.signal?.aborted).toBe(true);
  } finally { app.db.close(); }
});

it.each(["first", "later"])("reports a non-zero exit code if the %s requested run fails", async failed => {
  const { app, runtime } = await fixture();
  try {
    const make = (title: string) => runs.createRun(app, { kind: "ask", userId: "owner", title, taken: true });
    const jobs = [await make("first"), await make("later")];
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.spyOn(runs, "waitForRun").mockImplementation(async (_app, id): Promise<runs.Run> => {
      const job = jobs.find(j => j.id === id)!;
      return job.title === failed ? { ...job, status: "failed", error: "处理失败" } : { ...job, status: "done" };
    });
    process.exitCode = 0;
    await runtime.runJob(() => jobs);
    expect(process.exitCode).toBe(1);
  } finally { app.db.close(); }
});
