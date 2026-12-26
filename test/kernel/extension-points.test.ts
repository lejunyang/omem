// The core paths that walk an extension point (docs/v2/restructure/modules.md §3.4): with the module
// that registers a handler on, the handler is called; with it off, the path goes on as if there were no
// module. A stand-in module replaces the repository's list, so the paths are seen apart from the design module.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = {
  turn: vi.fn(async () => ({ took: true })),
  holds: vi.fn(() => true),
  owns: vi.fn(async () => true),
  take: vi.fn(async () => true),
  probe: vi.fn(async () => ({ id: "probe_1", space: "personal" })),
  fact: vi.fn(() => true),
  normalize: vi.fn((next: unknown) => ({ ...(next as object), clean: true })),
  start: vi.fn(async (worktrees: unknown[]) => ({ trees: worktrees.length })),
  after: vi.fn(async (): Promise<{ status: string; retry: string } | { status: string; stop: string } | null> => null),
};

import { workspaceIdle } from "../../src/loops/coding/branch/code-branch.ts";
import { queueCodeWork } from "../../src/loops/coding/code-delegate.ts";
import { reviewMetrics } from "../../src/loops/coding/code.ts";
import "../../src/kernel/agent/jobs.ts";
import { REVIEW_FIELDS, REVIEW_FIELD_HELP, matchesReview, reviewCondition, type ReviewMetrics } from "../../src/loops/coding/review/review.ts";
import { __testHandlers, createRun, getRun, startWorker, stopWorker, waitForRun } from "../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../src/kernel/agent/session/sessions.ts";
import { callTool } from "../../src/agents/tools.ts";
import { setupLarkBot } from "../../src/adapters/channels/lark/bot/lark-bot.ts";
import { setLarkBotClient } from "../../src/adapters/channels/lark/messages/lark-send.ts";
import type { App } from "../../src/core/app.ts";
import { agentProfileSchema } from "../../src/core/config.ts";
import { run } from "../../src/core/db.ts";
import { createSpace, getSpace, updateSpace } from "../../src/core/spaces.ts";
import { ASSIGNED_SWEEP_RULE } from "../../src/context/items/members/assigned-sweep.ts";
import { setModulesForTests, syncModules } from "../../src/kernel/modules/host.ts";
import type { ModuleManifest } from "../../src/kernel/modules/manifest.ts";
import { wikiModule } from "../../src/context/wiki/module.ts";
import { itemsModule } from "../../src/context/items/module.ts";
import { flowsModule } from "../../src/loops/flows/module.ts";
import { codingModule } from "../../src/loops/coding/module.ts";
import { pluginContext, type PluginEnv } from "../../src/kernel/modules/plugins/catalog/blocks.ts";
import { forgetPlugin, loadPlugins, trustPlugin, untrustPlugin } from "../../src/kernel/modules/plugins/registry.ts";
import { startServer } from "../../src/app/http/server.ts";
import { testApp } from "../helpers.ts";

// The stand-in for the repository's modules. The list is loaded before a test file runs (opening a
// database migrates the modules), so it is replaced here, not mocked.
const hooked: ModuleManifest = {
  id: "hooked",
  label: "测试模块",
  spaceSettings: { normalize: h.normalize },
  extends: {
    agentTurns: [{ inputKey: "hookedTurn", run: h.turn }],
    workspaceHolders: [h.holds],
    replyClaims: [{ owns: h.owns, take: h.take }],
    pluginProbe: [h.probe],
    codeTurnGuards: [{ inputKey: "hookedFix", start: h.start, after: h.after }],
    reviewFacts: [{ key: "change.hooked", label: "测试事实", help: "测试模块算的事实。", compute: h.fact }],
  },
};
// The common role text names the Wiki's run kinds (`when: !distill-scout`), the assistant's and the item role's
// name the items module's (`when: item-deadline-check`, `when: item-settle`), and a scene word must be some
// module's run kind. The common role also names flow-stage; these three modules supply only run kinds.
// These fixture rounds also exercise the real coding module, which owns both their handlers and roles.
const runKindsOf = (m: ModuleManifest): ModuleManifest => ({ id: m.id, label: m.label, adopts: { runKinds: m.adopts?.runKinds }, runKinds: m.runKinds });
setModulesForTests([runKindsOf(wikiModule), runKindsOf(itemsModule), runKindsOf(flowsModule), codingModule, hooked]);
afterAll(() => {
  setModulesForTests(null);
  syncModules({});
});

