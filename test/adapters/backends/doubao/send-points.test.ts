import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Command } from "commander";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { setDisabledModules } from "../../../../src/kernel/modules/switch.ts";
import { doubaoCommands } from "../../../../src/adapters/backends/doubao/cli/doubao.ts";
import type { DoubaoSelfTestResult } from "../../../../src/adapters/backends/doubao/send-points.ts";
import * as send from "../../../../src/adapters/channels/lark/messages/doubao-send.ts";
import "../../../../src/adapters/channels/lark/hooks/doubao.ts";
import { importsOf } from "../../../../scripts/structure-layers.ts";
import { testApp } from "../../../helpers.ts";

const root = fileURLToPath(new URL("../../../../", import.meta.url));

let app: App;
let printed: string[];
beforeEach(async () => {
  app = await testApp();
  printed = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void printed.push(args.join(" ")));
  process.exitCode = undefined;
});
afterEach(() => {
  setDisabledModules([]);
  vi.restoreAllMocks();
  process.exitCode = undefined;
  app.db.close();
});

async function sendTest() {
  const program = new Command().exitOverride();
  doubaoCommands(program, () => app);
  await program.parseAsync(["node", "omem", "doubao", "send-test"]);
}

const sent = (over: Partial<DoubaoSelfTestResult>): DoubaoSelfTestResult => ({ outcome: "verified", ok: true, report: "ok", sessionId: "S1", appId: "cli_bot", messageId: "om_1", body: "omem 测试", line: "经豆包发出，已在私聊里核对", ...over });

it("send-test 经扩展点调飞书的 doubaoSelfTest，输出和搬家前一样", async () => {
  const self = vi.spyOn(send, "doubaoSelfTest").mockResolvedValue(sent({ raw: "OMEM_SEND_RESULT: OK" }));
  await sendTest();
  expect(self).toHaveBeenCalledWith(app);
  expect(printed).toEqual(["✓ 经豆包发出，已在私聊里核对", "豆包的回答：OMEM_SEND_RESULT: OK", "豆包会话 S1：已删除，或记进待清理（失败会稍后重试）"]);
  expect(process.exitCode).toBe(0);

  printed = [];
  self.mockResolvedValue(sent({ outcome: "failed", ok: false, report: "error", sessionId: null, messageId: null, line: "经豆包没有发出：豆包会话没有建起来：" }));
  await sendTest();
  expect(printed).toEqual(["✗ 经豆包没有发出：豆包会话没有建起来：", "豆包会话 （没有建起来）"]);
  expect(process.exitCode).toBe(1);
});

it("飞书模块关着时 send-test 说明要飞书模块、退出码非零，不调发送", async () => {
  const self = vi.spyOn(send, "doubaoSelfTest");
  setDisabledModules(["lark"]);
  await expect(sendTest()).resolves.toBeUndefined();
  expect(self).not.toHaveBeenCalled();
  expect(printed).toEqual(["经豆包发送需要飞书模块：飞书模块关着（设置 modules.disabled 里有 lark），没法试发"]);
  expect(process.exitCode).toBe(1);
});

it("api.ts 能单独作为入口加载", () => {
  const url = pathToFileURL(join(root, "src/adapters/backends/doubao/api.ts")).href;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(url)}); console.log(Object.keys(m).sort().join(","))`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  expect(out.trim()).toBe("checkDoubaoApp,doubaoAccessToken,doubaoAppFor,doubaoApps,readDoubaoTokens");
});

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
}
const repoPath = (file: string) => relative(root, file).split(sep).join("/");

it("飞书侧只经 api.ts 引入豆包；豆包侧不再引入飞书的发送和身份", () => {
  expect(existsSync(join(root, "src/adapters/backends/doubao/doubao-send.ts"))).toBe(false);
  const lark = sources(join(root, "src/adapters/channels/lark")).flatMap((f) => {
    const file = repoPath(f);
    return importsOf(file, readFileSync(f, "utf8")).filter((t) => t.startsWith("src/adapters/backends/doubao/")).map((t) => `${file} -> ${t}`);
  });
  // 飞书机器人自检（lark-bot-check.ts）查豆包权限的两处不归这一批，只许减少。
  const notThisBatch = [
    "src/adapters/channels/lark/bot/lark-bot-check.ts -> src/adapters/backends/doubao/doubao-scopes.ts",
    "src/adapters/channels/lark/bot/lark-bot-check.ts -> src/adapters/backends/doubao/doubao-auth.ts",
  ];
  expect(lark.filter((e) => !e.endsWith("-> src/adapters/backends/doubao/api.ts") && !notThisBatch.includes(e))).toEqual([]);
  expect(lark).toContain("src/adapters/channels/lark/messages/doubao-send.ts -> src/adapters/backends/doubao/api.ts");

  const doubao = sources(join(root, "src/adapters/backends/doubao")).flatMap((f) => {
    const file = repoPath(f);
    return importsOf(file, readFileSync(f, "utf8")).filter((t) => t.startsWith("src/adapters/channels/")).map((t) => `${file} -> ${t}`);
  });
  // doubao.ts 读飞书应用凭据、拼申请链接、问 lark-cli 权限，这一批不动。
  expect(doubao.sort()).toEqual([
    "src/adapters/backends/doubao/doubao.ts -> src/adapters/channels/lark/lark-cli.ts",
    "src/adapters/backends/doubao/doubao.ts -> src/adapters/channels/lark/lark-setup.ts",
  ]);
});
