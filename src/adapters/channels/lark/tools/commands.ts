import { seqFlatMap } from "../../../../core/seq.ts";
import { basename } from "node:path";
import { z } from "zod";
import type { ToolContext } from "../../../../kernel/tools/context.ts";
import { getRun } from "../../../../kernel/agent/run/runs.ts";
import { one } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { moduleDef } from "../../../../kernel/tools/registry.ts";
import { canRead } from "../../../../kernel/tools/scope.ts";
import { readerOf } from "../../../../kernel/tools/turn.ts";
import { runVisibleFile } from "../../../../kernel/tools/files.ts";
import { requireLarkConnection, featureGate, larkCommand, commandFeature, ownerDocGate } from "./documents.ts";
import { readerChats, readerAccess } from "../../../../kernel/identity/chat-readers.ts";
import { requireBoardLarkMessages, boardLarkCommand } from "../board-lark-read.ts";
import { getSource } from "../../../../context/sources/store.ts";
import { requireReadable } from "../../../../kernel/identity/visibility.ts";
import { storedPath } from "../../../../kernel/db/stored-files.ts";
import { noteRuleWrite, recordIdsIn } from "../../../../loops/rules/own-writes.ts";
import { hiddenAddresses } from "../../../../kernel/identity/visibility/private.ts";

const def = moduleDef("lark");

/** A chat its person keeps 仅私下 is not read again straight from Feishu for an answer others hear (kernel/identity/visibility/private.ts). */
async function requireOwnChats(ctx: ToolContext, named: string) {
  const ids = (prefix: string) => [...new Set(named.match(new RegExp(`\\b${prefix}_[A-Za-z0-9]+`, "g")) ?? [])];
  const of = await seqFlatMap(ids("om"), async (id) => (await one<{ chat_id: string }>(ctx.app.db, "select chat_id from lark_messages where message_id = ?", id))?.chat_id ?? []);
  if ((await hiddenAddresses(ctx.app, ctx.userId, [...new Set([...ids("oc"), ...of])].map((c) => `lark:${c}`), ctx.larkUserId)).size) throw new HttpError(403, "这个会话设成了仅私下：只在和本人私聊、在网页里问时能读，这里不能用");
}

/** A message's attachment as omem keeps it (channels/lark-message-files.ts), in words the agent acts on. */
async function messageFileText(ctx: ToolContext, messageId: string, key?: string) {
  await featureGate(ctx, "messages");
  await requireOwnChats(ctx, messageId);
  const { messageFile } = await import("../messages/lark-message-files.ts");
  // A chat Feishu says they are in (auth/chat-readers.ts), from where their history there starts.
  const reader = ctx.incomingWork ? null : readerOf(ctx);
  const f = await messageFile(ctx.app, messageId, key, {
    user: ctx.userId, space: (id) => canRead(ctx, id), chat: (id) => !!ctx.larkChats?.includes(id),
    reader: reader ? async (chat, at) => { const chats = await readerChats(ctx.app, reader); if (!chats.has(chat)) return false; const since = chats.get(chat); return since == null || (at != null && at >= since); } : undefined,
    archivedSpace: ctx.incomingWork ? await requireBoardLarkMessages(ctx, [messageId]) : undefined,
    writable: ctx.boardAccess ? [] : ctx.writable,
  });
  if (f.sourceId) {
    const s = await getSource(ctx.app, f.sourceId);
    // The chat's attachment, filed in a space this run does not read: the run is in that chat, or Feishu says its user is.
    const ofChat = !await canRead(ctx, s.spaceId) && (ctx.larkChats?.includes(f.chatId) || (reader && await readerAccess(ctx.app, reader, f.sourceId)));
    if (!ofChat) {
      await requireReadable(ctx.app, ctx.userId, f.sourceId);
      if (!await canRead(ctx, s.spaceId)) throw new HttpError(403, "附件材料不在本次任务能读的空间内");
    } else if (s.visibility === "restricted" || s.visibility === "private") throw new HttpError(403, "附件材料被设为受限，不能读");
    const original = (s.meta as { original?: string }).original;
    const path = s.kind === "image" && original ? await storedPath(ctx.app, original) : null;
    return s.kind === "image"
      ? `「${f.name}」是图片，已保存为材料 src:${f.sourceId}。${path ? `用你的图片工具打开 ${runVisibleFile(ctx, path, basename(path))} 看。` : "read_source 给出原始文件的路径，用你的图片工具看。"}`
      : `「${f.name}」已保存为材料 src:${f.sourceId}，用 read_source(source="${f.sourceId}") 读正文；引用时写 src:${f.sourceId}。`;
  }
  if (f.media) return `「${f.name}」是视频或音频：omem 只保存了文件（${f.path && runVisibleFile(ctx, f.path)}），不转写、不抽帧，读不到里面说了什么或画面内容；需要的话请发的人给文字说明。`;
  return `「${f.name}」已下载到 ${f.path && runVisibleFile(ctx, f.path)}，omem 读不了它的正文${f.unreadable ? `（${f.unreadable}）` : ""}；可以用你自己的工具打开这个文件。`;
}

