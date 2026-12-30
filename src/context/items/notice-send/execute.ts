import type { App } from "../../../core/app.ts";
import { one, run, withinTx } from "../../../core/db.ts";
import { HttpError, json } from "../../../core/util.ts";
import { createRun, runUser, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { addRunEvent } from "../../../kernel/agent/runs/events.ts";
import { createAsk, registerAskHandler, setAskResult } from "../../../kernel/asks/asks.ts";
import { notify, type Notification } from "../../../kernel/asks/notify.ts";
import { digest } from "../../../kernel/agent/commands/operation-policy.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { addItemEvent, getItem, type Item } from "../store.ts";
import { recordAttempt } from "../tracking/groups/state.ts";
import { prepareSend } from "./plan.ts";

const JOIN = "items-notice-join";
type Approval = { operation: string; option: number; runId: string; started?: boolean; ask?: string; consent?: boolean };
type Stored = { user_id: string; context: string; at: string };

async function stored(app: App, id: string) {
  const row = await one<Stored>(app.db, "select user_id,context,at from notifications where id=?", id);
  if (!row) throw new HttpError(404, "原提醒已不存在");
  const n = json<Notification & { sendApproval?: Approval; replacedBy?: string }>(row.context, {} as Notification);
  return { ...row, n };
}

async function saveApproval(app: App, id: string, current: Awaited<ReturnType<typeof stored>>, approval: Approval) {
  const next = JSON.stringify({ ...current.n, sendApproval: approval });
  const updated = await run(app.db, "update notifications set context=? where id=? and user_id=? and context=?", next, id, current.user_id, current.context);
  if (!updated.changes) throw new HttpError(409, "这张卡片刚刚有变化，请看最新状态");
}

async function queue(app: App, item: Item, id: string) {
  return createRun(app, { userId: item.userId, spaceId: item.spaceId, kind: "items-notice-send", title: `群提醒「${item.title}」`,
    lane: `notice-send:${id}`, input: { notificationId: id, itemId: item.id, spaces: [item.spaceId] } });
}

export async function approveSend(app: App, item: Item, id: string, option: number) {
  return withinTx(app.db, async () => {
    const current = await stored(app, id);
    const { n } = current;
    if (current.user_id !== item.userId || n.entityId !== item.id || n.feedback || n.replacedBy || n.sendApproval || !n.options?.[option]?.send)
      throw new HttpError(409, "这张卡片已经处理过或失效了");
    const job = await queue(app, item, id);
    const approval: Approval = { option, runId: job.id, operation: digest([item.id, item.spaceId, n.options[option].send]) };
    await saveApproval(app, id, current, approval);
    await audit(app, item.userId, "items.notice-send", id, approval);
    return job.id;
  });
}

registerAskHandler(JOIN, async (app, ask, ctx) => {
  const id = String(ctx.notificationId);
  await withinTx(app.db, async () => {
    const current = await stored(app, id);
    const { n, user_id } = current;
    const a = n.sendApproval;
    const invite = a && n.options?.[a.option]?.send?.invite;
    if (!a || a.ask !== ask.id || a.consent !== undefined || invite?.mode !== "ask" || invite.user !== ask.userId)
      throw new HttpError(409, "这次代拉请求已经失效");
    const item = await getItem(app, n.entityId!);
    if (item.userId !== user_id) throw new HttpError(409, "事项已转交");
    const consent = ask.choice === 0;
    const next = await queue(app, item, id);
    await saveApproval(app, id, current, { ...a, consent, runId: next.id, started: false });
    await setAskResult(app, ask.id, consent ? "已同意这一次邀请，助手会复核群和权限。" : "已拒绝，不会用你的身份邀请。");
  });
}, (_app, ask, _ctx, by) => {
  if (ask.userId !== by) throw new HttpError(403, "只有被问的成员可以决定");
});

export async function runNoticeSend({ app, run: job }: Pick<RunContext, "app" | "run">) {
  const id = String(job.input.notificationId), user = await runUser(app, job.id);
  const current = await stored(app, id);
  const { n, user_id, at } = current, a = n.sendApproval;
  const saved = a && n.options?.[a.option]?.send;
  if (!saved || !a || a.runId !== job.id || user !== user_id || n.entityId !== job.input.itemId)
    throw new HttpError(403, "找不到本人确认的群提醒");
  // A worker restart or manual retry must never replay an invitation or an uncertain send.
  if (a.started) return { summary: "这次发送已经执行过或中途断开，请核实群记录，不重复发送" };
  await saveApproval(app, id, current, { ...a, started: true });
  let joined = false, sent = false, summary: string;
  try {
    if (a.consent === false) throw new Error("成员没有同意代拉");
    if (Date.now() - Date.parse(at) > 86_400_000 || n.replacedBy || digest([n.entityId, job.spaceId, saved]) !== a.operation)
      throw new Error("提醒已过期或被更新，请重新确认");
    const { ctx, send, tools, port, channel, item, plan } = await prepareSend(app, user, n.entityId!, n.sourceRefs ?? [],
      { chat_id: saved.chat, text: saved.text, mentions: saved.mentions.map(m => m.id) }, job.id, saved);
    if (item.spaceId !== job.spaceId) throw new Error("事项空间已变化");
    const invite = plan.invite;
    if (invite?.mode === "ask" && !a.ask) {
      const link = await port.mayInvite(app, invite.user) ? null : await port.authorizeLink(app);
      await withinTx(app.db, async () => {
        const ask = await createAsk(app, { userId: invite.user, runId: null, allowText: false, options: [{ label: "同意这一次" }, { label: "不用" }],
          question: `允许用你的飞书身份把 omem 主机器人拉进「${plan.name}」吗？只拉这一个机器人。进群后机器人会发一条群提醒，不会以你的身份发消息。${link ? "请先授权拉人进群，再确认这一次邀请。" : ""}`,
          ...(link && { ui: { links: [{ text: "授权拉人进群", url: link }] } }),
          context: { handler: JOIN, notificationId: id } });
        await saveApproval(app, id, await stored(app, id), { ...a, started: true, ask: ask.id });
      });
      return { summary: `正在等${invite.name}同意代拉，尚未发群消息` };
    }
    if (invite) {
      if (invite.mode === "ask" && (!a.consent || !await port.mayInvite(app, invite.user) || (await port.look(app, invite.user, plan.chat))?.name !== plan.name))
        throw new Error("未能确认代拉成员仍在这个群里");
      let result: "joined" | "pending" | "failed" = "failed";
      try {
        result = await port.invite(app, invite.user, plan.chat);
      } finally {
        const detail = { via: "notice", runId: job.id, item: item.id, actingAs: invite.user, chatId: plan.chat, result };
        if (invite.mode === "tracking") await recordAttempt(app, { id: plan.chat, name: plan.name, space: item.spaceId, items: [item] }, invite.user, result);
        else await audit(app, invite.user, "lark.invite-own-bot", plan.chat, detail);
        await addRunEvent(app, job.id, "status", { ...detail, text: `邀请主机器人进群（${invite.name}）：${result}` });
      }
      if (result === "pending") throw new Error("还在等群管理员同意，进群后需要重新确认发送");
      joined = true;
      if (!await channel.inChat!(plan.chat)) throw new Error("暂时无法确认机器人已进群");
      await port.notice!.verify(plan.chat, send.mentions ?? []);
    }
    const out = await tools.send(ctx, send);
    if (out.isError || !out.text.startsWith("已发送 ")) throw new Error(out.text);
    sent = true;
    summary = `机器人已在「${plan.name}」发出提醒。`;
  } catch (e) {
    summary = `${joined ? "已提交进群邀请。" : ""}未确认发送成功。${(e as Error).message}`;
  }
  await addItemEvent(app, n.entityId!, "note", summary, "agent", [], job.id);
  await notify(app, { userId: user, title: sent ? "群提醒已发出" : "群提醒没有完成", body: summary, entity: "item", entityId: n.entityId,
    need: "result", urgency: "normal", graceDone: true, sourceRefs: [], runId: job.id, link: `#/runs/${job.id}` });
  return { summary, sent };
}
