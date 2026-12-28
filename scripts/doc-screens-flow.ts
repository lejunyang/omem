import type { App } from "../src/core/app.ts";
import { upsertItem } from "../src/context/items/store.ts";
import { createRun } from "../src/kernel/agent/run/runs.ts";
import { createAsk } from "../src/kernel/asks/asks.ts";
import { reportStage, startFlow } from "../src/loops/flows/engine.ts";
import { getStage } from "../src/loops/flows/store.ts";
import { flowQuestionCard } from "../src/loops/flows/stages/dependencies.ts";

/** A real stage and a child with an inert question. No installation handler, package download or grant. */
export async function seedFlowDecision(app: App, spaceId: string) {
  const item = await upsertItem(app, undefined, { spaceId, kind: "todo", title: "部分退款改造 · 前端复审" }, "user");
  await startFlow(app, item.id, { name: "变更复审", stages: [
    { id: "prepare", name: "准备评审环境", by: { run: {} }, note: "按仓库指定的版本准备依赖。", effect: "local", fixed: false },
    { id: "review", name: "核对改动", by: "wait", note: "核对按商品行退款的计算结果。", fixed: false },
    { id: "share", name: "分享结论", by: "owner", fixed: false },
  ] }, { actor: "owner", userId: item.userId });
  const parentId = (await getStage(app, item.id, "prepare")).control.runId!;
  const job = await createRun(app, { kind: "agent", spaceId, parentId, userId: item.userId, title: "前端复审", input: { itemId: item.id } });
  const question = [
    "商城前端需要 `workkit 2.4.0`。确认后安装 `@example/workkit@2.4.0`，再按项目要求运行 `workkit install`。",
    "只安装到独立目录，不改默认版本。仓库或全局授权也适用于有交办权限的成员。换工具、来源、版本要求或安装动作时会重新询问。",
  ].join("\n\n");
  const stageCard = await flowQuestionCard(app, job, item.userId, "等你批准安装", question);
  if (!stageCard) throw new Error("演示阶段没有关联到提问");
  const ask = await createAsk(app, { userId: item.userId, runId: job.id, question, allowText: false,
    options: ["只允许这次", "允许这个仓库", "允许所有仓库", "不允许"].map(label => ({ label })), context: { stageCard } });
  await reportStage(app, item.id, "prepare", { state: "blocked", note: "按仓库指定的版本准备依赖，批准后原复审继续。", waitingOn: "你确认安装", wait_for: job.id },
    { actor: "assistant", userId: item.userId, runId: parentId });
  return { item, ask };
}
