import { afterEach, expect, it, vi } from "vitest";
import { toolList } from "../../../../src/agents/tools.ts";
import { CORE_TOOLS, expandTools, TOOL_GROUPS } from "../../../../src/agents/tool-help.ts";
import { tools } from "../../../../src/kernel/tools/registry.ts";
import { toolCapability } from "../../../../src/kernel/identity/tools.ts";
import { consumerActive, contextState } from "../../../../src/kernel/modules/context-state.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { parseRoleText, saveRoleOverride } from "../../../../src/kernel/agent/prompt/builtin-roles.ts";
import { readAgentSpec, saveAgentSpec } from "../../../../src/kernel/agent/prompt/specs.ts";
import { testApp, testHome, writeHomeConfig, testLarkConfig } from "../../../helpers.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { App } from "../../../../src/core/app.ts";
import * as httpServer from "../../../../src/app/http/server.ts";
import { now } from "../../../../src/core/util.ts";
import { createUser, linkIdentity } from "../../../../src/core/users.ts";
import { boot } from "../../../../src/main.ts";
import { scheduleScout } from "../../../../src/adapters/channels/lark/docs/lark-knowledge.ts";
import { larkModule } from "../../../../src/adapters/channels/lark/module.ts";
import { LARK_BOT_SETTLED } from "../../../../src/adapters/channels/lark/module/bound.ts";
import type { ModuleManifest } from "../../../../src/kernel/modules/manifest.ts";
import { migrateLegacyCards, registerLegacyCard, type LegacyCard } from "../../../../src/adapters/channels/lark/cards/legacy-cards.ts";
import { getInteraction, recordInteraction, type Interaction } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { askHandlers, registerAskHandler } from "../../../../src/kernel/asks/handlers.ts";
import { stopWorker, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import { loadRole } from "../../../../src/kernel/agent/load-role.ts";
import { listRoleStates } from "../../../../src/kernel/agent/prompt/builtin-roles.ts";
import { roleGroupOf, upkeepRoles } from "../../../../src/kernel/agent/role-catalog.ts";
import { defaultSchedule, ensureDefaultSchedules, listSchedules, triggerSchedule } from "../../../../src/kernel/runs/scheduler.ts";

/** The SDK's client and long connection, as the bot's start uses them; `order` records when the bot makes its client and starts the connection. */
const sdk = vi.hoisted(() => ({ order: [] as string[], sockets: [] as { close: () => void; closed: boolean }[], atConnect: [] as (() => void)[] }));
vi.mock("@larksuiteoapi/node-sdk", async importOriginal => ({
  ...await importOriginal<typeof import("@larksuiteoapi/node-sdk")>(),
  Client: class {
    constructor() {
      sdk.order.push("client");
      const make = (path: string): any => new Proxy(function () {}, {
        get: (_t, key) => typeof key !== "string" || key === "then" ? undefined : make(path ? `${path}.${key}` : key),
        apply: async () => path === "request" ? { bot: { open_id: "ou_bot", app_name: "演示机器人" } } : { code: 0, data: {} },
      });
      return make("");
    }
  },
  WSClient: class {
    closed = false;
    close() { this.closed = true; }
    constructor() { sdk.sockets.push(this); }
    async start() { for (const f of sdk.atConnect) f(); sdk.order.push("connect"); }
  },
}));

// 搬迁前的工具、分组和能力，独立于新的模块清单。
const expected: [string, string, string][] = [
  ["lark_send", "lark-msg", "owner"],
  ["lark_react", "lark-msg", "owner"],
  ["lark_card", "lark-msg", "owner"],
  ["request_command_approval", "lark-msg", "owner"],
  ["lark_send_file", "lark-msg", "ask.send"],
  ["lark_message_file", "lark-msg", "ask.send"],
  ["lark_chat_history", "lark-msg", "ask.send"],
  ["lark_chat_create", "lark-msg", "ask.send"],
  ["lark_doc_fetch", "lark-docs", "connector.use"],
  ["lark_doc_create", "lark-docs", "connector.use"],
  ["lark_doc_update", "lark-docs", "connector.use"],
  ["lark_doc_move", "lark-docs", "connector.use"],
  ["lark_doc_copy", "lark-docs", "connector.use"],
  ["lark_doc_authorize", "lark-docs", "owner"],
  ["lark_read", "lark-owner", "connector.use"],
  ["lark_write", "lark-owner", "connector.use"],
  ["lark_invite", "lark-owner", "ask.send"],
  ["list_lark_chats", "lark-capture", "owner"],
  ["set_chat_watch", "lark-capture", "owner"],
  ["set_lark_backfill", "lark-capture", "owner"],
  ["set_lark_capture_policy", "lark-capture", "owner"],
  ["set_lark_subscription", "lark-capture", "owner"],
  ["propose_knowledge_mapping", "lark-capture", "owner"],
  ["lark_wiki_crawl", "collect", "settings.manage"],
];
const groups = ["lark-msg", "lark-docs", "lark-owner", "lark-capture"];
const sharedTools = ["refresh_item_notification", "retry_code_progress", "add_users"];
const role = "---\ndescription: 读取飞书消息\ntools: [group:lark-msg]\n---\n按材料回答。\n";
const sort = (rows: [string, string, string][]) => rows.sort((a, b) => a[0].localeCompare(b[0]));
const metadata = () => sort(tools.filter(t => t.module === "lark").map(t => [
  t.name, TOOL_GROUPS.find(g => g.tools.includes(t.name))!.id, toolCapability(t.name),
]));

afterEach(() => syncModules({ modules: { disabled: [] } }));
afterEach(() => new Promise<void>(r => setImmediate(r)));

it("开启时 24 个工具的名字、分组、能力与搬迁前逐个相同，常驻工具保留", () => {
  const app = testApp();
  try {
    expect(metadata()).toEqual(sort([...expected]));
    expect(CORE_TOOLS.has("lark_send")).toBe(true);
    for (const name of expected.map(t => t[0])) expect(toolList().filter(t => t.name === name)).toHaveLength(1);
    expect(TOOL_GROUPS.filter(g => groups.includes(g.id)).map(g => [g.id, g.capability])).toEqual([
      ["lark-msg", "owner"], ["lark-docs", "connector.use"], ["lark-owner", "owner"], ["lark-capture", "owner"],
    ]);
  } finally { app.db.close(); }
});

it("关闭时工具与四个分组消失，角色和档案仍能保存关闭的分组", () => {
  const app = testApp(testHome({ modules: { disabled: ["lark"] } }));
  try {
    const names = toolList().map(t => t.name);
    expect(names.filter(n => n.startsWith("lark_"))).toEqual([]);
    for (const name of expected.map(t => t[0])) expect(names).not.toContain(name);
    for (const group of groups) {
      expect(expandTools([`group:${group}`])).toEqual([]);
      expect(TOOL_GROUPS.some(g => g.id === group)).toBe(false);
    }
    for (const name of sharedTools) expect(names).toContain(name);
    expect(() => saveRoleOverride(app, "assistant", role)).not.toThrow();
    expect(parseRoleText(role).meta.tools).toEqual(["group:lark-msg"]);
    saveAgentSpec(app, { name: "lark-reader", description: "读取飞书消息", prompt: "按材料回答。", tools: ["group:lark-msg"] }, "user");
    expect(readAgentSpec(app, "lark-reader").tools).toEqual(["group:lark-msg"]);
  } finally { app.db.close(); }
});

it("关闭后重新打开数据目录，工具定义、分组和已保存的档案恢复", () => {
  const home = testHome({ modules: { disabled: ["lark"] } });
  const closed = testApp(home);
  saveAgentSpec(closed, { name: "lark-reader", description: "读取飞书消息", prompt: "按材料回答。", tools: ["group:lark-msg"] }, "user");
  closed.db.close();
  writeHomeConfig(home, { modules: { disabled: [] } });
  const opened = testApp(home);
  try {
    expect(metadata()).toEqual(sort([...expected]));
    expect(expandTools(readAgentSpec(opened, "lark-reader").tools!)).toContain("lark_send");
    for (const name of sharedTools) expect(toolList().filter(t => t.name === name)).toHaveLength(1);
  } finally { opened.db.close(); }
});

const peerNames = [
  "lark-auth", "lark-chats", "lark-captured", "lark-recent-docs", "lark-raw", "lark-wiki-node", "lark-doc-raw", "lark-whois",
  "lark-bot-permissions", "lark-doc-subscribe", "lark-docs-refresh", "lark-kb-home", "lark-kb-list", "lark-kb-discover",
  "lark-kb-read", "lark-kb-digest", "lark-kb-failures", "lark-kb-map", "lark-doc-import", "lark-docs-status",
  "lark-docs-missing", "lark-docs-check", "lark-poll", "backfill", "backfill-status", "lark-fill-files",
];

it("关闭时飞书和旧地址返回 404，开启和重开后路由与规则恢复", async () => {
  const { startServer, registeredRoutes } = await import("../../../../src/app/http/server.ts");
  const { ROUTE_RULES } = await import("../../../../src/kernel/identity/routes.ts");
  const { http } = await import("../../../../src/adapters/channels/lark/module/http.ts");
  const migrated = Object.keys(http.routes.rules);
  expect(migrated).toHaveLength(41);
  expect(http.routes.legacy).toHaveLength(7);
  for (const disabled of [[], ["lark"], []]) {
    const app = testApp(testHome({ modules: { disabled } }));
    registeredRoutes.clear();
    const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    try {
      for (const key of migrated) {
        expect(ROUTE_RULES[key], key).toEqual(disabled.length ? undefined : http.routes.rules[key as keyof typeof http.routes.rules]);
        expect(registeredRoutes.has(key), key).toBe(!disabled.length);
      }
      for (const url of ["/api/lark/captured", "/api/lark/wiki-crawls", "/api/watches", "/api/archive/folders"]) {
        expect((await server.inject(url)).statusCode, url).toBe(disabled.length ? 404 : 200);
      }
      if (disabled.length) {
        for (const key of migrated) {
          const [method, path] = key.split(" ");
          const url = path.replace(/:[^/]+/g, "fixture");
          expect((await server.inject({ method: method as "GET" | "POST" | "PUT" | "DELETE", url })).statusCode, key).toBe(404);
        }
        // These kernel handlers stay in place until B15; the module prefix is closed as well.
        for (const url of ["/api/lark/doc-capture", "/api/lark/chats/fixture/detail", "/api/lark/unknown"]) {
          expect((await server.inject(url)).statusCode, url).toBe(404);
        }
      }
    } finally { await server.close(); app.db.close(); }
  }
});

it("真实命令行保留子命令和参数，关闭时拒绝裸命令及子命令", async () => {
  const { spawnSync } = await import("node:child_process");
  const home = testHome({ modules: { disabled: ["lark"] } });
  const call = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", "--home", home, "lark", ...args], {
    encoding: "utf8", timeout: 60_000, windowsHide: true,
  });
  const help = call("backfill", "--help");
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("[chatIds...]");
  for (const option of ["--name", "--kind", "--all", "--days", "--ingest"]) expect(help.stdout).toContain(option);
  for (const args of [[], ["docs-missing"], ["kb", "list"]]) {
    const result = call(...args);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("模块 lark 已关闭");
  }
  writeHomeConfig(home, { modules: { disabled: [] } });
  const result = call("kb", "list");
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("还没有发现过知识库：运行 omem lark kb discover");
}, 60_000);

