import { z } from "zod";
import { moduleDef } from "../../../../kernel/tools/registry.ts";
import { getRun } from "../../../../kernel/agent/run/runs.ts";
import { OWNER } from "../../../../core/users.ts";
import { HttpError } from "../../../../core/util.ts";
import { canRead, space, runThread } from "../../../../kernel/tools/scope.ts";
import { one } from "../../../../core/db.ts";
import { runLarkChat } from "../../../../kernel/tools/turn.ts";

const def = moduleDef("lark");

export function registerLarkChatHistoryTool() {
  def({
    name: "lark_chat_history",
    write: false,
    description:
      "以机器人身份读这个会话里更早的飞书消息（群或其中一个话题），补上机器人进群前、或采集没看到的上下文；读到的消息记进这个群的材料，返回可引用的行号。有人只说“看下群里的问题”“看下这个”时，先用它读话题或群里前面的消息再回答。默认读本次会话所在的群；本人的运行可以指定别的群（机器人要在群里）。群记录在本次运行读不到的空间时也能读这一轮所在的群，只是不带行号，引用时写谁在什么时候说的。",
    schema: z.object({
      topic_id: z.string().regex(/^omt_[0-9a-z]+$/).optional().describe("只读这个话题（上下文里 `话题 omt_…` 的 id）；不填读整个群"),
      cursor: z.string().max(500).optional().describe("上一次返回的 cursor：接着往前读"),
      limit: z.number().int().min(1).max(50).optional().describe("条数，默认 30"),
      chat_id: z.string().regex(/^oc_[0-9a-f]+$/).optional().describe("只有本人的运行能指定：别的群的 chat_id"),
    }),
    handler: async (ctx, a) => {
      const r = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      const guest = r?.kind === "guest";
      const own = guest ? String(r!.input.chatId ?? "") : await runLarkChat(ctx);
      let chat = own;
      if (a.chat_id && a.chat_id !== chat) {
        if (guest || ctx.userId !== OWNER) throw new HttpError(403, "只能读本次会话所在的群");
        chat = a.chat_id;
      }
      if (!chat) throw new HttpError(400, "这次运行不在飞书群里；本人的运行可以用 chat_id 指定群");
      const { chatRecordSpace, readChatHistory } = await import("../bot/lark-bot-history.ts");
      // Another chat's record must be in a space this run reads. The run's own chat it reads anyway: a member
      // asking in a group kept under the owner's (or another member's) personal space sees these messages in
      // Feishu already. Those lines are given without `src:` references the run could not open.
      const recordSpace = await chatRecordSpace(ctx.app, chat);
      const citable = await canRead(ctx, recordSpace);
      if (!citable && chat !== own) await space(ctx, recordSpace);
      const { botOfChannel, withBot } = await import("../bot-context.ts");
      const conv = guest ? null : await runThread(ctx);
      const channel = conv ? (await one<{ channel: string }>(ctx.app.db, "select channel from conversations where id = ?", conv))?.channel : undefined;
      const bot = guest ? (r!.input.bot as string | undefined) ?? "main" : botOfChannel(channel);
      const { larkClientFor } = await import("../messages/lark-send.ts");
      const page = await readChatHistory(ctx.app, larkClientFor(bot), { chatId: chat, topicId: a.topic_id, cursor: a.cursor, limit: a.limit });
      if (!page.lines.length) return page.note ?? "没有更早的消息";
      const kept = page.lines.filter((l) => l.line !== null).length;
      return [
        !kept ? `读到 ${page.lines.length} 条${a.topic_id ? `（话题 ${a.topic_id}）` : ""}。按这个群的采集设置没有记进材料，不能写 src 引用：引用时写谁在什么时候说的`
          : citable ? `读到 ${page.lines.length} 条${a.topic_id ? `（话题 ${a.topic_id}）` : ""}，已记进材料 ${page.sourceId}；引用：[文字](src:${page.sourceId}#L行-L行)`
          : `读到 ${page.lines.length} 条${a.topic_id ? `（话题 ${a.topic_id}）` : ""}。这个群的记录在本次运行读不到的空间里，不能写 src 引用：引用时写谁在什么时候说的`,
        ...page.lines.map((l) => l.line === null ? `（没有记进材料）${l.text}` : citable ? `${l.in ? `src:${l.in}#` : ""}L${l.line} ${l.text}` : l.text),
        page.cursor ? `更早的还有：cursor=${page.cursor}` : "没有更早的了",
      ].join("\n");
    },
  });
}