const off = () => syncModules({ modules: { disabled: ["hooked"] } });
let app: App;

beforeEach(async () => {
  app = await testApp();
  syncModules({});
  for (const fn of Object.values(h)) fn.mockClear();
});
afterEach(() => {
  syncModules({});
  setLarkBotClient("main", null);
});

describe("agentTurns：agent 运行按 input 的标记分给模块", () => {
  // An assistant turn of the assigned-items sweep whose rule is not on ends at once, without an agent.
  const ctx = () => ({
    app,
    run: { id: "run_hooked", kind: "agent", input: { hookedTurn: true, spec: "assistant", task: "看看", rule: { id: ASSIGNED_SWEEP_RULE, name: "扫一遍" } }, output: {} },
    signal: new AbortController().signal,
    event: () => {},
    output: () => {},
  }) as never;

  it("开着：交给模块的处理函数，结果原样返回", async () => {
    const c = ctx();
    expect(await __testHandlers.get("agent")!(c)).toEqual({ took: true });
    expect(h.turn).toHaveBeenCalledWith(c);
  });

  it("关着：照普通助手轮走", async () => {
    await run(app.db, "delete from rules where id = ?", ASSIGNED_SWEEP_RULE);
    off();
    expect(await __testHandlers.get("agent")!(ctx())).toEqual({ quiet: true });
    expect(h.turn).not.toHaveBeenCalled();
  });
});

describe("reviewFacts：评审事实", () => {
  const cond = { field: "change.hooked", op: "is", value: true } as const;

  it("开着：reviewMetrics 带上模块算的值，评审设置列出它", async () => {
    const m = await reviewMetrics([], [], "改一下", app);
    expect(m["change.hooked"]).toBe(true);
    expect(h.fact).toHaveBeenCalledWith(app, []);
    expect(Object.keys(REVIEW_FIELDS).slice(-2)).toEqual(["change.hooked", "task.text"]);
    expect(REVIEW_FIELD_HELP["change.hooked"]).toBe("测试模块算的事实。");
    expect(matchesReview(reviewCondition.parse(cond), m)).toBe(true);
  });

  it("关着：没有这个值、设置里不列，写着它的条件照样能读，只是不成立", async () => {
    off();
    const m = await reviewMetrics([], [], "改一下", app);
    expect("change.hooked" in m).toBe(false);
    expect(h.fact).not.toHaveBeenCalled();
    expect(REVIEW_FIELDS["change.hooked"]).toBeUndefined();
    expect(Object.keys(REVIEW_FIELDS)).toContain("change.lines");
    expect(matchesReview(reviewCondition.parse(cond), m as ReviewMetrics)).toBe(false);
  });

  it("关了再开：设置里重新列出，值重新算上", async () => {
    const fields = Object.keys(REVIEW_FIELDS);
    off();
    expect(REVIEW_FIELDS["change.hooked"]).toBeUndefined();
    syncModules({});
    expect(Object.keys(REVIEW_FIELDS)).toEqual(fields);
    expect(REVIEW_FIELD_HELP["change.hooked"]).toBe("测试模块算的事实。");
    const m = await reviewMetrics([], [], "改一下", app);
    expect(m["change.hooked"]).toBe(true);
    expect(h.fact).toHaveBeenCalledTimes(1);
    expect(matchesReview(reviewCondition.parse(cond), m)).toBe(true);
  });
});

