import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { startWorker, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { loadPlugins } from "../../../src/kernel/modules/plugins/registry.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { setLintSpecForTests } from "../../../src/loops/uidesign/lint.ts";
import { promoteProto } from "../../../src/loops/uidesign/protos/promote.ts";
import { getProto, protoVersions, setProtoWaitForTests, startProto } from "../../../src/loops/uidesign/protos/index.ts";
import { testApp } from "../../helpers.ts";

const freePort = () =>
  new Promise<number>((ok, fail) => {
    const s = createServer();
    s.once("error", fail).listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => ok(p));
    });
  });
const gitIn = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const script = (steps: unknown[]) => `PROTO_SCRIPT:${Buffer.from(JSON.stringify(steps)).toString("base64")}`;

const app = await testApp();
const promptLog = join(app.home, "prototype-prompts.jsonl");
let server: Awaited<ReturnType<typeof startServer>>;
let wsDir = "";
const node = process.execPath;

beforeAll(async () => {
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "uidesign-proto", FAKE_PROMPT_LOG: promptLog } })];
  app.config.notify.quietStart = 0;
  app.config.notify.quietEnd = 0;
  app.config.preview = { ...app.config.preview, port: await freePort() };
  // The team's prototype workspace, made from the example template; a small dev server stands in for Vite.
  wsDir = mkdtempSync(join(tmpdir(), "omem-playground-"));
  cpSync(resolve("test/fixtures/uidesign/playground"), wsDir, { recursive: true });
  writeFileSync(join(wsDir, "server.mjs"), `
    import { createServer } from "node:http";
    import { existsSync } from "node:fs";
    const base = process.argv[2] || "/";
    createServer((req, res) => {
      const path = decodeURIComponent(req.url.split("?")[0]);
      const file = path.slice(base.length);
      if (!path.startsWith(base) || (file && !existsSync(file.endsWith("/") ? file + "index.html" : file))) return void (res.writeHead(404), res.end("no"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>原型</title><body>" + req.url + "</body>");
    }).listen(0, "127.0.0.1", () => console.log("dev server under " + base));
  `);
  gitIn(wsDir, "init", "-q", "-b", "main");
  gitIn(wsDir, "-c", "user.name=t", "-c", "user.email=t@example.com", "add", "-A");
  gitIn(wsDir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "template");
  await createSpace(app, { id: "shop", name: "示例商城" });
  await createSpace(app, { id: "proto-ws", name: "原型工作区", kind: "repo", rootPath: wsDir });
  const command = process.platform === "win32" ? `"${node}" server.mjs %OMEM_PREVIEW_BASE%` : `"${node}" server.mjs "$OMEM_PREVIEW_BASE"`;
  await updateSpace(app, "proto-ws", { settings: { previewCommands: `原型: ${command}`, setupCommand: "none" } });
  setLintSpecForTests(() => null);
  setProtoWaitForTests(60_000);
  await loadPlugins(app, undefined, (m) => m.id === "uidesign");
  server = await startServer(app, { port: 0, quiet: true });
  await startWorker(app);
}, 60_000);
afterAll(async () => {
  stopWorker();
  await releaseAll();
  setLintSpecForTests(null);
  setProtoWaitForTests(null);
  await server?.close();
});

