import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { HttpError } from "../../../../core/util.ts";
import { findUser } from "../../../../core/users.ts";
import { isOwner } from "../../../../kernel/identity/permissions.ts";
import { getRun, runUser, setRunOutput } from "../../../../kernel/agent/run/runs.ts";
import { messagesById } from "../../../../kernel/agent/session/threads.ts";
import { personOfMessage } from "../../../../kernel/agent/session/person-sessions.ts";
import type { ToolContext } from "../../../../kernel/tools/context.ts";
import { runSendFile } from "../../../../kernel/tools/files.ts";
import { ownTurn, runLarkChat } from "../../../../kernel/tools/turn.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { larkClientFor, larkOwnerOpenId, sendLark } from "../messages/lark-send.ts";
import type { LarkTargetArgs } from "./delivery.ts";

// A private challenge is separate from the answer. Never give the model a new
// chat destination or use the thread's creator as the requesting person.
async function recipient(ctx: ToolContext, id: string) {
  const { app, userId } = ctx;
  const { kind, input, status } = await getRun(app, id);
  const chat = await runLarkChat(ctx);
  const user = await findUser(app, userId);
  if (kind !== "ask" || status !== "running" || ctx.actor !== "agent" || ctx.role !== "assistant" ||
      ctx.shadow || ctx.view || ctx.larkDraft || ctx.approved || !chat || ctx.larkChats === undefined ||
      (ctx.larkChats && !ctx.larkChats.includes(chat)) || !user || user.disabledAt || user.status !== "active" ||
      await runUser(app, id) !== userId || ctx.commandHomeUser !== userId || !await ownTurn(ctx) ||
      typeof input.conversationId !== "string" || !Array.isArray(input.messageIds))
    throw new HttpError(403, "登录码只在提问人用自己账号发起的飞书问答中私发，不能发到群里");
  const bot = ctx.larkBot ?? "main";
  const target = await isOwner(app, userId) ? larkOwnerOpenId(app, bot) : bot === "main" ? await larkOpenIdOf(app, userId) : undefined;
  const messages = await messagesById(app, input.conversationId, input.messageIds);
  if (!target?.startsWith("ou_") || !messages.length || messages.length !== input.messageIds.length ||
      !messages.every(m => m.role === "user" && !m.meta.wake && !m.meta.speaker && m.meta.externalId &&
        personOfMessage(m.meta) === userId && m.meta.larkSenderId === target))
    throw new HttpError(403, "无法核实提问人的飞书私聊身份，不发送登录码");
  return { userId: target, bot };
}

const sending = new Set<string>();
type Delivery = { until: number; sent: string[] };

export async function sendLoginQr(ctx: ToolContext, a: LarkTargetArgs & { path: string }) {
  if (Object.keys(a).some(k => k !== "path" && k !== "user_id"))
    throw new HttpError(400, "私发登录码只填 path 和 user_id，不能指定其他收件人或回复目标");
  const id = ctx.runId;
  if (!id) throw new HttpError(403, "私发登录码需要正在进行的飞书问答");
  const target = await recipient(ctx, id);
  if (sending.has(id)) throw new HttpError(409, "上一张登录码还在发送，请等回执");
  sending.add(id);
  try {
    const state = (await getRun(ctx.app, id)).output.larkLoginQr as Delivery | undefined;
    const { until, sent } = state ?? { until: Date.now() + 300_000, sent: [] };
    if (Date.now() >= until || sent.length >= 3) throw new HttpError(409, "本轮登录码已到时限或已发三张，停止刷新");
    const path = await runSendFile(ctx, a.path);
    if (statSync(path).size > 1024 * 1024) throw new HttpError(400, "登录码图片不能超过 1 MB");
    const image = readFileSync(path);
    if (!image.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) || image.toString("ascii", 12, 16) !== "IHDR")
      throw new HttpError(400, "登录码只接受 PNG 图片");
    const digest = createHash("sha256").update(image).digest("hex");
    if (sent.includes(digest)) return "这张登录码已经私发，未重复发送";
    const uploaded = await larkClientFor(target.bot).im.image.create({ data: { image_type: "message", image } });
    if (!uploaded?.image_key) throw new HttpError(502, "登录码上传失败，未发送");
    if (Date.now() >= until || (await recipient(ctx, id)).userId !== target.userId) throw new HttpError(409, "登录超时或提问人已变化，未发送");
    const result = await sendLark({ ...target, runId: id }, { image: uploaded.image_key });
    await setRunOutput(ctx.app, id, { larkLoginQr: { until, sent: [...sent, digest] } });
    return `已向提问人私发登录码（第 ${sent.length + 1}/3 张）${result.messageId}`;
  } finally {
    sending.delete(id);
  }
}
