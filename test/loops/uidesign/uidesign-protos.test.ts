import { seqMap } from "../../../src/core/seq.ts";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import "../../../src/kernel/agent/jobs.ts";
import { answerAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { previewRoute } from "../../../src/kernel/preview/previews.ts";
import { createRun, startWorker, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { setSandboxSupportForTests } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { run } from "../../../src/core/db.ts";
import { createSpace, getSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { itemEvents, upsertItem } from "../../../src/context/items/store.ts";
import { loadPlugins } from "../../../src/kernel/modules/plugins/registry.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { setLintSpecForTests } from "../../../src/loops/uidesign/lint.ts";
import { briefArgs, getBrief, listBriefs, submitBrief } from "../../../src/loops/uidesign/briefs.ts";
import { confirmProto, continueProto, dropProto, getProto, listProtos, protoVersions, setProtoWaitForTests, setSceneCapture, startProto, versionOptions } from "../../../src/loops/uidesign/protos/index.ts";
import { registerUiDesignProtoRoutes } from "../../../src/loops/uidesign/http/protos.ts";
import { inProtoPaths, sceneAddress } from "../../../src/loops/uidesign/protos/repo-proto.ts";
import type { Spec } from "../../../src/loops/uidesign/types.ts";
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
const saidBy = async (runId: string) => {
  const done = await waitForRun(app, runId);
  expect(done.status, String(done.error ?? "")).toBe("done");
  return JSON.parse(String(done.output.answer)) as { session: string; resumed: boolean; results: { tool: string; isError: boolean; text: string }[] };
};

const app = await testApp();
const promptLog = join(app.home, "prototype-prompts.jsonl");
let server: Awaited<ReturnType<typeof startServer>>;
let repoDir = "";
const captured: string[] = [];
const node = process.execPath;
const lintSpec = JSON.parse(readFileSync(join(import.meta.dirname, "../../fixtures", "uidesign", "lint-spec.json"), "utf8")) as Spec;

beforeAll(async () => {
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "uidesign-proto", FAKE_PROMPT_LOG: promptLog } })];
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
  await createSpace(app, { id: "shop", name: "示例商城" });
  await createSpace(app, { id: "shop-web", name: "示例商城前端", kind: "repo", rootPath: repoDir, parentId: "shop" });
  const command = process.platform === "win32" ? `"${node}" server.mjs %OMEM_PREVIEW_BASE%` : `"${node}" server.mjs "$OMEM_PREVIEW_BASE"`;
  await updateSpace(app, "shop-web", { settings: { previewCommands: `原型: ${command}`, setupCommand: "none", uidesign: { repoProto: {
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
  await startWorker(app);
}, 60_000);
afterAll(async () => {
  stopWorker();
  await releaseAll();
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
    await expect(async () => updateSpace(app, "shop-web", { settings: { ...await readSettings(), uidesign: { repoProto: { command: "原型", sceneParam: "__mock=x", paths: ["src/**"] } } } })).rejects.toThrow(/\{scene\}/);
    await expect(async () => updateSpace(app, "shop-web", { settings: { ...await readSettings(), uidesign: { repoProto: { command: "原型", paths: ["../x"] } } } })).rejects.toThrow(/相对路径/);
    await createSpace(app, { id: "bare-web", name: "没有约定的仓库", kind: "repo", rootPath: repoDir });
    await expect(startProto(app, { userId: "owner", repoSpace: "bare-web", title: "试一下" })).rejects.toThrow(/uidesign\.repoProto/);
    await updateSpace(app, "bare-web", { settings: { uidesign: { repoProto: { command: "带 Mock" } } } });
    await expect(startProto(app, { userId: "owner", repoSpace: "bare-web", title: "试一下" })).rejects.toThrow(/预览命令里没有这一条[\s\S]*缺 paths/);
  });
});

const readSettings = async () => (await getSpace(app, "shop-web")).settings;

describe("仓库里的原型", () => {
  it("发起 → 越界被拒 → 第一版（检查没过）→ 接着改 → 第二版 → 确认 → 交付包 → 放弃", async () => {
    const conv = await createThread(app, { spaceId: "shop", channel: "web", userId: "owner" });
    const item = await upsertItem(app, undefined, { spaceId: "shop", title: "退款详情页加撤回入口" }, "user");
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
    let p = await getProto(app, proto.id);
    expect(p).toMatchObject({ status: "review", version: 1, holderRunId: runId });
    const [first1] = await protoVersions(app, proto.id);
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
    expect((await threadMessages(app, conv.id, { limit: 20 })).map((m) => m.text).join("\n")).toContain("原型「退款撤回弹窗」第 1 版**（有没过的检查）");
    const [card1] = await seqMap(first1.askIds, (id) => getAsk(app, id));
    expect(card1).toMatchObject({ userId: "owner", status: "pending", options: [{ label: "确认这一版" }] });

    // Someone may not continue while it works, then the same session goes on, workspace and preview kept.
    const session = p.sessionId;
    const second = script([
      { write: "src/refund/withdraw.css", text: ".withdraw {\n  color: #1677ff;\n}\n" },
      { call: "uidesign_proto_snapshot", args: { note: "撤回按钮改用主色；去掉了没用的场景", scenes: v1.slice(0, 2) } },
      { call: "uidesign_proto_handoff", args: { done: "撤回按钮、确认弹窗、撤回失败提示", not_done: "无权限时的样子", apis: [{ method: "post", path: "/api/refund/withdraw", request: "{ refundId }", response: "{ ok: true }" }], deviations: ["失败提示用 Alert 不用 Toast：停留时间要更长"] } },
    ]);
    const next = await continueProto(app, "owner", proto.id, `撤回按钮改用主色 ${second}`);
    await expect(() => continueProto(app, "owner", proto.id, "再改一下")).rejects.toThrow(/还在做上一个要求/);
    const said2 = await saidBy(next.runId);
    expect(said2.resumed).toBe(true);
    expect(said2.session).toBe(session);
    expect(readFileSync(promptLog, "utf8")).toContain("最后一版存下后、确认前");
    expect(next.proto.runId).toBe(next.runId);
    expect(said2.results.map((r) => r.isError)).toEqual([false, false]);
    p = await getProto(app, proto.id);
    expect(p).toMatchObject({ status: "review", version: 2, holderRunId: runId, handoff: { version: 2, deviations: ["失败提示用 Alert 不用 Toast：停留时间要更长"] } });
    const v2 = (await protoVersions(app, proto.id))[1];
    expect(v2.failing).toBe(false);
    expect(v2.checks.lint).toMatchObject({ errors: 0 });
    expect((await getAsk(app, card1.id)).status).toBe("cancelled");
    expect((await previewRoute(app, p.previewId!)).state).toBe("running");

    // Only the card's person confirms it; then the package goes onto the item.
    const card2 = await getAsk(app, v2.askIds[0]);
    await expect(answerAsk(app, card2.id, { choice: 0, by: "lin-nobody" })).rejects.toThrow(/收到这张卡片的人/);
    await answerAsk(app, card2.id, { choice: 0, by: "owner" });
    await vi.waitFor(async () => expect(await getProto(app, proto.id)).toMatchObject({ status: "confirmed", confirmedVersion: 2 }));
    expect((await protoVersions(app, proto.id))[1]).toMatchObject({ confirmedBy: "owner" });
    const note = (await itemEvents(app, item.id)).map((e) => e.text).join("\n");
    expect(note).toContain("原型「退款撤回弹窗」第 2 版由本人确认");
    expect(note).toContain("## 原型假设的接口");
    expect(note).toContain("POST /api/refund/withdraw");
    expect(note).toContain("## 和原始需求不一致的决定");
    expect(note).toContain("- src/refund/withdraw.css");
    expect((await threadMessages(app, conv.id, { limit: 20 })).map((m) => m.text).join("\n")).toContain("第 2 版已由本人确认");

    // Anyone who reads the space sees its progress; the list too.
    const ctx: ToolContext = { app, userId: "owner", actor: "user", runId: null, spaceId: "shop", spaces: null, tools: null };
    const status = (await callTool(ctx, "uidesign_proto_status", { proto: proto.id })).text;
    expect(status).toContain("第 2 版已确认");
    expect(status).toContain("审核中可撤回");
    expect((await listProtos(app, "owner", { spaceId: "shop" })).map((x) => x.id)).toContain(proto.id);
    expect((await callTool(ctx, "uidesign_proto_comments", { proto: proto.id })).text).toContain("的批注：0 条");

    // Given up: the workspace goes back to the pool, the preview stops.
    const slot = (await waitForRun(app, runId)).output.worktrees as { path: string; slot?: string }[];
    await dropProto(app, "owner", proto.id, "改走 Figma");
    expect((await getProto(app, proto.id)).status).toBe("dropped");
    expect(existsSync(slot[0].path)).toBe(false);
    expect((await previewRoute(app, p.previewId!)).state).not.toBe("running");
    await expect(Promise.resolve().then(() => continueProto(app, "owner", proto.id, "再改"))).rejects.toThrow(/放弃/);
  }, 240_000);
});

describe("几种做法并排做", () => {
  it("简报带 prototype_in → 一版里按做法分场景、不发确认卡 → 简报的卡片换成带链接和截图的 → 选定后收敛成一种 → 那一版才确认", async () => {
    // The round the design assistant hands its brief in from (no conversation: what comes back is a notice).
    const round = await createRun(app, { kind: "agent", spaceId: "shop", userId: "owner", title: "设计助理的一轮", input: { task: "看一下这个界面问题" } });
    await waitForRun(app, round.id);
    const drawer = { name: "drawer-pending", value: "pending", title: "审核中", path: "/refund/1?variant=drawer", option: "抽屉" };
    const modal = { name: "modal-pending", value: "pending", title: "审核中", path: "/refund/1?variant=modal", option: "弹窗" };
    const first = script([
      { write: "src/refund/confirm.css", text: ".confirm {\n  color: #1677ff;\n}\n" },
      { call: "uidesign_proto_snapshot", args: { note: "两种做法", scenes: [{ ...drawer, option: "侧栏" }, modal] } },
      { call: "uidesign_proto_snapshot", args: { note: "两种做法", scenes: [drawer, { name: "plain", path: "/refund/1" }] } },
      { call: "uidesign_proto_snapshot", args: { note: "抽屉和弹窗各做了审核中这一个状态", scenes: [drawer, modal] } },
    ]);
    const said0 = await submitBrief({ app, runId: round.id, requester: "owner", designer: "owner", spaceId: "shop", protoRepo: "shop-web" }, briefArgs.parse({
      title: "撤回前的确认用抽屉还是弹窗", askedBy: "小王", background: `退款详情页，撤回前要用户确认一次。${first}`, flow: "点撤回 → 确认 → 回到详情页", states: ["审核中"],
      covered: "choice", decide: "确认这一步用抽屉还是弹窗", options: [{ label: "抽屉", note: "不挡住详情，能对照着看" }, { label: "弹窗", note: "和别处的二次确认一致" }], prototype_in: "shop-web",
    }));
    expect(said0).toContain("几种做法的原型已经发起");
    const brief = (await listBriefs(app, "owner", { spaceId: "shop" })).find((b) => b.title === "撤回前的确认用抽屉还是弹窗")!;
    const card0 = brief.askId!;
    const proto = (await listProtos(app, "owner", { spaceId: "shop" })).find((x) => x.briefId === brief.id)!;
    expect(proto).toMatchObject({ designer: "owner", conversationId: null, status: "drafting" });
    expect(proto.request).toContain("## 并排做出这几种做法");
    expect(proto.request).toContain("1. **抽屉**：不挡住详情，能对照着看");
    const said = await saidBy(proto.runId!);
    // A way the brief does not offer, and a scene that names none: refused.
    expect(said.results[0]).toMatchObject({ isError: true });
    expect(said.results[0].text).toContain("对不上：侧栏");
    expect(said.results[1]).toMatchObject({ isError: true });
    expect(said.results[1].text).toContain("每个场景都要写 option");
    expect(said.results[2]).toMatchObject({ isError: false });
    expect(said.results[2].text).toContain("并排放着 2 种做法（抽屉、弹窗）");
    // The version: both ways share the mock scene (value), each with its own address; nobody is asked to confirm it.
    const p = await getProto(app, proto.id);
    const [v1] = await protoVersions(app, proto.id);
    expect(versionOptions(v1)).toEqual(["抽屉", "弹窗"]);
    expect(v1.askIds).toEqual([]);
    expect(v1.scenes[0]).toMatchObject({ name: "drawer-pending", value: "pending", option: "抽屉", opened: true });
    expect(v1.scenes[0].url).toBe(`http://localhost:${app.config.preview!.port}/pv/${p.previewId}/refund/1?variant=drawer&__mock=preset:pending`);
    await expect(confirmProto(app, "owner", proto.id)).rejects.toThrow(/并排放着 2 种做法/);
    // The designer's card is replaced by one that carries each way's link and screenshot.
    const b1 = await getBrief(app, brief.id);
    expect(b1.options[0]).toMatchObject({ label: "抽屉", proto: v1.scenes[0].url });
    expect(b1.options[1].proto).toContain("variant=modal");
    expect(b1.options[0].image).toMatch(/^\/api\/artifacts\//);
    expect(b1.askId).not.toBe(card0);
    expect((await getAsk(app, card0)).status).toBe("cancelled");
    const card1 = await getAsk(app, b1.askId!);
    expect(card1).toMatchObject({ userId: "owner", status: "pending", options: [{ label: "抽屉" }, { label: "弹窗" }] });
    expect(card1.question).toContain("已经做成原型");

    // The designer picks (in words here, which carry the next script): the same prototyper narrows it to that way.
    const second = script([
      { write: "src/refund/confirm.css", text: ".confirm {\n  color: #1677ff;\n  padding: 16px;\n}\n" },
      { call: "uidesign_proto_snapshot", args: { note: "只留抽屉，补了撤回失败", scenes: [{ name: "pending", path: "/refund/1" }, { name: "failed", path: "/refund/1" }] } },
    ]);
    await answerAsk(app, card1.id, { text: `抽屉 ${second}`, by: "owner" });
    expect(await getBrief(app, brief.id)).toMatchObject({ status: "decided" });
    await vi.waitFor(async () => expect((await getProto(app, proto.id)).runId).not.toBe(proto.runId));
    const said2 = await saidBy((await getProto(app, proto.id)).runId!);
    expect(said2.resumed).toBe(true);
    expect(said2.results[0]).toMatchObject({ isError: false });
    const v2 = (await protoVersions(app, proto.id))[1];
    expect(versionOptions(v2)).toEqual([]);
    expect(v2.askIds.length).toBe(1);
    expect(await getAsk(app, v2.askIds[0])).toMatchObject({ userId: "owner", status: "pending", options: [{ label: "确认这一版" }] });
    await dropProto(app, "owner", proto.id, "测试结束");
  }, 240_000);

  it("不经简报：发起时给 options，只给一种或重名被拒", async () => {
    await expect(startProto(app, { userId: "owner", repoSpace: "shop-web", title: "试一下", options: [{ label: "抽屉" }] })).rejects.toThrow(/两到四种/);
    await expect(startProto(app, { userId: "owner", repoSpace: "shop-web", title: "试一下", options: [{ label: "抽屉" }, { label: "抽屉" }] })).rejects.toThrow(/不能重复/);
  });
});

describe("成员发起", () => {
  it("没有“发起原型”被拒；有了但这台机器不能放进沙箱被拒；运行时没进沙箱也被拒", async () => {
    await createUser(app, { id: "lin", name: "小林" });
    await addMember(app, "shop", "lin", "editor");
    await expect(startProto(app, { userId: "lin", repoSpace: "shop-web", title: "小林的原型" })).rejects.toThrow(/uidesign\.proto/);
    const at = new Date().toISOString();
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at) values(?,?,?,?,?,?,?,?)", "lin", "uidesign.proto", "space", "shop-web", "allow", at, "owner", at);
    setSandboxSupportForTests({ ok: false, reason: "测试机没有沙箱" });
    await expect(startProto(app, { userId: "lin", repoSpace: "shop-web", title: "小林的原型" })).rejects.toThrow(/沙箱/);
    // The machine could, but this run would not be in one: it stops before the agent touches anything.
    setSandboxSupportForTests({ ok: true });
    const { proto, runId } = await startProto(app, { userId: "lin", repoSpace: "shop-web", title: "小林的原型", brief: script([{ write: "src/lin.css", text: "a{}" }]) });
    const done = await waitForRun(app, runId);
    expect(done.status).toBe("failed");
    expect(String(done.error)).toContain("没进沙箱");
    expect((await getProto(app, proto.id)).version).toBe(0);
    const [wt] = done.output.worktrees as { path: string }[];
    expect(existsSync(join(wt.path, "src", "lin.css"))).toBe(false);
    setSandboxSupportForTests(undefined);

    // Over HTTP: only the spaces one may read; confirming and dropping by who started it.
    await createUser(app, { id: "wang", name: "小王" });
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
