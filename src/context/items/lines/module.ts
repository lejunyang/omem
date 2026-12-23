// 工作线模块（docs/v2/restructure/context.md，N10b）：线的工具、工作页和线的页的接口、线的三种卡
// （下一步、线的提议、要不要结束）、看线和线收尾的运行、items.lines 消费者和 lines 种类。它要事项模块：事项关掉时跟着关。
// 留在事项里的：线本身是 items 里的行，树、状态、时间线和下一步（item_next，事项自己提的一步和提醒卡上的一步也用它）
// 都不动；共用的 list_items / read_item / upsert_item 照常。关着时巡检里共同的线（./heartbeat.ts）、线的观察和收尾
// （changes/lifecycle.ts）、单独的下一步卡（work/lines.ts lineNextDue）、“今天”卡里线的几段（today.ts）在入口判断，
// 返回空；排队的看线和收尾运行（输入带 lineState）由 worker 取消。
// 部件只引入类型和常量：工具由 ../tools/lines.ts 自己登记，经 src/app/module-code.ts 加载；接口实现在 ../work/work-http.ts。
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { consumers } from "../consumers.ts";
import { http } from "./http.ts";

export const linesModule: ModuleManifest = {
  id: "lines",
  label: "工作线",
  description: "工作线的现状、下一步、共同的线、观察和收尾，和工作页；关掉后事项照常，线的数据留着",
  requires: ["items"],
  // 下一步卡（work/lines.ts）、旧的线的提议卡（work/lines.ts）、要不要结束这条线（changes/lifecycle.ts）。
  askHandlers: ["line-next", "line-propose", "line-end"],
  // 看一条线的现状（loops/intake/listen-assist.ts）和线结束后的收尾（changes/lifecycle.ts queueWrapUp）都是 agent 运行，
  // 输入里带 lineState。下一步的运行（lineNext）事项也用，不算在这里。
  runInputKeys: ["lineState"],
  toolGroups: [
    { id: "lines", capability: "items.edit", label: "共同的线的跟进人、近况和拆分", doc: "items", tools: ["line_people", "read_line_overview", "propose_breakdown"] },
  ],
  consumers: consumers.filter(c => c.id === "items.lines"),
  ...http,
};
