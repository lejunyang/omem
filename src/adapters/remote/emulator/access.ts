import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun } from "../../../kernel/agent/runs/read.ts";
import { createThread, getThread } from "../../../kernel/agent/session/threads.ts";
import { runUser } from "../../../kernel/identity/run-subjects.ts";
import { audit, can } from "../../../kernel/identity/permissions.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { owns, phones, type Phone } from "./sessions.ts";

export async function grant(app: App, p: Phone, access: Phone["access"]) {
  if (access === p.access) return;
  if (access !== "off") {
    if (!await can(app, p.userId, "ask.send")) throw denied();
    if (p.state.phase !== "ready" || !p.socket) throw new HttpError(409, "请等待 Android 启动");
    if (access === "direct" && [...phones(app).values()].some(q => q.userId === p.userId && q !== p && q.access === "direct"))
      throw new HttpError(409, "你已授权另一台模拟器接收私聊操作，请先收回那台的私聊授权");
    p.chat ??= (await createThread(app, { userId: p.userId, spaceId: p.spaceId, channel: "web", title: `Android · ${p.name}` })).id;
  }
  p.grantedAt = Date.now();
  p.access = access;
  await audit(app, p.userId, "emulator.access", p.id, { access });
}

const denied = () => new HttpError(403, "本次对话没有可操作的模拟器，请在模拟器页明确授权后重新提问");

/** The selection comes from the authenticated turn, never a device ID supplied by a model. */
async function forRun(app: App, userId: string, runId: string) {
  if (!await can(app, userId, "ask.send") || await runUser(app, runId) !== userId) throw denied();
  const run = await getRun(app, runId);
  if (run.kind !== "ask" || run.status !== "running" || run.parentId || run.trigger?.followUp || run.trigger?.via !== "chat" || run.trigger.by?.key !== `user:${userId}` ||
    !run.input.answer || typeof run.input.conversationId !== "string") throw denied();
  const thread = await getThread(app, run.input.conversationId);
  if (thread.userId !== userId || thread.status !== "active" || thread.settings.group) throw denied();
  const privateChat = /^lark(?::|$)/.test(thread.channel) && thread.settings.group === false && !!thread.key;
  const matches = [...phones(app).values()].filter(p => p.userId === userId && p.access !== "off" &&
    (privateChat ? p.access === "direct" : thread.channel === "web" && p.chat === thread.id));
  if (matches.length !== 1) throw denied();
  const p = await owns(app, userId, matches[0].id);
  if (Date.parse(run.createdAt) < p.grantedAt || run.spaceId !== p.spaceId || thread.spaceId !== p.spaceId) throw denied();
  return p;
}

export async function available(app: App, userId: string, turn?: Pick<ToolContext, "runId">) {
  if (![...phones(app).values()].some(p => p.userId === userId && p.access !== "off")) return false;
  if (!turn) return true;
  try { return !!turn.runId && !!await forRun(app, userId, turn.runId); }
  catch { return false; }
}

export async function target(ctx: ToolContext) {
  if (!ctx.runId || ctx.peer || ctx.incomingWork || ctx.boardAccess) throw denied();
  const p = await forRun(ctx.app, ctx.userId, ctx.runId);
  if (ctx.spaceId !== p.spaceId || (ctx.spaces && !ctx.spaces.includes(p.spaceId)) || (ctx.writable && !ctx.writable.includes(p.spaceId))) throw denied();
  return p;
}
