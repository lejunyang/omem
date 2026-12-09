import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import "../src/agents/jobs.ts";
import { answerAsk, getAsk, listAsks } from "../src/agents/asks.ts";
import { previewRoute } from "../src/agents/previews.ts";
import { startWorker, stopWorker, waitForRun } from "../src/agents/runs.ts";
import { setSandboxSupportForTests } from "../src/agents/sandbox.ts";
import { releaseAll } from "../src/agents/sessions.ts";
import { createThread, threadMessages } from "../src/agents/threads.ts";
import { callTool, type ToolContext } from "../src/agents/tools.ts";
import { agentProfileSchema } from "../src/core/config.ts";
import { run } from "../src/core/db.ts";
import { createSpace, getSpace, updateSpace } from "../src/core/spaces.ts";
import { addMember, createUser } from "../src/core/users.ts";
import { itemEvents, upsertItem } from "../src/items/store.ts";
import { loadPlugins } from "../src/plugins/registry.ts";
import { startServer } from "../src/server/http.ts";
import { setLintSpecForTests } from "../src/uidesign/lint.ts";
import { continueProto, dropProto, getProto, listProtos, protoVersions, setProtoWaitForTests, setSceneCapture, startProto } from "../src/uidesign/protos.ts";
import { registerUiDesignProtoRoutes } from "../src/uidesign/protos-http.ts";
import { inProtoPaths, sceneAddress } from "../src/uidesign/repo-proto.ts";
import type { Spec } from "../src/uidesign/types.ts";
import { testApp } from "./helpers.ts";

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
const saidBy = async (runId: string) => {
  const done = await waitForRun(app, runId);
  expect(done.status, String(done.error ?? "")).toBe("done");
  return JSON.parse(String(done.output.answer)) as { session: string; resumed: boolean; results: { tool: string; isError: boolean; text: string }[] };
};

const app = testApp();
let server: Awaited<ReturnType<typeof startServer>>;
let repoDir = "";
const captured: string[] = [];
const node = process.execPath;
const lintSpec = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "uidesign", "lint-spec.json"), "utf8")) as Spec;

beforeAll(async () => {
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "uidesign-proto" } })];
  app.config.notify.quietStart = 0;
  app.config.notify.quietEnd = 0;
  app.config.preview = { ...app.config.preview, port: await freePort() };
  // A business repository with its own dev server (serving under the base path it is given) and quick check.
  repoDir = mkdtempSync(join(tmpdir(), "omem-proto-repo-"));
  writeFileSync(join(repoDir, "server.mjs"), `
    import { createServer } from "node:http";
    const base = process.argv[2] || "/";
    createServer((req, res) => {
      const path = req.url.split("?")[0];
      if (!path.startsWith(base) || path.includes("missing")) return void (res.writeHead(404), res.end("no"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><title>退款</title><body>" + req.url + "</body>");
    }).listen(0, "127.0.0.1", () => console.log("dev server under " + base));
  `);
  writeFileSync(join(repoDir, "check.mjs"), `import { existsSync } from "node:fs"; process.exit(existsSync("src/broken.txt") ? 1 : 0);`);
  writeFileSync(join(repoDir, "README.md"), "示例商城\n");
  gitIn(repoDir, "init", "-q", "-b", "main");
  gitIn(repoDir, "-c", "user.name=t", "-c", "user.email=t@example.com", "add", "-A");
  gitIn(repoDir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
  createSpace(app, { id: "shop", name: "示例商城" });
  createSpace(app, { id: "shop-web", name: "示例商城前端", kind: "repo", rootPath: repoDir, parentId: "shop" });
  const command = process.platform === "win32" ? `"${node}" server.mjs %OMEM_PREVIEW_BASE%` : `"${node}" server.mjs "$OMEM_PREVIEW_BASE"`;
  updateSpace(app, "shop-web", { settings: { previewCommands: `原型: ${command}`, setupCommand: "none", uidesign: { repoProto: {
    command: "原型", sceneParam: "__mock=preset:{scene}", scenes: "mock/**", paths: ["src/**", "mock/**"], quickCheck: `"${node}" check.mjs`, skill: "shop-proto",
  } } } });
  setLintSpecForTests(() => lintSpec);
  setProtoWaitForTests(60_000);
  setSceneCapture(async (url) => {
    captured.push(url);
    return { shot: { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) } };
  });
  await loadPlugins(app, undefined, (m) => m.id === "uidesign");
  server = await startServer(app, { port: 0, quiet: true });
  startWorker(app);
}, 60_000);
afterAll(async () => {
  stopWorker();
  releaseAll();
  setLintSpecForTests(null);
  setSceneCapture(null);
  setProtoWaitForTests(null);
  setSandboxSupportForTests(undefined);
  await server?.close();
});