describe("workspaceHolders：模块占着的工作区不回收", () => {
  it("开着：问模块，它占着就不算空闲", async () => {
    expect(await workspaceIdle(app)("run_gone")).toBe(false);
    expect(h.holds).toHaveBeenCalledWith(app, "run_gone");
  });

  it("关着：按普通规则判断", async () => {
    off();
    expect(await workspaceIdle(app)("run_gone")).toBe(true);
    expect(h.holds).not.toHaveBeenCalled();
  });
});

describe("pluginProbe：插件的 saveProbe", () => {
  const env: PluginEnv = { id: "pagetool", title: "页面工具", def: () => undefined, settings: () => ({}), sessionFor: () => null };
  const call = { userId: "owner", spaceId: "personal", runId: null, actor: "agent" as const };

  it("开着：给 saveProbe，交给模块存", async () => {
    const probe = { source: "figma" as const, url: "figma://K1/1:2", viewport: [390, 800] as [number, number], dpr: 1, at: "2026-12-12T00:00:00Z", root: { id: "1", sel: "1:2", tag: "frame", box: [0, 0, 390, 800] as [number, number, number, number], style: {}, children: [] } };
    expect(await (await pluginContext(app, env, call)).saveProbe!(probe)).toEqual({ id: "probe_1", space: "personal" });
    expect(h.probe).toHaveBeenCalledWith(app, { runId: null, spaceId: "personal" }, probe);
  });

  it("关着：插件上下文里没有 saveProbe", async () => {
    off();
    expect((await pluginContext(app, env, call)).saveProbe).toBeUndefined();
  });

  // A data plugin run in its own process (sandbox.ts): its ctx always has saveProbe, which asks the host back.
  const probe = { source: "figma", url: "figma://K1/1:2", viewport: [390, 800], dpr: 1, at: "2026-12-12T00:00:00Z", root: { id: "1", sel: "1:2", tag: "frame", box: [0, 0, 390, 800], style: {}, children: [] } };
  const inSandbox = async (test: () => Promise<void>) => {
    const dir = join(app.home, "plugins", "probesb");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plugin.yaml"), "id: probesb\nname: 快照示例\n");
    writeFileSync(join(dir, "server.mjs"), `export default (api) => api.tool({ name: "probesb_save", description: "存页面快照", schema: api.z.object({ probe: api.z.any() }), handler: async (ctx, input) => JSON.stringify(await ctx.saveProbe(input.probe)) });`);
    await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
    try {
      expect((await trustPlugin(app, "probesb")).runMode).toBe("isolated");
      await test();
    } finally {
      await untrustPlugin(app, "probesb");
      forgetPlugin("probesb");
    }
  };
  const save = () => callTool({ app, userId: "owner", actor: "agent", runId: null, spaceId: "personal", spaces: null, tools: null }, "probesb_save", { probe });

  it("沙箱里开着：快照原样交给模块，结果原样回给插件", () => inSandbox(async () => {
    const out = await save();
    expect(out.isError, out.text).toBe(false);
    expect(JSON.parse(out.text)).toEqual({ id: "probe_1", space: "personal" });
    expect(h.probe).toHaveBeenCalledWith(app, { runId: null, spaceId: "personal" }, probe);
  }), 60_000);

  it("沙箱里关着：报模块没有打开，不调处理者", () => inSandbox(async () => {
    off();
    const out = await save();
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/保存页面快照的模块.*没有打开/);
    expect(h.probe).not.toHaveBeenCalled();
  }), 60_000);
});