it("多设备固定命令关闭时消失，重开后恢复并仍校验参数", async () => {
  const { peerCommands, runPeerCommand } = await import("../../../../src/kernel/peers/peer-exec.ts");
  const { setLarkCliForTests } = await import("../../../../src/adapters/channels/lark/lark-cli.ts");
  const calls: string[][] = [];
  setLarkCliForTests(async args => { calls.push(args); return { ok: true }; });
  const app = testApp();
  try {
    const before = Object.keys(peerCommands);
    for (const disabled of [[], ["lark"], []]) {
      syncModules({ modules: { disabled } });
      if (disabled.length) {
        for (const name of peerNames) {
          expect(peerCommands[name], name).toBeUndefined();
          await expect(runPeerCommand(app, name, {})).rejects.toThrow(`没有命令 ${name}`);
        }
        expect(peerCommands.diag).toBeDefined();
        expect(peerCommands.search).toBeDefined();
        continue;
      }
      expect(Object.keys(peerCommands).sort()).toEqual([...before].sort());
      expect(Object.keys(peerCommands).filter(n => n.startsWith("lark-")).sort()).toEqual(peerNames.filter(n => n.startsWith("lark-")).sort());
      await expect(runPeerCommand(app, "lark-raw", { command: "+messages-send" })).rejects.toThrow("command");
      await expect(runPeerCommand(app, "lark-chats", { pages: 11 })).rejects.toThrow("pages");
      await expect(runPeerCommand(app, "backfill", { chat_id: "../chat", days: 1 })).rejects.toThrow("chat_id");
      await expect(runPeerCommand(app, "lark-doc-raw", { token: "../file", action: "media" })).rejects.toThrow("token");
      expect(await runPeerCommand(app, "lark-auth", {})).toEqual({ ok: true });
      expect(calls.at(-1)).toEqual(["auth", "status", "--json", "--verify"]);
    }
    expect(calls).toHaveLength(2);
  } finally { setLarkCliForTests(null); app.db.close(); }
});