describe("原型约定", () => {
  it("目录和场景地址", () => {
    expect(inProtoPaths("src/pages/refund.vue", ["src/**"])).toBe(true);
    expect(inProtoPaths("mock/scenes/a.ts", ["mock"])).toBe(true);
    expect(inProtoPaths("package.json", ["src/**", "mock/**"])).toBe(false);
    expect(inProtoPaths("srcx/a.ts", ["src"])).toBe(false);
    expect(sceneAddress("/pv/pv1/", "/refund/1", "pending", "__mock=preset:{scene}")).toBe("/pv/pv1/refund/1?__mock=preset:pending");
    expect(sceneAddress("/", "/refund/1?tab=log", "失败", "__mock=preset:{scene}")).toBe(`/refund/1?tab=log&__mock=preset:${encodeURIComponent("失败")}`);
    expect(sceneAddress("/pv/pv1/", "refund", "a", "/scene/{scene}")).toBe("/pv/pv1/scene/a/refund");
  });

  it("保存时校验；没配约定的仓库发起时说清缺什么", async () => {
    expect(() => updateSpace(app, "shop-web", { settings: { ...readSettings(), uidesign: { repoProto: { command: "原型", sceneParam: "__mock=x", paths: ["src/**"] } } } })).toThrow(/\{scene\}/);
    expect(() => updateSpace(app, "shop-web", { settings: { ...readSettings(), uidesign: { repoProto: { command: "原型", paths: ["../x"] } } } })).toThrow(/相对路径/);
    createSpace(app, { id: "bare-web", name: "没有约定的仓库", kind: "repo", rootPath: repoDir });
    await expect(startProto(app, { userId: "owner", repoSpace: "bare-web", title: "试一下" })).rejects.toThrow(/uidesign\.repoProto/);
    updateSpace(app, "bare-web", { settings: { uidesign: { repoProto: { command: "带 Mock" } } } });
    await expect(startProto(app, { userId: "owner", repoSpace: "bare-web", title: "试一下" })).rejects.toThrow(/预览命令里没有这一条[\s\S]*缺 paths/);
  });
});

const readSettings = () => getSpace(app, "shop-web").settings;