describe("独立页面", () => {
  it("设置要指向仓库空间，参数名要合法；没设时说清怎么设", async () => {
    await expect(() => updateSpace(app, "shop", { settings: { uidesign: { playground: { space: "proto-ws", stateParam: "状 态" } } } })).rejects.toThrow(/参数名/);
    await expect(startProto(app, { userId: "owner", repoSpace: "shop", title: "示意", carrier: "page" })).rejects.toThrow(/uidesign\.playground/);
    await createSpace(app, { id: "empty-ws", name: "没有预览命令的工作区", kind: "repo", rootPath: wsDir });
    await updateSpace(app, "shop", { settings: { uidesign: { playground: "empty-ws" } } });
    await expect(startProto(app, { userId: "owner", repoSpace: "shop", title: "示意", carrier: "page" })).rejects.toThrow(/预览命令/);
    await updateSpace(app, "shop", { settings: { uidesign: { playground: { space: "proto-ws", command: "原型", stateParam: "state" } } } });
  });

  it("发起 → 越界不收 → 交一版（状态按地址参数拼）→ 确认；不能直接转正", async () => {
    const conv = await createThread(app, { spaceId: "shop", channel: "web", userId: "owner" });
    const page = `<!doctype html><script>const s = new URLSearchParams(location.search).get("state") ?? "list";</script>`;
    const scenes = [{ name: "list", title: "有数据", path: "/protos/{proto}/" }, { name: "empty", title: "空", path: "/protos/{proto}/" }];
    const steps = script([
      { write: "protos/other/index.html", text: "别的原型" },
      { call: "uidesign_proto_snapshot", args: { note: "会员成长分列表", scenes } },
      { remove: "protos/other/index.html" },
      { write: "protos/{proto}/index.html", text: page },
      { call: "uidesign_proto_snapshot", args: { note: "会员成长分列表：有数据和空两个状态，数据写死", scenes } },
      { call: "uidesign_proto_handoff", args: { done: "会员成长分列表和空态" } },
    ]);
    // No repoProto on the workspace: a standalone page does not need one.
    const { proto, runId } = await startProto(app, { userId: "owner", repoSpace: "shop", title: "会员成长分列表", brief: `一个新页面，列出会员的成长分记录。${steps}`, conversationId: conv.id, carrier: "page" });
    expect(proto).toMatchObject({ carrier: "page", spaceId: "shop", repoSpaceId: "proto-ws", branch: `proto/${proto.id}` });
    const done = await waitForRun(app, runId);
    expect(done.status, String(done.error ?? "")).toBe("done");
    const said = JSON.parse(String(done.output.answer)) as { results: { isError: boolean; text: string }[] };
    expect(said.results[0].isError).toBe(true);
    expect(said.results[0].text).toContain("protos/other/index.html");
    expect(said.results[0].text).toContain(`protos/${proto.id}/**`);
    expect(said.results[1].isError, said.results[1].text).toBe(false);
    const p = await getProto(app, proto.id);
    expect(said.results[2]).toMatchObject({ isError: false });
    expect(p).toMatchObject({ status: "review", version: 1, handoff: { version: 1, done: "会员成长分列表和空态" } });
    expect(readFileSync(promptLog, "utf8")).toContain("最后一版存下后、确认前");
    const [v1] = await protoVersions(app, proto.id);
    expect(v1.files).toEqual([`protos/${proto.id}/index.html`]);
    expect(v1.checks.scenes).toMatchObject({ total: 2, opened: 2, failed: 0 });
    expect(v1.scenes.map((s) => s.url)).toEqual([
      `http://localhost:${app.config.preview!.port}/pv/${p.previewId}/protos/${proto.id}/?state=list`,
      `http://localhost:${app.config.preview!.port}/pv/${p.previewId}/protos/${proto.id}/?state=empty`,
    ]);
    expect(gitIn(wsDir, "show", "--name-only", "--format=", v1.commit)).toBe(`protos/${proto.id}/index.html`);
    // The task said where the page goes and that its data is written in.
    expect((await threadMessages(app, conv.id, { limit: 20 })).map((m) => m.text).join("\n")).toContain("原型「会员成长分列表」第 1 版");
    const card = await getAsk(app, v1.askIds[0]);
    await answerAsk(app, card.id, { choice: 0, by: "owner" });
    await vi.waitFor(async () => expect(await getProto(app, proto.id)).toMatchObject({ status: "confirmed", confirmedVersion: 1, stage: "confirmed" }));
    // A standalone page is not in the business repository: it is not promoted by this tool.
    await expect(promoteProto(app, { userId: "owner", id: proto.id })).rejects.toThrow(/独立页面/);
  }, 180_000);
});