it("登录方式和首个可连接平台随模块关闭和重开同步，其他平台保留", async () => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const { loginProvider, loginProviders, offeredConnectors, registerLoginProvider } = await import("../../../../src/kernel/identity/connections/providers.ts");
  const remove = registerLoginProvider({ id: "sample", label: "示例平台", channel: "sample", unavailable: () => null });
  const app = testApp(testHome({ auth: { enabled: true, providers: ["lark"], connectors: ["sample"] } }));
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    await server.close(); server = undefined;
    for (const disabled of [[], ["lark"], []]) {
      syncModules({ modules: { disabled } });
      server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
      expect(loginProvider("sample")).toBeDefined();
      expect(offeredConnectors(app)).toContain("sample");
      const session = (await server.inject({ url: "/api/auth/session", headers: { "x-forwarded-for": "203.0.113.9" } })).json();
      if (disabled.length) {
        expect(loginProvider("lark")).toBeNull();
        expect(offeredConnectors(app)).not.toContain("lark");
        expect(session.login.providers.some((p: { id: string }) => p.id === "lark")).toBe(false);
        const refused = await server.inject("/api/auth/lark/start");
        expect(refused.statusCode).toBe(302);
        expect(decodeURIComponent(refused.headers.location!)).toContain("没有这个登录方式：lark");
      } else {
        expect(loginProviders()[0].id).toBe("lark");
        expect(loginProviders().filter(p => p.id === "lark")).toHaveLength(1);
        expect(offeredConnectors(app)).toEqual(["lark", "sample"]);
        expect(session.login.providers.some((p: { id: string }) => p.id === "lark")).toBe(true);
      }
      await server.close(); server = undefined;
    }
  } finally { await server?.close(); remove(); app.db.close(); }
});

