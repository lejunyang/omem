import type { AskRenderer } from "./index.ts";
import type { ListenContext } from "../../../../../loops/intake/listen.ts";
import type { MeetingRow } from "../../../../../loops/intake/channel-points.ts";
import type { DraftPayload } from "../../../../../loops/intake/meeting-answers.ts";
import { one } from "../../../../../core/db.ts";
import { truncate } from "../../../../../core/util.ts";
import { buildCard, decidedBlocks, type CardBlock, type CardSpec } from "../../messages/lark-send.ts";

const topicOf = (row: Pick<MeetingRow, "topic">) => row.topic.trim();
type DraftState = "sent" | "skipped" | "paused" | "gone" | "held";
function cardSpec(c: ListenContext, row: MeetingRow, decided?: { color: string; blocks: CardBlock[] }): CardSpec {
  const topic = topicOf(row) || "无标题";
  const away = row.owner_in === 0;
  const blocks: CardBlock[] = [
    {
      fields: [
        { label: "会议", value: topic },
        { label: "会议号", value: row.meeting_no ?? "—" },
        { label: "关注", value: c.name },
        ...(row.chat_name ? [{ label: "发起", value: `${row.started_by || "有人"}在「${row.chat_name}」` }] : []),
      ],
    },
  ];
  if (decided) return { title: `会议「${topic}」`, color: decided.color, blocks: [...blocks, ...decided.blocks] };
  blocks.push({ markdown: away ? "你不在会上。我进去替你听，按这个关注的说明记下有关的事，会后把纪要发给你。" : "我进去旁听，会上不打扰你，记下和你、和这个关注有关的事，会后把纪要发给你。" });
  blocks.push({ buttons: [{ text: "进会旁听", value: "join", style: "primary" }, { text: "这次不用", value: "skip" }, { text: "这个会以后不用问", value: "never" }] });
  blocks.push({ note: "只有你能看到这张卡片。机器人入会后所有参会人都能看到它；会议要打开「AI 纪要」并允许智能体加入。" });
  return { title: row.chat_name ? `「${row.chat_name}」在开会，要我进去听吗？` : `会议「${topic}」，要我进去旁听吗？`, color: "blue", blocks };
}

export function draftAnswerCard(d: DraftPayload, state?: DraftState, decided?: { at?: string; timeZone?: string; result?: string }) {
  const proactive = d.kind === "proactive";
  const blocks: CardBlock[] = proactive
    ? [
        { fields: [{ label: "会议", value: d.topic || "无标题" }] },
        { markdown: `**会上提到**\n${truncate(d.question, 600)}` },
        ...(d.basis ? [{ markdown: `**查到的**\n${d.basis}` }] : []),
        { markdown: `**可以发到会里的**${d.bot ? `（以「${d.botName}」发到会中聊天，所有参会人可见）` : ""}\n${d.answer}` },
      ]
    : [
        { fields: [{ label: "会议", value: d.topic || "无标题" }, { label: "谁问的", value: d.asker }] },
        { markdown: `**问题**\n${truncate(d.question, 600)}` },
        { markdown: `**拟回答**（以「${d.botName}」发到会中聊天，所有参会人可见）\n${d.answer}` },
      ];
  if (!state) {
    if (d.bot) blocks.push({ buttons: [{ text: "发到会里", value: "send", style: "primary" }, { text: proactive ? "不用" : "不发", value: "skip" }, { text: "这场会不再回答", value: "pause", style: "danger" }] });
    const reach = d.by === "guest" ? "只读了会议所在的空间和你对访客开放的空间" : "主助手按你的权限查的，发出前看一眼有没有不该在会上说的";
    blocks.push({ note: `${proactive ? (d.bot ? "旁听时主动查的。" : "旁听时主动查的；会里没有机器人，只给你看。") : ""}${proactive ? "" : `${reach} · `}运行 ${d.runId}` });
    return { title: proactive ? "会上提到的，我查了一下" : "会里有人问机器人，要发这个回答吗？", color: proactive ? "turquoise" : "blue", blocks };
  }
  const verdict = { sent: "已发到会里", skipped: "没有发", paused: "没有发，这场会不再回答", gone: "会议已经结束，没有发", held: "没有发" }[state];
  blocks.push(...decidedBlocks({ verdict, ...(state === "gone" ? {} : { by: "本人", at: decided?.at, timeZone: decided?.timeZone }), result: decided?.result, plain: true }));
  return { title: proactive ? `会议「${d.topic || "无标题"}」上查到的` : `会议「${d.topic || "无标题"}」的回答`, color: state === "sent" ? "green" : "grey", blocks };
}

/** Exact card faces; the business supplies facts and the decision, never Feishu blocks. */
export function renderIntakeCard(purpose: string, data: Record<string, unknown>): Record<string, unknown> {
  const c = data.c as ListenContext;
  const decided = data.decided as Parameters<typeof decidedBlocks>[0];
  switch (purpose) {
    case "listen-meeting": return buildCard(cardSpec(c, data.row as MeetingRow, data.decision as Parameters<typeof cardSpec>[2]));
    case "listen-meeting-result": return data.row && c
      ? buildCard(cardSpec(c, data.row as MeetingRow, { color: String(data.color), blocks: decidedBlocks({ ...decided, plain: true }) }))
      : buildCard({ title: "这张卡片过期了", color: "grey", blocks: decidedBlocks(decided) });
    case "meeting-answer": return buildCard(draftAnswerCard(data.d as DraftPayload, data.state as DraftState | undefined, data.decided as Parameters<typeof draftAnswerCard>[2]));
    case "meeting-answer-build": return buildCard(data.spec as CardSpec);
    case "meeting-answer-spec": return draftAnswerCard(data.d as DraftPayload, data.state as DraftState | undefined, data.decided as Parameters<typeof draftAnswerCard>[2]);
    default: throw new Error(`没有这个关注卡面：${purpose}`);
  }
}

const render: AskRenderer = (app, ask) => {
  if (ask.result) return JSON.parse(ask.result) as Record<string, unknown>;
  const context = JSON.parse(one<{ context: string }>(app.db, "select context from asks where id=?", ask.id)!.context) as Record<string, unknown>;
  if (ask.status === "cancelled") return buildCard({ title: "这张卡片过期了", color: "grey", blocks: decidedBlocks({ verdict: ask.lapsed ?? "这张卡片过期了" }) });
  return renderIntakeCard(ask.handler!, context.face as Record<string, unknown>);
};
export const renderers = new Map<string, AskRenderer>(["listen-meeting", "meeting-answer"].map(name => [name, render]));
