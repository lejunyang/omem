import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runTabTidy(scenario: "local" | "stash" | "ask" | "channel" | "alarm"): Promise<void> } }
test("本地重复规则应用、最近关掉打开回来", () => commands.runTabTidy("local"));
test("收起后整组重新打开，恢复分组名和颜色", () => commands.runTabTidy("stash"));
test("假 omem 方案核对后由 UI 消息应用", () => commands.runTabTidy("ask"));
test("通道提案没有 UI 应用时标签页数不变，期限前回 pending", () => commands.runTabTidy("channel"));
test("每日 alarm 保存普通设置不延期，缺失补建、关闭清除", () => commands.runTabTidy("alarm"));