it("多设备 HTTP 入口随模块关闭和重开，七种消息查询保持只读", async () => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const { setLarkCliForTests } = await import("../../../../src/adapters/channels/lark/lark-cli.ts");
  const calls: string[][] = [];
  setLarkCliForTests(async args => { calls.push(args); return { ok: true }; });
  try {
    for (const disabled of [[], ["lark"], []]) {
      const app = testApp(testHome({ modules: { disabled } }));
      const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
      try {
        const commands = (await server.inject("/api/peer/commands")).json();
        expect(commands.diag).toBeDefined();
        for (const name of peerNames) expect(!!commands[name], name).toBe(!disabled.length);
        const call = (command: string, args = {}) => server.inject({ method: "POST", url: "/api/peer/exec", payload: { command, args } });
        if (disabled.length) {
          const count = calls.length;
          for (const name of peerNames) {
            const result = await call(name);
            expect(result.statusCode, name).toBe(400);
            expect(result.json().error, name).toContain(`没有命令 ${name}`);
          }
          expect(calls).toHaveLength(count);
          continue;
        }
        for (const command of ["+chat-list", "+chat-messages-list", "+threads-messages-list", "+messages-mget", "+messages-search", "+chat-search", "+messages-read-status"]) {
          const result = await call("lark-raw", { command });
          expect(result.statusCode, command).toBe(200);
          expect(result.json().result).toEqual({ ok: true });
          const args = ["im", command];
          if (command !== "+messages-mget" && command !== "+messages-read-status") args.push("--page-size", "10");
          if (!["+chat-list", "+chat-search", "+messages-read-status"].includes(command)) args.push("--no-reactions");
          expect(calls.at(-1), command).toEqual([...args, "--as", "user", "--format", "json"]);
        }
        const count = calls.length;
        for (const [command, args, field] of [
          ["lark-raw", { command: "+messages-send" }, "command"],
          ["lark-raw", { command: "+chat-list", page_size: 51 }, "page_size"],
          ["lark-chats", { pages: 11 }, "pages"],
          ["backfill", { chat_id: "../chat", days: 1 }, "chat_id"],
          ["lark-doc-raw", { action: "delete", token: "file" }, "action"],
          ["lark-doc-raw", { action: "media", token: "../file" }, "token"],
        ] as const) {
          const result = await call(command, args);
          expect(result.statusCode, command).toBe(400);
          expect(result.json().error, command).toContain(field);
        }
        expect(calls).toHaveLength(count);
      } finally { await server.close(); app.db.close(); }
    }
    expect(calls).toHaveLength(14);
  } finally { setLarkCliForTests(null); }
});

