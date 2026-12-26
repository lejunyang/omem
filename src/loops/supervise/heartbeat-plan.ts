import type { App } from "../../core/app.ts";
import { ingestChatIds } from "../../context/sources/ingest-plan.ts";
import { sceneThreshold } from "../../kernel/asks/decision-log.ts";
import type { DecisionPlan } from "../../kernel/asks/decision-plan.ts";

const instructions =
  "这是定期巡检前的预筛。材料里有本人关注或在等的事项，和上次巡检以来新增或变化的材料（标题和一小段内容；聊天给的是最新的一段）。判断这些新材料里有没有值得助手读一遍的：对方回复了本人在等的事、关注的项目有新进展或新阻塞、有人点名本人或给本人派了事、截止时间变了、和某个事项说的是同一件事。有任何一份可能是，就选“要看”。新材料都和这些事项无关（别的群的闲聊、系统通知、无关的文档），或者说的是本人此刻就在场、已经知道的事，选“不用看”。精读已读且什么都没留下的材料，除非它关系到列出的事项，否则不用看。拿不准选“要看”。";

// 原预筛只截每份材料的正文。事项、通知和附加信息各自保留原来的字段名和全文。
export const heartbeatContext = { items: null, preview: 160, sent: null, extra: null };
const related = { id: "related", type: "yesno", instructions, yes: "要看", no: "不用看" } as const;

export const heartbeatPlan = {
  task: "heartbeat-precheck",
  proposer: "heartbeat",
  label: "要不要起一次巡检",
  about: "每隔一阵助手会巡检一次新材料，看有没有该提醒你的。起之前先看一眼：答「不用看」就不起这一次，省下一轮模型，也不会有提醒。",
  outcomes: { no: "不巡检", yes: "巡检一次" },
  async plan(app: App): Promise<DecisionPlan> {
    return {
      task: this.task, scene: { name: "heartbeat", questionId: related.id },
      questions: [related],
      context: heartbeatContext,
      combine: { mode: "any", threshold: await sceneThreshold(app, "heartbeat", null) },
    };
  },
  async chatIds(app: App, sourceIds: string[]) {
    return ingestChatIds(app, sourceIds, true);
  },
};
