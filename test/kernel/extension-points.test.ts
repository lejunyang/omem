// The core paths that walk an extension point (docs/v2/restructure/modules.md §3.4): with the module
// that registers a handler on, the handler is called; with it off, the path goes on as if there were no
// module. A stand-in module replaces the repository's list, so the paths are seen apart from the design module.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  turn: vi.fn(async () => ({ took: true })),
  holds: vi.fn(() => true),
  owns: vi.fn(async () => true),
  take: vi.fn(async () => true),
  probe: vi.fn(async () => ({ id: "probe_1", space: "personal" })),
  fact: vi.fn(() => true),
  normalize: vi.fn((next: unknown) => ({ ...(next as object), clean: true })),
}));

vi.mock("../../src/app/module-list.ts", () => ({
  moduleList: [{
    id: "hooked",
    label: "测试模块",
    spaceSettings: { normalize: h.normalize },
    extends: {
      agentTurns: [{ inputKey: "hookedTurn", run: h.turn }],
      workspaceHolders: [h.holds],
      replyClaims: [{ owns: h.owns, take: h.take }],
      pluginProbe: [h.probe],
      reviewFacts: [{ key: "change.hooked", label: "测试事实", help: "测试模块算的事实。", compute: h.fact }],
    },
  }],
}));

import { workspaceIdle } from "../../src/agents/code-branch.ts";
import { reviewMetrics } from "../../src/agents/code.ts";
import "../../src/agents/jobs.ts";
import { REVIEW_FIELDS, REVIEW_FIELD_HELP, matchesReview, reviewCondition, type ReviewMetrics } from "../../src/agents/review.ts";
import { __testHandlers } from "../../src/agents/runs.ts";
import { setupLarkBot } from "../../src/channels/lark-bot.ts";
import { setLarkBotClient } from "../../src/channels/lark-send.ts";
import type { App } from "../../src/core/app.ts";
import { run } from "../../src/core/db.ts";
import { getSpace, updateSpace } from "../../src/core/spaces.ts";
import { ASSIGNED_SWEEP_RULE } from "../../src/items/assigned-sweep.ts";
import { syncModules } from "../../src/kernel/modules/host.ts";
import { pluginContext, type PluginEnv } from "../../src/plugins/blocks.ts";
import { testApp } from "../helpers.ts";

const off = () => syncModules({ modules: { disabled: ["hooked"] } });
let app: App;

beforeEach(() => {
  app = testApp();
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
    run(app.db, "delete from rules where id = ?", ASSIGNED_SWEEP_RULE);
    off();
    expect(await __testHandlers.get("agent")!(ctx())).toEqual({ quiet: true });
    expect(h.turn).not.toHaveBeenCalled();
  });
});

describe("reviewFacts：评审事实", () => {
  const cond = { field: "change.hooked", op: "is", value: true } as const;

  it("开着：reviewMetrics 带上模块算的值，评审设置列出它", () => {
    const m = reviewMetrics([], [], "改一下", app);
    expect(m["change.hooked"]).toBe(true);
    expect(h.fact).toHaveBeenCalledWith(app, []);
    expect(Object.keys(REVIEW_FIELDS).slice(-2)).toEqual(["change.hooked", "task.text"]);
    expect(REVIEW_FIELD_HELP["change.hooked"]).toBe("测试模块算的事实。");
    expect(matchesReview(reviewCondition.parse(cond), m)).toBe(true);
  });

  it("关着：没有这个值、设置里不列，写着它的条件照样能读，只是不成立", () => {
    off();
    const m = reviewMetrics([], [], "改一下", app);
    expect("change.hooked" in m).toBe(false);
    expect(h.fact).not.toHaveBeenCalled();
    expect(REVIEW_FIELDS["change.hooked"]).toBeUndefined();
    expect(Object.keys(REVIEW_FIELDS)).toContain("change.lines");
    expect(matchesReview(reviewCondition.parse(cond), m as ReviewMetrics)).toBe(false);
  });
});

describe("workspaceHolders：模块占着的工作区不回收", () => {
  it("开着：问模块，它占着就不算空闲", () => {
    expect(workspaceIdle(app)("run_gone")).toBe(false);
    expect(h.holds).toHaveBeenCalledWith(app, "run_gone");
  });

  it("关着：按普通规则判断", () => {
    off();
    expect(workspaceIdle(app)("run_gone")).toBe(true);
    expect(h.holds).not.toHaveBeenCalled();
  });
});

describe("pluginProbe：插件的 saveProbe", () => {
  const env: PluginEnv = { id: "pagetool", title: "页面工具", def: () => undefined, settings: () => ({}), sessionFor: () => null };
  const call = { userId: "owner", spaceId: "personal", runId: null, actor: "agent" as const };

  it("开着：给 saveProbe，交给模块存", async () => {
    const probe = { source: "figma" as const, url: "figma://K1/1:2", viewport: [390, 800] as [number, number], dpr: 1, at: "2026-12-12T00:00:00Z", root: { id: "1", sel: "1:2", tag: "frame", box: [0, 0, 390, 800] as [number, number, number, number], style: {}, children: [] } };
    expect(await pluginContext(app, env, call).saveProbe!(probe)).toEqual({ id: "probe_1", space: "personal" });
    expect(h.probe).toHaveBeenCalledWith(app, { runId: null, spaceId: "personal" }, probe);
  });

  it("关着：插件上下文里没有 saveProbe", () => {
    off();
    expect(pluginContext(app, env, call).saveProbe).toBeUndefined();
  });
});

describe("spaceSettings：空间设置里模块的键", () => {
  it("开着：值变了交给模块清理后再存", () => {
    updateSpace(app, "personal", { settings: { ...getSpace(app, "personal").settings, hooked: { a: 1 } } });
    expect(getSpace(app, "personal").settings.hooked).toEqual({ a: 1, clean: true });
    expect(h.normalize).toHaveBeenCalledWith({ a: 1 }, undefined);
    h.normalize.mockClear();
    updateSpace(app, "personal", { settings: { ...getSpace(app, "personal").settings, other: 1 } });
    expect(h.normalize).not.toHaveBeenCalled();
  });

  it("关着：值没变照存，变了 400", () => {
    updateSpace(app, "personal", { settings: { ...getSpace(app, "personal").settings, hooked: { a: 1 } } });
    off();
    h.normalize.mockClear();
    updateSpace(app, "personal", { settings: { ...getSpace(app, "personal").settings, other: 2 } });
    expect(getSpace(app, "personal").settings).toMatchObject({ hooked: { a: 1, clean: true }, other: 2 });
    expect(() => updateSpace(app, "personal", { settings: { ...getSpace(app, "personal").settings, hooked: { a: 2 } } })).toThrow("模块已关闭");
    expect(getSpace(app, "personal").settings.hooked).toEqual({ a: 1, clean: true });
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
