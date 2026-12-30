// 事项模块（docs/v2/restructure/context.md，N10a）：事项自己的工具、事项页的接口、收尾和临期预查的运行、
// 事项清点和外部事项同步两个定时、“今天”卡和临期预查卡的回答、事项自己的消费者。
// 留在核心的：事项的存储、树、状态和时间线（store.ts 等），共用的 list_items / read_item / upsert_item，
// 需求（N10c，以核心提供方登记，见 src/app/context-list.ts），外部条目的回写（providers.ts
// 的状态钩子和 item-provider-write），跨空间进展的提议种类（src/app/proposal-code.ts），item-sweep 定时
// （它还做编码的收尾）。关着时巡检和 item-sweep 调到的事项部分在本目录的入口判断，返回空。
// 工作线是另一个模块 lines（./lines/module.ts，requires items）：本模块关掉时它跟着关。
// items 种类仍由 src/app/context-list.ts 登记，提供方是本模块：关掉后流程（requires items）也跟着关。
// 部件只引入类型和常量；工具由 tools/manage.ts、tools/proposals.ts 自己登记，接口实现由
// src/app/http/items.ts 绑定，都经 src/app/module-code.ts 加载。
import type { ModuleManifest } from "../../kernel/modules/manifest.ts";
import { consumers } from "./consumers.ts";
import { data } from "./module/data.ts";
import { http } from "./module/http.ts";

declare module "../../kernel/agent/run/run-kinds.ts" {
  interface ModuleRunKinds { "items-notice-send": true; "item-settle": true; "item-deadline-check": true }
}

declare module "../../kernel/identity/capabilities.ts" {
  interface ModuleCapabilities {
    "items.progress.ask": true;
    "items.notifications.view": true;
    "items.repairs.view": true;
    "items.repairs.edit": true;
  }
}

// 工作线的现状、下一步和观察期由工作线模块（./lines/module.ts）提供。
const lines = new Set(["items.lines"]);

export const itemsModule: ModuleManifest = {
  id: "items",
  label: "事项",
  capabilities: {
    "items.progress.ask": ["space", "向协作者询问进展", "就自己的事项向同样能看到该事项的人提问。", { explicitOnly: true, denyOnMirror: true }],
    "items.notifications.view": ["space", "查事项通知", "核对自己事项的通知和卡片记录。", { explicitOnly: true }],
    "items.repairs.view": ["space", "看事项修复记录", "看自己事项修复前的快照和处理记录，涉及的空间都要可读。", { explicitOnly: true }],
    "items.repairs.edit": ["space", "修复事项关联", "预览或纠正自己两个事项间的事件和通知归属。两边都要能编辑。", { explicitOnly: true, denyOnMirror: true }],
  },
  description: "事项的整理、提醒、摘要、外部同步和事项页；关掉后流程也会停（流程依赖事项）",
  modelTasks: () => [
    { id: "item", label: "要不要替你建事项", lane: "P1", onNoJudge: "run" },
    { id: "item-replay", label: "要不要替你建事项（回放）", lane: "P3" },
    { id: "item-settle:item-follow", label: "事项结算", lane: "P1" },
    { id: "item-deadline-check:assistant", label: "事项到期检查", lane: "P1" },
  ],
  // 名字都是核心原有的：存下的运行和改过的定时接着用。
  adopts: { runKinds: ["item-settle", "item-deadline-check"], schedules: ["item-digest", "item-provider-sync"] },
  // “今天”卡（today.ts）和临期预查卡（changes/deadline-check.ts）；外部回写的确认卡 item-provider-write 留在核心。
  askHandlers: ["items-notice-join", "today", "item-deadline-check"],
  consumers: consumers.filter(c => !lines.has(c.id)),
  ...data, ...http,
};