// ---- 运行种类、角色、定时和启动（第 5 期 M2） -------------------------------------------------------

const larkKinds = ["guest", "lark-command", "lark-resource-parse", "curate", "kb-scout"];
const larkSchedules = ["lark-curate", "lark-docs-watch", "lark-readers", "lark-poll", "lark-kb-discover", "lark-kb-read"];
/** A card kind and a handler only these tests know: no business card is involved. */
const PURPOSE = "test-module-start" as Interaction["purpose"];
const HANDLER = "test-module-start-send";

/** A converter for PURPOSE that records when it runs; the card goes to 小王 (ou_wang). */
function fakeConverter() {
  registerAskHandler(HANDLER, async () => {});
  const off = registerLegacyCard({
    purpose: PURPOSE,
    convert: (_app, row) => {
      sdk.order.push("convert");
      return { create: { userId: "wang", runId: row.runId, question: "要发这条草稿吗？", options: [{ label: "发送" }, { label: "不发" }], context: { handler: HANDLER } } };
    },
    click: (_row, action) => action,
  } satisfies LegacyCard);
  return () => { off(); askHandlers.delete(HANDLER); };
}
function oldCard(app: ReturnType<typeof testApp>) {
  createUser(app, { id: "wang", name: "小王" });
  linkIdentity(app, "wang", "lark", "ou_wang", { kind: "alias" });
  return recordInteraction(app, { messageId: "om_old_card", chatId: "oc_group", conversationId: null, runId: null, purpose: PURPOSE, allowed: ["ou_wang"], payload: { text: "今天下午三点开会" } });
}