export function registerLarkCommandTools() {
  def({
    name: "lark_message_file",
    description:
      "读飞书消息里的附件（文件、图片、视频、音频）：给出 omem 保存的那一份。采集时已经存成材料的直接给材料 id；还没下载过的先下载，存进这个群所在的空间再给（群里的人按飞书的成员名单都能读到）。message_id 填 om_ 开头的消息 id；一条消息有几个附件时用 file_key（file_ 或 img_ 开头）指定。拿到材料 id 后用 read_source 读正文；视频和音频只保存文件，读不到内容。lark-cli 的 im +messages-resources-download 会写本地文件，lark_read 里也会改走这里。",
    schema: z.object({ message_id: z.string().regex(/^om_[\w-]+$/, "message_id 是 om_ 开头的飞书消息 id"), file_key: z.string().regex(/^(file|img)_[\w-]+$/).optional() }),
    handler: (ctx, a) => messageFileText(ctx, a.message_id, a.file_key),
  });

  def({
    name: "lark_read",
    write: false,
    description:
      "以当前飞书个人身份运行一条只读的 lark-cli 命令，读飞书的表格、多维表格、幻灯片、云空间文件和评论、Markdown 文件、知识库、任务、日历、邮件、聊天记录、会议与妙记、通讯录、OKR、审批等。只放行 lark-cli 自己标为 read 的命令（--help 里的 Risk）。先读官方说明：command=[\"skills\", \"read\", \"lark-sheets\"]（或 lark-base、lark-task、lark-drive……，带 references/… 读附带文件），[\"schema\", \"<服务.资源.方法>\"] 看参数，[\"<域>\", \"--help\"] 看命令列表。说明里的 `lark-cli <命令> --as user` 在这里写成 command 数组、去掉 lark-cli 和 --as。做法见技能 lark-suite。",
    schema: z.object({ command: larkCommand }),
    handler: async (ctx, a) => {
      await requireLarkConnection(ctx, commandFeature(a.command));
      await requireOwnChats(ctx, JSON.stringify(a.command));
      const { command, onNextPage } = ctx.incomingWork ? await boardLarkCommand(ctx, a.command, ctx.incomingWork.chatPages) : { command: a.command };
      // Saving a message's attachment is a write to lark-cli (it writes a file): omem's own copy instead.
      const download = (await import("../messages/lark-message-files.ts")).resourceDownload(command);
      if (download) return messageFileText(ctx, download.messageId, download.key);
      const c = await import("../lark-cli-tools.ts");
      return c.larkRead(ctx.app, command, onNextPage);
    },
  });

  def({
    name: "lark_write",
    description:
      "以当前飞书个人身份运行一条写入的 lark-cli 命令：表格（sheets）、多维表格（base）、幻灯片（slides）、云空间 Markdown 文件（markdown）、任务（task）、文档里的画板（whiteboard），以及给文档、表格等加评论或标记解决（drive 的评论命令）。只在本人要求时用。target 填要改的那个文件的链接（命令里必须改的就是它；写画板时填画板所在文档的链接，命令里的 --whiteboard-token 要是这篇文档里的画板）；新建到本人云空间根目录时可不填。本人自己的文件直接写；别人的文件和任务（会通知到负责人和关注人）先请本人批准，批准按文件复用（换轮、换会话和失败重试不再问），首次可用 approval_targets 一次列出本次要改的全部文件。高风险操作（删除、清空等）、文档正文（用 lark_doc_update）、消息、邮件和日程不能用。写前先用 lark_read 读官方说明和当前内容；写后再读一次核对。",
    write: true,
    schema: z.object({
      command: larkCommand,
      target: z.string().optional().describe("要改的文件链接（/sheets/、/base/、/slides/、/file/、/wiki/，评论和写画板时是那篇文档）；新建到某个文件夹时填文件夹链接"),
      summary: z.string().min(1).max(500).describe("给本人看的一两句：改什么、为什么，不贴原始参数"),
      approval_targets: z.array(z.string().min(1)).min(1).max(20).optional().describe("首次审批时列出本次要改的全部文件链接，一次批准"),
    }),
    handler: async (ctx, a) => {
      const c = await import("../lark-cli-tools.ts");
      const path = await c.checkWrite(a.command);
      await requireLarkConnection(ctx, commandFeature(a.command, true));
      const target = await c.writeTarget(ctx.app, a.command, a.target);
      c.checkTouches(a.command, target);
      const targets = [target];
      for (const t of a.approval_targets ?? []) {
        if (t === a.target) continue;
        const other = await c.writeTarget(ctx.app, a.command, t);
        if (!targets.some((x) => x.key === other.key)) targets.push(other);
      }
      const scope = { documents: targets.map((t) => t.key), commands: ["write"] };
      const note = `批准范围：以上${target.key === "task" ? "飞书任务的创建、修改和指派" : "文件的写入"}，包括后续对话中的修改和失败重试；高风险操作、其他文件需另行批准。`;
      const wait = await ownerDocGate(ctx, "lark_write", a, `修改：\n${targets.map((t) => `- ${t.label}`).join("\n")}\n\n改动摘要：${a.summary}\n首次操作：${path.join(" ")}`, targets.every((t) => t.personal), scope, note);
      if (wait) return wait;
      // A run a rule started writes back into the document the rule watches: note it, so the change it
      // causes does not fire that rule again (rules/own-writes.ts).
      const ruleId = ctx.runId ? (((await getRun(ctx.app, ctx.runId)).input.rule as { id?: string } | undefined)?.id) : undefined;
      const written = ruleId
        ? async (output: string) => {
            const tokens = [...target.tokens, ...a.command.flatMap((x) => [...x.matchAll(/\/(?:sheets|base|wiki|docx|docs|file|slides)\/([A-Za-z0-9]+)/g)].map((m) => m[1]))];
            await noteRuleWrite(ctx.app, tokens, { ruleId, runId: ctx.runId!, records: recordIdsIn(...a.command, output) });
          }
        : undefined;
      return `已执行（${path.join(" ")}，${target.label}）：\n${await c.larkWrite(ctx.app, a.command, path, written)}\n写后用 lark_read 读一次核对。`;
    },
  });
}
