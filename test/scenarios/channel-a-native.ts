// Keep the global registries, config snapshot and long-lived workers out of Vitest's process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import { setTelegramFetch, type TgUpdate } from "../../src/adapters/channels/telegram/api.ts";
import { expandTools } from "../../src/agents/tool-help.ts";
import { roleNames } from "../../src/kernel/agent/role-catalog.ts";
import { stopWorker } from "../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../src/kernel/agent/session/sessions.ts";
import { notify, pushesToOwner } from "../../src/kernel/asks/notify.ts";
import { channelList, channelOf } from "../../src/kernel/channels/registry.ts";
import { rawModuleSection } from "../../src/kernel/modules/config.ts";
import { listSchedules } from "../../src/kernel/runs/scheduler.ts";
import { toolList } from "../../src/kernel/tools/catalog.ts";
import { mentionChannels } from "../../src/loops/mentions/channel.ts";
import { boot } from "../../src/main.ts";

const [home, variant] = process.argv.slice(2);
assert(home);
const marker = join(home, "lark-cli-attempted");
const trap = join(home, "bin", process.platform === "win32" ? "lark-cli.cmd" : "lark-cli");
writeFileSync(trap, process.platform === "win32" ? `@echo called> "${marker}"\r\n@exit /b 1\r\n`
  : '#!/bin/sh\nprintf called > "$OMEM_HOME/lark-cli-attempted"\nexit 1\n', { mode: 0o755 });
// Verify the trap works, then remove the marker before the start via its own shell-independent JS.
const trapResult = spawnSync(process.platform === "win32" ? "cmd.exe" : trap, process.platform === "win32" ? ["/d", "/c", trap] : [], { windowsHide: true });
assert.equal(trapResult.status, 1);
unlinkSync(marker);

const realFetch = globalThis.fetch;
let testServerOrigin: string | undefined;
const outbound: string[] = [];
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin === testServerOrigin) return realFetch(input, init);
  outbound.push(url.hostname);
  throw new Error("场景 A 禁止外网请求：" + url.hostname);
};