describe("spaceSettings：空间设置里模块的键", () => {
  it("开着：值变了交给模块清理后再存", async () => {
    await updateSpace(app, "personal", { settings: { ...(await getSpace(app, "personal")).settings, hooked: { a: 1 } } });
    expect((await getSpace(app, "personal")).settings.hooked).toEqual({ a: 1, clean: true });
    expect(h.normalize).toHaveBeenCalledWith({ a: 1 }, undefined);
    h.normalize.mockClear();
    await updateSpace(app, "personal", { settings: { ...(await getSpace(app, "personal")).settings, other: 1 } });
    expect(h.normalize).not.toHaveBeenCalled();
  });

  it("关着：值没变照存，变了 400", async () => {
    await updateSpace(app, "personal", { settings: { ...(await getSpace(app, "personal")).settings, hooked: { a: 1 } } });
    off();
    h.normalize.mockClear();
    await updateSpace(app, "personal", { settings: { ...(await getSpace(app, "personal")).settings, other: 2 } });
    expect((await getSpace(app, "personal")).settings).toMatchObject({ hooked: { a: 1, clean: true }, other: 2 });
    await expect(async () => updateSpace(app, "personal", { settings: { ...(await getSpace(app, "personal")).settings, hooked: { a: 2 } } })).rejects.toThrow("模块已关闭");
    expect((await getSpace(app, "personal")).settings.hooked).toEqual({ a: 1, clean: true });
    expect(h.normalize).not.toHaveBeenCalled();
  });
});

describe("replyClaims：飞书里回复某条消息", () => {
  /** A Feishu client that answers the bot's own info and takes everything else. */
  const fakeClient = () => {
    const make = (path: string): any => new Proxy(function () {}, {
      get: (_t, k) => (typeof k !== "string" || k === "then" ? undefined : make(path ? `${path}.${k}` : k)),
      apply: async (_t, _this, args) => (path === "request" && String(args[0]?.url).includes("/bot/v3/info") ? { bot: { open_id: "ou_bot", app_name: "小助手" } } : { code: 0, data: {} }),
    });
    return make("");
  };
  // A colleague who is not a user, in a private chat with the bot, replying under one of its messages.
  const reply = (id: string) => ({
    message: { message_id: id, chat_id: "oc_p2p", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "按钮改成蓝色" }), parent_id: "om_version", create_time: String(Date.now()) },
    sender: { sender_id: { open_id: "ou_colleague" }, sender_type: "user" },
  });

  it("开着：模块认领了就交给它，图片按需取", async () => {
    const bot = await setupLarkBot(app, "main", fakeClient());
    await bot.message(reply("om_r1"));
    await vi.waitFor(() => expect(h.take).toHaveBeenCalled());
    expect(h.owns).toHaveBeenCalledWith(app, { parentId: "om_version", rootId: undefined });
    const taken = (h.take.mock.calls[0] as unknown as [App, { messageId: string; parentId: string; userId: string | null; text: string; images(): Promise<unknown[]> }])[1];
    expect(taken).toMatchObject({ messageId: "om_r1", parentId: "om_version", userId: null });
    expect(taken.text).toContain("按钮改成蓝色");
    expect(await taken.images()).toEqual([]);
  });

  it("关着：不问模块，照普通消息处理", async () => {
    off();
    const bot = await setupLarkBot(app, "main", fakeClient());
    await bot.message(reply("om_r2"));
    await new Promise((r) => setTimeout(r, 200));
    expect(h.owns).not.toHaveBeenCalled();
    expect(h.take).not.toHaveBeenCalled();
  });
});