describe("仓库里的原型", () => {
  it("发起 → 越界被拒 → 第一版（检查没过）→ 接着改 → 第二版 → 确认 → 交付包 → 放弃", async () => {
    const conv = createThread(app, { spaceId: "shop", channel: "web", userId: "owner" });
    const item = upsertItem(app, undefined, { spaceId: "shop", title: "退款详情页加撤回入口" }, "user");
    const v1 = [{ name: "pending", title: "审核中可撤回", path: "/refund/1" }, { name: "failed", title: "撤回失败", path: "/refund/1" }, { name: "gone", path: "/missing/1" }];
    const first = script([
      { write: "config/app.json", text: "{}" },
      { write: "src/refund/withdraw.css", text: ".withdraw {\n  color: red;\n}\n" },
      { write: "mock/scenes.json", text: JSON.stringify(["pending", "failed"]) },
      { call: "uidesign_proto_snapshot", args: { note: "加了撤回按钮和确认弹窗", scenes: v1 } },
      { remove: "config/app.json" },
      { call: "uidesign_proto_snapshot", args: { note: "加了撤回按钮和确认弹窗", scenes: v1 } },
    ]);
    const { proto, runId } = await startProto(app, { userId: "owner", repoSpace: "shop-web", title: "退款撤回弹窗", brief: `退款详情页加撤回入口和确认弹窗，三个状态。${first}`, itemId: item.id, conversationId: conv.id });
    expect(proto).toMatchObject({ status: "drafting", branch: `proto/${proto.id}`, spaceId: "shop", repoSpaceId: "shop-web", carrier: "repo" });
    const said = await saidBy(runId);
    // Out of its folders: refused, naming the file; nothing was kept.
    expect(said.results[0]).toMatchObject({ isError: true });
    expect(said.results[0].text).toContain("config/app.json");
    expect(said.results[0].text).toContain("不在原型可以改的目录里");
    // The version: committed on its branch, the checks as they came out.
    expect(said.results[1]).toMatchObject({ isError: false });
    expect(said.results[1].text).toContain("已存为第 1 版");
    expect(said.results[1].text).toContain("token-color");
    let p = getProto(app, proto.id);
    expect(p).toMatchObject({ status: "review", version: 1, holderRunId: runId });
    const [first1] = protoVersions(app, proto.id);
    expect(first1.failing).toBe(true);
    expect(first1.checks.quick).toMatchObject({ ok: true });
    expect(first1.checks.lint).toMatchObject({ errors: 1 });
    expect(first1.checks.scenes).toMatchObject({ total: 3, opened: 2, failed: 1 });
    expect(first1.scenes.find((s) => s.name === "gone")).toMatchObject({ opened: false, status: 404 });
    expect(first1.scenes[0].url).toBe(`http://localhost:${app.config.preview!.port}/pv/${p.previewId}/refund/1?__mock=preset:pending`);
    expect(first1.scenes[0].shot?.url).toMatch(/^\/api\/artifacts\//);
    expect(captured.some((u) => u.includes(`/pv/${p.previewId}/refund/1?__mock=preset:failed`))).toBe(true);
    expect(first1.files.sort()).toEqual(["mock/scenes.json", "src/refund/withdraw.css"]);
    expect(gitIn(repoDir, "rev-parse", `refs/heads/proto/${proto.id}`)).toBe(first1.commit);
    expect(gitIn(repoDir, "show", "--name-only", "--format=", first1.commit).split("\n").sort()).toEqual(["mock/scenes.json", "src/refund/withdraw.css"]);
    // Said in the conversation, with a card for whoever started it.
    expect(threadMessages(app, conv.id, { limit: 20 }).map((m) => m.text).join("\n")).toContain("原型「退款撤回弹窗」第 1 版**（有没过的检查）");
    const [card1] = first1.askIds.map((id) => getAsk(app, id));
    expect(card1).toMatchObject({ userId: "owner", status: "pending", options: [{ label: "确认这一版" }] });

    // Someone may not continue while it works, then the same session goes on, workspace and preview kept.
    const session = p.sessionId;
    const second = script([
      { write: "src/refund/withdraw.css", text: ".withdraw {\n  color: #1677ff;\n}\n" },
      { call: "uidesign_proto_snapshot", args: { note: "撤回按钮改用主色；去掉了没用的场景", scenes: v1.slice(0, 2) } },
      { call: "uidesign_proto_handoff", args: { done: "撤回按钮、确认弹窗、撤回失败提示", not_done: "无权限时的样子", apis: [{ method: "post", path: "/api/refund/withdraw", request: "{ refundId }", response: "{ ok: true }" }], deviations: ["失败提示用 Alert 不用 Toast：停留时间要更长"] } },
    ]);
    const next = continueProto(app, "owner", proto.id, `撤回按钮改用主色 ${second}`);
    expect(() => continueProto(app, "owner", proto.id, "再改一下")).toThrow(/还在做上一个要求/);
    const said2 = await saidBy(next.runId);
    expect(said2.resumed).toBe(true);
    expect(said2.session).toBe(session);
    expect(said2.results.map((r) => r.isError)).toEqual([false, false]);
    p = getProto(app, proto.id);
    expect(p).toMatchObject({ status: "review", version: 2, holderRunId: runId, handoff: { version: 2, deviations: ["失败提示用 Alert 不用 Toast：停留时间要更长"] } });
    const v2 = protoVersions(app, proto.id)[1];
    expect(v2.failing).toBe(false);
    expect(v2.checks.lint).toMatchObject({ errors: 0 });
    expect(getAsk(app, card1.id).status).toBe("cancelled");
    expect(previewRoute(app, p.previewId!).state).toBe("running");

    // Only the card's person confirms it; then the package goes onto the item.
    const card2 = getAsk(app, v2.askIds[0]);
    await expect(answerAsk(app, card2.id, { choice: 0, by: "lin-nobody" })).rejects.toThrow(/收到这张卡片的人/);
    await answerAsk(app, card2.id, { choice: 0, by: "owner" });
    await vi.waitFor(() => expect(getProto(app, proto.id)).toMatchObject({ status: "confirmed", confirmedVersion: 2 }));
    expect(protoVersions(app, proto.id)[1]).toMatchObject({ confirmedBy: "owner" });
    const note = itemEvents(app, item.id).map((e) => e.text).join("\n");
    expect(note).toContain("原型「退款撤回弹窗」第 2 版由本人确认");
    expect(note).toContain("## 原型假设的接口");
    expect(note).toContain("POST /api/refund/withdraw");
    expect(note).toContain("## 和原始需求不一致的决定");
    expect(note).toContain("- src/refund/withdraw.css");
    expect(threadMessages(app, conv.id, { limit: 20 }).map((m) => m.text).join("\n")).toContain("第 2 版已由本人确认");

    // Anyone who reads the space sees its progress; the list too.
    const ctx: ToolContext = { app, userId: "owner", actor: "user", runId: null, spaceId: "shop", spaces: null, tools: null };
    const status = (await callTool(ctx, "uidesign_proto_status", { proto: proto.id })).text;
    expect(status).toContain("第 2 版已确认");
    expect(status).toContain("审核中可撤回");
    expect(listProtos(app, "owner", { spaceId: "shop" }).map((x) => x.id)).toContain(proto.id);
    expect((await callTool(ctx, "uidesign_proto_comments", { proto: proto.id })).text).toContain("还没有批注功能");

    // Given up: the workspace goes back to the pool, the preview stops.
    const slot = (await waitForRun(app, runId)).output.worktrees as { path: string; slot?: string }[];
    await dropProto(app, "owner", proto.id, "改走 Figma");
    expect(getProto(app, proto.id).status).toBe("dropped");
    expect(existsSync(slot[0].path)).toBe(false);
    expect(previewRoute(app, p.previewId!).state).not.toBe("running");
    await expect(Promise.resolve().then(() => continueProto(app, "owner", proto.id, "再改"))).rejects.toThrow(/放弃/);
  }, 240_000);
});

describe("成员发起", () => {
  it("没有“发起原型”被拒；有了但这台机器不能放进沙箱被拒；运行时没进沙箱也被拒", async () => {
    createUser(app, { id: "lin", name: "小林" });
    addMember(app, "shop", "lin", "editor");
    await expect(startProto(app, { userId: "lin", repoSpace: "shop-web", title: "小林的原型" })).rejects.toThrow(/uidesign\.proto/);
    const at = new Date().toISOString();
    run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,?,?,?,?)", "lin", "uidesign.proto", "space", "shop-web", "allow", at, "owner", at);
    setSandboxSupportForTests({ ok: false, reason: "测试机没有沙箱" });
    await expect(startProto(app, { userId: "lin", repoSpace: "shop-web", title: "小林的原型" })).rejects.toThrow(/沙箱/);
    // The machine could, but this run would not be in one: it stops before the agent touches anything.
    setSandboxSupportForTests({ ok: true });
    const { proto, runId } = await startProto(app, { userId: "lin", repoSpace: "shop-web", title: "小林的原型", brief: script([{ write: "src/lin.css", text: "a{}" }]) });
    const done = await waitForRun(app, runId);
    expect(done.status).toBe("failed");
    expect(String(done.error)).toContain("没进沙箱");
    expect(getProto(app, proto.id).version).toBe(0);
    const [wt] = done.output.worktrees as { path: string }[];
    expect(existsSync(join(wt.path, "src", "lin.css"))).toBe(false);
    setSandboxSupportForTests(undefined);

    // Over HTTP: only the spaces one may read; confirming and dropping by who started it.
    createUser(app, { id: "wang", name: "小王" });
    const web = Fastify();
    registerUiDesignProtoRoutes(web, app, (req) => String(req.headers["x-user"]));
    const as = (user: string, method: "GET" | "POST", url: string, payload?: object) => web.inject({ method, url, headers: { "x-user": user }, ...(payload ? { payload } : {}) });
    expect((await as("lin", "GET", "/api/uidesign/protos?space=shop")).json().map((x: { id: string }) => x.id)).toContain(proto.id);
    expect((await as("wang", "GET", `/api/uidesign/protos/${proto.id}`)).statusCode).toBe(404);
    expect((await as("wang", "GET", "/api/uidesign/protos?space=shop")).statusCode).toBe(403);
    expect((await as("lin", "POST", `/api/uidesign/protos/${proto.id}/confirm`, {})).json().message ?? "").toContain("还没有交过版本");
    expect((await as("lin", "POST", `/api/uidesign/protos/${proto.id}/drop`, { reason: "先不做" })).json()).toMatchObject({ status: "dropped", versions: [] });
    await web.close();
  }, 120_000);
});