type Button = { text: string; callback_data: string };
type Payload = { chat_id?: string; message_id?: number; text?: string; reply_markup?: { inline_keyboard: Button[][] } };
type Call = { method: string; body: Payload; sentId: number };
const calls: Call[] = [];
const queue: TgUpdate[] = [];
let updateId = 0, messageId = 100;
const who = 1001;
const enqueue = (update: Omit<TgUpdate, "update_id">) => queue.push({ update_id: ++updateId, ...update });
const message = (text: string) => enqueue({ message: { message_id: ++messageId, chat: { id: who, type: "private" }, from: { id: who, first_name: "小王" }, text } });
setTelegramFetch(async (input, init) => {
  const url = new URL(String(input));
  assert.equal(url.hostname, "api.telegram.org");
  assert.match(url.pathname, /^\/botfixture-only\//);
  const method = url.pathname.split("/").at(-1)!;
  const body = JSON.parse(String(init?.body));
  let result: unknown = true;
  const sentId = ++messageId;
  if (method === "getMe") result = { id: 9, username: "scenario_a_bot" };
  else if (method === "getUpdates") { if (!queue.length) await sleep(20); result = queue.splice(0); }
  else if (method === "sendMessage") result = { message_id: sentId, chat: { id: Number(body.chat_id) } };
  if (method !== "getUpdates") calls.push({ method, body, sentId });
  return Response.json({ ok: true, result });
});
async function until<T>(step: string, get: () => T | undefined | false): Promise<T> {
  const end = Date.now() + 30000;
  do {
    const result = get();
    if (result) return result;
    await sleep(20);
  } while (Date.now() < end);
  throw new Error("等不到：" + step + "\n" + JSON.stringify(calls));
}
const sent = (text: string) => calls.find(c => c.method === "sendMessage" && Number(c.body.chat_id) === who && c.body.text?.includes(text));

const { app, server } = await boot(home, { port: 0, host: "127.0.0.1", quiet: true, background: true });
try {
  const address = server.server.address();
  assert(address && typeof address === "object");
  const base = testServerOrigin = `http://127.0.0.1:${address.port}`;
  if (variant === "raw") {
    assert.deepEqual(rawModuleSection(app, "lark"), { appId: 123, appSecretEnv: "Z1_DEMO_LARK_SECRET" });
  }
  assert.deepEqual(channelList(app).map(c => c.id), ["telegram"]);
  assert.equal(mentionChannels().some(c => c.id === "lark"), false);
  assert.equal(pushesToOwner(app), false);
  assert.equal(toolList().some(t => t.name.startsWith("lark_")), false);
  assert.deepEqual(expandTools(["group:lark-msg", "group:lark-docs", "group:lark-owner", "group:lark-capture"]), []);
  assert.equal(roleNames.includes("kb-scout"), false);
  assert.deepEqual((await listSchedules(app)).filter(s => s.id.startsWith("lark-")), []);
  assert.equal((await fetch(base + "/api/lark/chats", { headers: { authorization: "Bearer z1-fixture-only" } })).status, 404);
  const session = await fetch(base + "/api/auth/session?lacking=1");
  assert.equal(session.status, 200);
  const { login, user } = await session.json();
  assert.equal(user, null);
  assert.equal(login.primary?.id === "lark" || login.providers.some((p: { id: string }) => p.id === "lark"), false);
  const larkApp = await fetch(base + "/api/auth/lark/app", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer z1-fixture-only" }, body: "{}" });
  assert.equal(larkApp.status, 404);
  assert.match(await larkApp.text(), /没有这个登录方式/);
  const larkCli = spawnSync(process.execPath, ["src/cli.ts", "lark"], { encoding: "utf8", windowsHide: true, timeout: 12000 });
  assert.equal(larkCli.status, 1, larkCli.stderr + larkCli.stdout);
  assert.match(larkCli.stderr + larkCli.stdout, /模块.*lark.*已关闭/);

  message("查看项目 A");
  await until("同一私聊的 ACP 回答", () => sent("查到项目 A"));
  message("选择项目 A 的方案");
  const card = await until("三个按钮的提问卡", () => sent("选择哪种方案？"));
  const buttons = card.body.reply_markup?.inline_keyboard.flat();
  assert.deepEqual(buttons?.map(b => b.text), ["1. 方案甲", "2. 方案乙", "3. 方案丙"]);
  enqueue({ callback_query: { id: "demo-callback", from: { id: who }, data: buttons![1].callback_data } });
  await until("在原卡显示已回答并去掉按钮", () => calls.find(c => c.method === "editMessageText"
    && Number(c.body.chat_id) === who && c.body.message_id === card.sentId && c.body.text?.includes("已回答：方案乙")
    && c.body.reply_markup?.inline_keyboard.length === 0));
  await until("ACP 收到选择结果", () => calls.find(c => c.method === "sendMessage" && Number(c.body.chat_id) === who && c.body.text?.includes("Agent 收到工具结果：") && c.body.text.includes("回答了「选择哪种方案？」：方案乙")));
  message("填写项目 A 的表单");
  const form = await until("表单的文字退路", () => sent("补充上线说明？"));
  assert.equal(form.body.reply_markup, undefined);
  assert.match(form.body.text!, /http:\/\/127\.0\.0\.1\/#\/ui\/[^\s]+/);
  await notify(app, { userId: "owner", title: "项目 A", body: "演示通知", urgency: "urgent" });
  await until("通知发到本人私聊", () => sent("项目 A\n演示通知"));

  if (process.env.OMEM_REQUIRE_Z1_BROWSER === "1") {
    const executablePath = process.env.CHROMIUM;
    assert(executablePath && existsSync(executablePath) && existsSync("web/dist/index.html"), "缺少 Chromium 或本次构建的 web/dist");
    const browser = await chromium.launch({ executablePath, args: ["--no-sandbox"] });
    try {
      const context = await browser.newContext();
      await context.route("**/*", route => route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
      const page = await context.newPage();
      await page.goto(base + "/#/login");
      await page.getByText("还没有可用的登录方式。").waitFor({ timeout: 12000 });
      assert.equal(await page.getByRole("button", { name: /飞书/ }).count(), 0);
      console.log("Z1 Chromium 登录页通过");
    } finally { await browser.close(); }
  } else console.log("Z1 Chromium 登录页未运行：由构建后的浏览器验收单独执行");
  assert.equal(existsSync(marker), false, "启动或请求期间调用了 lark-cli");
  assert.deepEqual(outbound, []);
  console.log("Z1 服务与 Telegram 链路通过");
} finally {
  await channelOf(app, "telegram")?.stop?.();
  stopWorker();
  await releaseAll();
  await server.close();
  app.db.close();
}
process.exit(0);