it("开着时经真实的模块 start 先换绑旧卡再建长连接，停止时清掉定时器并断开机器人", async () => {
  const app = testApp();
  const undo = fakeConverter();
  setLarkCliForTests(async () => ({}));
  vi.stubEnv(testLarkConfig(app).appSecretEnv, "demo-secret");
  Object.assign(testLarkConfig(app), { enabled: true, appId: "cli_demo", ownerOpenId: "ou_owner", bots: [] });
  sdk.order.length = sdk.sockets.length = sdk.atConnect.length = 0;
  const intervals = vi.spyOn(globalThis, "setInterval");
  const cleared = vi.spyOn(globalThis, "clearInterval");
  try {
    const card = oldCard(app);
    // The row as the bot finds it when the connection starts: rebinding has already returned.
    let purpose: string | undefined;
    sdk.atConnect.push(() => { purpose = getInteraction(app, card)!.purpose; });
    app.events.once("lark-bot-settled", () => sdk.order.push("settled"));
    const before = intervals.mock.results.length;
    const stop = await larkModule.start!({ app, background: true });
    await vi.waitFor(() => expect(sdk.order).toContain("settled"), { timeout: 15_000 });
    expect(sdk.order).toEqual(["convert", "client", "connect", "settled"]);
    expect(purpose).toBe("ask");
    expect(migrateLegacyCards(app)).toEqual({ moved: 0, kept: 0, failed: 0 });
    const mine = intervals.mock.results.slice(before, before + 4).map(r => r.value);
    expect(intervals.mock.calls.slice(before, before + 4).map(c => c[1])).toEqual([60_000, 60_000, 15_000, 60_000]);
    expect(typeof stop).toBe("function");
    (stop as () => void)();
    for (const t of mine) expect(cleared).toHaveBeenCalledWith(t);
    expect(sdk.sockets).toHaveLength(1);
    expect(sdk.sockets[0].closed).toBe(true);
    // Work the start set off in the background settles before the database closes.
    await new Promise(r => setTimeout(r, 300));
  } finally {
    intervals.mockRestore();
    cleared.mockRestore();
    vi.unstubAllEnvs();
    setLarkCliForTests(null);
    undo();
    app.db.close();
  }
}, 30_000);

it.each([
  { name: "非后台早退", background: false, backup: false, enabled: true },
  { name: "后台备份节点早退", background: true, backup: true, enabled: true },
  { name: "机器人未启用", background: true, backup: false, enabled: false },
])("$name时模块 start 发一次完成事件，不建机器人连接", async ({ background, backup, enabled }) => {
  const app = testApp(testHome({ node: { mode: backup ? "backup" : "full" } }));
  Object.assign(testLarkConfig(app), { enabled, appId: "cli_demo", bots: [] });
  sdk.order.length = sdk.sockets.length = sdk.atConnect.length = 0;
  setLarkCliForTests(async () => ({}));
  const settled = vi.fn(() => sdk.order.push("settled"));
  app.events.on(LARK_BOT_SETTLED, settled);
  let stop: (() => void) | undefined;
  try {
    stop = await larkModule.start!({ app, background }) as () => void;
    expect(settled).toHaveBeenCalledTimes(1);
    expect(sdk.order).toEqual(["settled"]);
    expect(sdk.sockets).toHaveLength(0);
  } finally {
    stop?.();
    // Let the module's queued maintenance finish before closing its database.
    await new Promise(r => setTimeout(r, 300));
    app.events.off(LARK_BOT_SETTLED, settled);
    setLarkCliForTests(null);
    app.db.close();
  }
}, 30_000);