describe("codeTurnGuards：编码轮的守卫", () => {
  // The run worker is one per process and keeps the first app it was started with: one app for these rounds.
  let codeApp: App;
  let server: Awaited<ReturnType<typeof startServer>>;
  /** The coder's turns: the first, then one per turn sent back (test/fake-acp-agent.ts, FAKE_MODE=uidesign-fix). */
  const script = (...turns: unknown[][]) => `FIX_SCRIPT:${Buffer.from(JSON.stringify(turns)).toString("base64")}`;
  const turn = [{ write: "src/a.css", text: "a { color: var(--text); }\n" }];

  beforeAll(async () => {
    codeApp = await testApp();
    codeApp.config.agents.default = "fake";
    codeApp.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "uidesign-fix", FAKE_FIX_TAG: `${process.pid}-${Date.now()}-` } })];
    codeApp.config.notify.quietStart = 0;
    codeApp.config.notify.quietEnd = 0;
    codeApp.config.review = { ...codeApp.config.review, tiers: [{ id: "light", name: "轻", guide: "", when: null, checks: ["reviewer"], maxRounds: 1, lead: false, confirmPlan: false }] } as never;
    const repo = mkdtempSync(join(tmpdir(), "omem-guard-repo-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
    writeFileSync(join(repo, "README.md"), "示例商城\n");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    await createSpace(codeApp, { id: "shop-web", name: "示例商城前端", kind: "repo", rootPath: repo });
    await updateSpace(codeApp, "shop-web", { settings: { setupCommand: "none" } });
    // The coder reaches omem tools through the HTTP server.
    server = await startServer(codeApp, { port: 0, quiet: true });
    await startWorker(codeApp);
  }, 60_000);
  afterAll(async () => {
    stopWorker();
    await releaseAll();
    await server?.close();
  });

  /** One delegated round marked for the guard, coded by the fake ACP coder, the lightest review once. */
  const request = (n: number) => ({
    spaceId: "shop-web", title: `改撤回按钮的颜色 ${n}`,
    input: { task: `撤回按钮的颜色用 token。${script(turn, turn)}`, repos: ["shop-web"], taskMode: false, preCheck: false, design: "never", reviewTier: "light", hookedFix: true },
    userId: "owner",
  });
  const round = async (n: number) => waitForRun(codeApp, (await queueCodeWork(codeApp, request(n))).id);

  it("开着：每轮开始记、结束查，查出问题就在同一会话重做", async () => {
    h.after.mockResolvedValueOnce({ status: "越界了，回退重做", retry: "这一轮作废了，再来一次" });
    const done = await round(1);
    expect(done.status, String(done.error ?? "")).toBe("done");
    expect(h.start).toHaveBeenCalledTimes(1);
    expect((h.start.mock.calls[0] as unknown as [unknown[]])[0]).toHaveLength(1);
    expect(h.after).toHaveBeenCalledTimes(2);
    expect(h.after).toHaveBeenNthCalledWith(1, codeApp, done.id, { trees: 1 });
    expect(String(done.output.coderSummary)).toContain("回退后重做");
  }, 180_000);

  it("开着：守卫要停，这一轮带着它的话失败", async () => {
    h.after.mockResolvedValueOnce({ status: "又越界了", stop: "连续越界，交办停下" });
    const failed = await round(2);
    expect(failed.status).toBe("failed");
    expect(String(failed.error)).toContain("连续越界，交办停下");
    expect(h.after).toHaveBeenCalledTimes(1);
    expect((await getRun(codeApp, failed.id)).output.coderSummary).toBeUndefined();
  }, 180_000);

  it("只关扩展点所属模块：不记不查，普通编码轮仍能做完", async () => {
    off();
    const done = await round(3);
    expect(done.status, String(done.error ?? "")).toBe("done");
    expect(h.start).not.toHaveBeenCalled();
    expect(h.after).not.toHaveBeenCalled();
    expect(String(done.output.coderSummary)).not.toContain("回退后重做");
  }, 180_000);

  it("只关编码模块：拒绝新交办，并取消绕过入口留下的旧队列", async () => {
    syncModules({ modules: { disabled: ["coding"] } });
    expect(__testHandlers.has("code")).toBe(false);
    await expect(() => queueCodeWork(codeApp, request(4))).rejects.toThrow("模块 coding 已关闭");
    // Bypass the enqueue guard to model a row already persisted before the module was closed.
    const old = await createRun(codeApp, { kind: "code", ...request(4) });
    const stopped = await waitForRun(codeApp, old.id);
    expect(stopped).toMatchObject({ status: "cancelled", error: "模块 coding 已关闭" });
    expect(h.start).not.toHaveBeenCalled();
    expect(h.after).not.toHaveBeenCalled();
  }, 10_000);
});
