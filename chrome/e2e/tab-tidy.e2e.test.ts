import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runTabTidy(scenario: "local" | "stash" | "ask" | "channel" | "alarm" | "large-stash" | "large-undo" | "late-title-stash" | "late-title-undo" | "late-title-encoded-stash" | "late-title-encoded-undo" | "late-title-active" | "windows" | "restore-window"): Promise<void> } }
test("本地重复规则应用、最近关掉打开回来", () => commands.runTabTidy("local"));
test("收起后整组打开恢复分组，撤销不重复打开，保留副本同样消耗记录", () => commands.runTabTidy("stash"));
test("假 omem 方案核对后由 UI 消息应用", () => commands.runTabTidy("ask"));
test("通道提案没有 UI 应用时标签页数不变，期限前回 pending", () => commands.runTabTidy("channel"));
test("每日 alarm 保存普通设置不延期，缺失补建、关闭清除", () => commands.runTabTidy("alarm"));
test("十二页无分组和有分组的收起组恢复完整地址，休眠页唤醒回原页", () => commands.runTabTidy("large-stash"));
test("撤销十二页收起，休眠页保留地址并可唤醒", () => commands.runTabTidy("large-undo"));
test("标题晚到的十二页收起组恢复后保留标题，不点开再次收起也保留", () => commands.runTabTidy("late-title-stash"));
test("标题晚到的十二页撤销后休眠页保留标题，不点开再次收起也保留", () => commands.runTabTidy("late-title-undo"));
test("两个窗口按站点分组，每页仍在原窗口且各建一组", () => commands.runTabTidy("windows"));
test("恢复途中切换窗口，十二页和分组仍留在打开时锁定的窗口", () => commands.runTabTidy("restore-window"));
test("编码中文查询、中文路径和空格的流式页面恢复后休眠，再收起保留标题", () => commands.runTabTidy("late-title-encoded-stash"));
test("编码中文查询、中文路径和空格的流式页面撤销后休眠，再收起保留标题", () => commands.runTabTidy("late-title-encoded-undo"));
test("等待流式标题时激活新页保持加载，其余页休眠且分组恢复", () => commands.runTabTidy("late-title-active"));