it.each([
  { name: "非后台", background: false, backup: false, disabled: false, enabled: true, waits: false },
  { name: "后台备份节点", background: true, backup: true, disabled: false, enabled: true, waits: false },
  { name: "模块关闭", background: true, backup: false, disabled: true, enabled: true, waits: false },
  { name: "后台主节点", background: true, backup: false, disabled: false, enabled: true, waits: true },
  { name: "后台机器人未启用", background: true, backup: false, disabled: false, enabled: false, waits: true },
])("boot 在$name退役旧 Wiki 卡的时机正确", async ({ background, backup, disabled, enabled, waits }) => {
  const app = testApp(testHome({
    node: { mode: backup ? "backup" : "full" }, modules: { disabled: disabled ? ["lark"] : [] },
    lark: { enabled, appId: "cli_demo" },
  }));
  run(app.db, `insert into asks(id,user_id,kind,question,options,status,created_at,context)
    values('old-wiki','owner','question','项目 A 有待确认','[]','pending',?,?)`, now(), JSON.stringify({ handler: "wiki-questions" }));
  const status = () => one<{ status: string }>(app.db, "select status from asks where id='old-wiki'")!.status;
  const opened = vi.spyOn(App, "open").mockReturnValue(app);
  // Stop boot at the HTTP boundary, before module starts and the run worker can invoke an agent.
  const checkpoint = new Error("test boot checkpoint");
  const server = vi.spyOn(httpServer, "startServer").mockRejectedValue(checkpoint);
  setLarkCliForTests(async () => ({}));
  try {
    await expect(boot(app.home, { background, quiet: true })).rejects.toBe(checkpoint);
    expect(server).toHaveBeenCalledOnce();
    expect(status()).toBe(waits ? "pending" : "cancelled");
    expect(app.events.listenerCount(LARK_BOT_SETTLED)).toBe(waits ? 1 : 0);
    if (waits) {
      app.events.emit(LARK_BOT_SETTLED);
      await vi.waitFor(() => expect(status()).toBe("cancelled"));
      expect(app.events.listenerCount(LARK_BOT_SETTLED)).toBe(0);
    }
  } finally {
    opened.mockRestore(); server.mockRestore();
    setLarkCliForTests(null);
    app.db.close();
  }
}, 30_000);

it.each([false, true])("飞书知识库接口只在模块开启时出现（关闭：%s）", async off => {
  const app = testApp(testHome({ modules: { disabled: off ? ["lark"] : [] } }));
  const server = await httpServer.startServer(app, { port: 0, host: "127.0.0.1", quiet: true, secure: false });
  try {
    const result = await server.inject({ url: "/api/lark/kb" });
    expect(result.statusCode, result.body).toBe(off ? 404 : 200);
    if (!off) expect(result.json().kbs).toEqual([]);
  } finally { await server.close(); app.db.close(); }
});

it("关着重启：六种定时不列出、模块 start 不调、旧名的排队运行取消、两个角色都报模块已关闭；重开后照常", async () => {
  const home = testHome();
  const prepared = testApp(home);
  ensureDefaultSchedules(prepared);
  expect(listSchedules(prepared).map(s => s.id)).toEqual(expect.arrayContaining(larkSchedules));
  run(prepared.db, "update schedules set cron = '*/7 * * * *', enabled = 1 where id = 'lark-poll'");
  run(prepared.db, "insert into wiki_spaces(id,name,discovered_at,updated_at) values(?,?,?,?)", "kb-example", "示例知识库", now(), now());
  saveRoleOverride(prepared, "curator", "---\ndescription: 自定义群筛选\ntools: [search]\n---\n只筛选有待决事项的群。\n");
  saveRoleOverride(prepared, "kb-scout", "---\ndescription: 给飞书知识库提归属建议\ntools: [search]\n---\n只按本人写的方向提建议。\n");
  const undo = fakeConverter();
  const card = oldCard(prepared);
  sdk.order.length = 0;
  const insertOld = (app: ReturnType<typeof testApp>, kind: string, input: Record<string, unknown> = {}, spaceId: string | null = "personal") => {
    const id = `old-${kind}-${Math.random().toString(36).slice(2, 8)}`;
    run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at,user_id,beneficiary_id,identity_id) values(?,?,?,?,?,?,?,?,?,?)",
      id, kind, spaceId, "queued", "升级前排队的任务", JSON.stringify(input), now(), "owner", "owner", "owner");
    return id;
  };
  const queued = larkKinds.map(kind => insertOld(prepared, kind, kind === "curate" ? { direction: "示例方向" } : kind === "kb-scout" ? { kbIds: ["kb-example"] } : {}));
  prepared.db.close();
  writeHomeConfig(home, { modules: { disabled: ["lark"] } });
  // `start` is optional on the manifest type; spy on it as required so the mock keeps its type.
  const start = vi.spyOn(larkModule as Required<ModuleManifest>, "start");
  setLarkCliForTests(async () => ({}));
  const { app, server } = await boot(home, { port: 0, host: "127.0.0.1", quiet: true, background: false });
  try {
    expect(start).not.toHaveBeenCalled();
    expect(sdk.order).toEqual([]);
    expect(getInteraction(app, card)!.purpose).toBe(PURPOSE);
    for (const id of queued) expect(await waitForRun(app, id)).toMatchObject({ status: "cancelled", error: "模块 lark 已关闭" });
    const ids = () => listSchedules(app).map(s => s.id);
    for (const id of larkSchedules) {
      expect(ids()).not.toContain(id);
      expect(defaultSchedule(id)).toBeUndefined();
      expect(triggerSchedule(app, id)).toBe(false);
    }
    expect(() => loadRole("curator", app)).toThrow(/模块 lark 已关闭/);
    expect(() => loadRole("kb-scout", app)).toThrow(/模块 lark 已关闭/);
    for (const id of ["curate", "kb-scout"]) {
      expect(contextState().stopped).toContainEqual({ id, owner: "lark", reasons: ["module"] });
    }
    expect(consumerActive("listen-triage")).toBe(true);
    expect(consumerActive("problem-follow")).toBe(true);
    expect(scheduleScout(app)).toBeNull(); // A populated candidate cannot queue through the raw helper.
    expect(all(app.db, "select id from runs where kind in ('curate','kb-scout')").map((r: { id?: string }) => r.id).sort())
      .toEqual(queued.filter(id => id.startsWith("old-curate-") || id.startsWith("old-kb-scout-")).sort());
    expect(TOOL_GROUPS.some(g => g.id === "curate")).toBe(true); // The shared space/Wiki tool group is not Feishu's role.
    expect(roleGroupOf("kb-scout")).toBeUndefined();
    expect(listRoleStates(app).some(r => r.name === "kb-scout")).toBe(false);

    // Fly independently from the portable attention module.
    syncModules({ modules: { disabled: ["intake"] } });
    expect(["curate", "kb-scout"].map(consumerActive)).toEqual([true, true]);
    syncModules({});
    ensureDefaultSchedules(app);
    expect(ids()).toEqual(expect.arrayContaining(larkSchedules));
    expect(listSchedules(app).find(s => s.id === "lark-poll")).toMatchObject({ cron: "*/7 * * * *", enabled: true });
    expect(loadRole("kb-scout", app)).toMatchObject({ customized: true, body: expect.stringContaining("只按本人写的方向提建议") });
    expect(loadRole("curator", app)).toMatchObject({ customized: true, body: expect.stringContaining("只筛选有待决事项的群") });
    expect(upkeepRoles.has("curator")).toBe(true);
    expect(roleGroupOf("curator")?.id).toBe("intake");
    expect(roleGroupOf("kb-scout")).toMatchObject({ id: "intake", title: "采集与归档" });
    expect(upkeepRoles.has("kb-scout")).toBe(true);
    expect(listRoleStates(app).filter(r => r.name === "kb-scout")).toMatchObject([{ customized: true }]);
    for (const id of queued) expect((await waitForRun(app, id)).status).toBe("cancelled");
    // Queued again with the module on, each goes to its own handler.
    expect(await waitForRun(app, insertOld(app, "kb-scout", { kbIds: [] }))).toMatchObject({ status: "done", output: { summary: "没有待判断的知识库" } });
    expect(await waitForRun(app, insertOld(app, "curate"))).toMatchObject({ status: "done", output: { summary: "还没有设置筛选方向" } });
    expect(await waitForRun(app, insertOld(app, "lark-resource-parse", {}, null))).toMatchObject({ status: "failed", error: expect.stringContaining("附件解析任务缺少有效空间") });
    expect(await waitForRun(app, insertOld(app, "lark-command"))).toMatchObject({ status: "failed", error: expect.stringContaining("读不到本人的飞书身份") });
    expect(await waitForRun(app, insertOld(app, "guest"))).toMatchObject({ status: "failed" });
    expect(all(app.db, "select id from runs where error = '模块 lark 已关闭'")).toHaveLength(larkKinds.length);
  } finally {
    stopWorker();
    start.mockRestore();
    setLarkCliForTests(null);
    undo();
    await server.close();
    app.db.close();
  }
}, 150_000);
