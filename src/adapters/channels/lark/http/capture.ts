import { seqMap } from "../../../../core/seq.ts";
import { spacesWithCapability } from "../../../../kernel/identity/capabilities.ts";
import { audit, isOwner } from "../../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { setChatCapture } from "../../../../kernel/identity/connections/connections.ts";
import { chatAnswers, saveChatAnswers } from "../../../../kernel/agent/answer/choose.ts";
import { capturePolicy } from "../../../../kernel/config/channels.ts";
import { setChatSettings } from "../../../../kernel/agent/session/threads.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { larkConfig } from "../module/config.ts";
import { all, dbTurn, dbRead } from "../../../../core/db.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { HttpError } from "../../../../core/util.ts";
import { restrictedSourceFilter } from "../../../../kernel/identity/visibility.ts";
import { findUser, OWNER } from "../../../../core/users.ts";
import { pickedSection } from "../../../../context/wiki/outline/asked.ts";
import { q, who } from "../../../../kernel/http/request.ts";

export function registerLarkCaptureRoutes(server: FastifyInstance, app: App) {
  // Feishu message action (docs/v2/adapters/lark-message-action.md): the /lark/ page signs its JSSDK calls here, then hands the picked messages over.
  server.post("/api/lark/jsapi-sign", async (req) => {
    const b = q(z.object({ url: z.string().min(1).max(4000) }), req.body);
    return (await import("../bot/lark-message-action.ts")).jsapiSignature(app, b.url);
  });
  const chatId = z.string().regex(/^oc_[\w-]+$/).max(200);
  const messageId = z.string().regex(/^om_[\w-]+$/).max(200);
  server.post("/api/lark/message-action/source", async (req) => {
    const b = q(z.object({ chatId, messageIds: z.array(messageId).max(20).optional(), chatShortcut: z.boolean().optional() }), req.body);
    const user = who(req);
    const { chatSource } = await import("../bot/lark-message-action.ts");
    const { recallTargets } = await import("../messages/chat-actions.ts");
    const [source, recalls] = await Promise.all([dbTurn(() => chatSource(app, user, b.chatId)), dbTurn(() => recallTargets(app, user, b.chatId, b.messageIds ?? []))]);
    if (b.chatShortcut && (!source.kind || source.kind === "p2p")) {
      const peer = await (await import("../bot/chat-action.ts")).privatePeer(app, user, b.chatId);
      if (peer) return { ...source, kind: "p2p", name: peer.name, peer: true, why: null, canHere: false };
    }
    return { ...source, recalls };
  });
  server.post("/api/lark/message-action/recall", async (req) => {
    const b = q(z.object({ chatId, selected: messageId, messageId }), req.body);
    return (await import("../messages/chat-actions.ts")).recallBotMessage(app, who(req), b.chatId, b.selected, b.messageId);
  });
  server.post("/api/lark/chat-action", async (req) => {
    const b = q(z.object({ chatId: chatId.optional(), action: z.enum(["here", "create"]), instruction: z.string().trim().min(1).max(4000) }), req.body);
    return (await import("../bot/chat-action.ts")).handleChatAction(app, who(req), b);
  });
  server.post("/api/lark/message-action", async (req) => {
    const message = z.object({
      messageType: z.string().max(40),
      sender: z.object({ name: z.string().max(200).optional(), open_id: z.string().max(200).optional() }).optional(),
      createTime: z.number().optional(),
      support: z.boolean().optional(),
      content: z.string().max(200_000).optional(),
      status: z.boolean().optional(),
      openChatId: z.string().max(200).optional(),
      openMessageId: z.string().max(200).optional(),
    });
    const b = q(z.object({ messages: z.array(message).min(1).max(20), instruction: z.string().trim().min(1).max(4000), deliver: z.enum(["dm", "group", "here"]), groupName: z.string().max(60).optional(), inviteSenders: z.boolean().optional() }), req.body);
    return (await import("../bot/lark-message-action.ts")).handleMessageAction(app, who(req), b);
  });

  // ------------------------------------------------------------ lark personal
  server.get("/api/lark/chats", async () => dbRead(async () => {
    const { listLarkChats, capturePolicyFor } = await import("../lark-personal.ts");
    return { chats: await seqMap(await listLarkChats(app), async (c) => ({ ...c, policy: await capturePolicyFor(app, c, (await hostAccount(app)).userId) })) };
  }));
  // Chats capture has read, with kind, mute state and what is done with them.
  server.get("/api/lark/captured", async req => {
    const { capturedChats } = await import("../lark-personal.ts");
    const user = who(req);
    const policies = larkConfig(app).capture.policies;
    if (user === OWNER) return { chats: await capturedChats(app), policies };
    const scope = await spacesWithCapability(app, user, "sources.view");
    const filter = await restrictedSourceFilter(app, user);
    const chats = await all(app.db, `select c.chat_id chatId, sources.title name, sources.space_id spaceId, c.kind,
        case when c.last_time>0 then strftime('%Y-%m-%dT%H:%M:%fZ',c.last_time/1000.0,'unixepoch') end lastMessageAt
      from sources join lark_cursors c on c.chat_id=substr(sources.uri,6)
      where sources.space_id in (select value from json_each(?)) and sources.kind='chat'
        and sources.deleted_at is null and sources.uri like 'lark:%' and ${filter.sql}
      order by c.last_time desc,c.chat_id limit 500`, JSON.stringify(scope), ...filter.params);
    return { chats, policies };
  });
  // What a member's chats of each kind do in their own capture (kindPoliciesOf): their choices over the installation's.
  const chatPolicies = async (userId: string) => ({ defaults: larkConfig(app).capture.policies, own: (await findUser(app, userId))?.settings.larkCapture?.policies ?? {} });
  server.get("/api/lark/chat-policies", async (req) => chatPolicies(who(req)));
  server.put("/api/lark/chat-policies", async (req) => {
    const b = q(z.object({ kind: z.enum(["p2p", "bot", "group", "topic", "muted"]), policy: capturePolicy.nullable() }), req.body);
    const user = who(req);
    if (user === (await hostAccount(app)).userId) throw new HttpError(400, "你自己的在 设置 → 采集 → 消息采集 里改");
    const policies = { ...(await chatPolicies(user)).own };
    if (b.policy) policies[b.kind] = b.policy;
    else delete policies[b.kind];
    await setChatCapture(app, user, { policies });
    await audit(app, user, "connection.capture", user, { [b.kind]: b.policy });
    return chatPolicies(user);
  });
  // History before the first read, a few pages per poll into monthly archive sources.
  server.post("/api/lark/chats/:id/backfill", async (req) => {
    const { requestBackfill } = await import("../lark-personal.ts");
    const b = q(z.object({ days: z.number().int().min(0).max(3650), ingest: z.boolean().default(false) }), req.body);
    return requestBackfill(app, (req.params as { id: string }).id, b.days, b.ingest);
  });
  // Images and files of saved messages that were never downloaded.
  server.post("/api/lark/fill-files", async (req) => {
    const { fillResourcesInBackground } = await import("../messages/lark-messages.ts");
    const b = q(z.object({ chatIds: z.array(z.string()).max(500).optional() }), req.body ?? {});
    return fillResourcesInBackground(app, b.chatIds);
  });
  server.get("/api/lark/fill-files", async () => (await import("../messages/lark-messages.ts")).fillResourcesStatus());
  server.put("/api/lark/chats/:id/policy", async (req) => {
    const { setCapturePolicy, capturedChats } = await import("../lark-personal.ts");
    const b = q(z.object({
      policy: z.enum(["ingest", "involved", "store", "skip"]).nullish(),
      guestSpec: z.string().min(1).nullish(),
      section: z.string().min(1).max(200).nullish(),
    }).refine(v => v.policy !== undefined || v.guestSpec !== undefined || v.section !== undefined, "请指定 policy、guestSpec 或 section"), req.body);
    const id = (req.params as { id: string }).id;
    if (b.section !== undefined) await setChatSettings(app, "lark", id, { section: b.section ? (await pickedSection(app, who(req), b.section)).ref : undefined });
    if (b.guestSpec !== undefined) {
      if (!await isOwner(app, who(req))) throw new HttpError(403, "只有本人可以设置访客档案。");
      await setChatSettings(app, "lark", id, { guestSpec: b.guestSpec ?? undefined });
    }
    if (b.policy !== undefined) await setCapturePolicy(app, id, b.policy, who(req));
    return { chat: (await capturedChats(app)).find((c) => c.chatId === id) ?? null };
  });
  // 访客试答：群里发生过的对话按当时的资料让档案答一遍，不发出去（bot/guest-trial.ts）。结果看运行的 output.steps。
  server.post("/api/lark/guest-trials", async req => {
    const { guestTrialSchema, startGuestTrial } = await import("../bot/guest-trial.ts");
    return { runId: (await startGuestTrial(app, q(guestTrialSchema, req.body))).id };
  });
  // 回答方式：这个群里有哪几种人；没选时给出按最近说话的人推出来的。
  server.get("/api/lark/chats/:id/answers", async (req) => dbRead(async () => chatAnswers(app, (req.params as { id: string }).id, who(req))));
  server.put("/api/lark/chats/:id/answers", async (req) => saveChatAnswers(app, (req.params as { id: string }).id, who(req),
    q(z.object({ audiences: z.array(z.string().min(1).max(48)).max(10) }), req.body).audiences));
  // Always read this chat and organize it (into `spaceId`, or where it goes now), or stop.
  server.put("/api/lark/chats/:id/subscription", async (req) => {
    const { setSubscribed, capturedChats } = await import("../lark-personal.ts");
    const b = q(z.object({ subscribed: z.boolean(), name: z.string().max(500), spaceId: z.string().optional() }), req.body);
    if (b.spaceId && !await findSpace(app, b.spaceId)) throw new HttpError(400, "没有这个空间");
    const id = (req.params as { id: string }).id;
    await setSubscribed(app, { chatId: id, name: b.name }, b.subscribed, b.spaceId);
    return { chat: (await capturedChats(app)).find((c) => c.chatId === id) ?? null };
  });
  // Which space this chat's capture goes to from now on.
  server.put("/api/lark/chats/:id/space", async (req) => {
    const { setChatSpace, capturedChats } = await import("../lark-personal.ts");
    const b = q(z.object({ spaceId: z.string() }), req.body);
    if (!await findSpace(app, b.spaceId)) throw new HttpError(400, "没有这个空间");
    const id = (req.params as { id: string }).id;
    await setChatSpace(app, id, b.spaceId);
    return { chat: (await capturedChats(app)).find((c) => c.chatId === id) ?? null };
  });
  server.post("/api/lark/poll", async () => {
    const { pollLark } = await import("../lark-personal.ts");
    return pollLark(app);
  });
  // What the owner's lark-cli login lacks for reading knowledge bases and writing docs; POST starts a login for it.
  server.get("/api/lark/user-permissions", async () => dbRead(async () => {
    const { missingUserScopes, cliUser } = await import("../identity/lark-auth.ts");
    return { user: await cliUser(), ...(await missingUserScopes(["wiki-read", "doc-write"])) };
  }));
  server.post("/api/lark/user-permissions", async (req) => {
    const { missingUserScopes, requestUserScopes } = await import("../identity/lark-auth.ts");
    const b = q(z.object({ scopes: z.array(z.string().regex(/^[a-z:._]+$/)).max(30).optional() }), req.body ?? {});
    const scopes = b.scopes ?? (await missingUserScopes(["wiki-read", "doc-write"])).missing.map((m) => m.anyOf[0]);
    if (!scopes.length) return { url: null };
    return requestUserScopes(app, scopes, "在设置页补齐授权：");
  });
  // The bot apps' permissions and event subscriptions (lark-bot-check.ts), and fixing them by scan.
  server.get("/api/lark/bot-check", async req => dbRead(async () => {
    const { checkLarkBots, scanTarget } = await import("../bot/lark-bot-check.ts");
    const userId = who(req);
    const bots = await checkLarkBots(app);
    return { bots: await seqMap(bots, async b => {
      const { ref, name, scopes, events } = b;
      const canScan = await scanTarget(app, ref, userId) === b.appId;
      if (userId === OWNER) return { ...b, canScan };
      return { ref, name, canScan, scopes: { missing: scopes.missing, unknown: scopes.unknown }, events: { missing: events.missing } };
    }) };
  }));
  server.post("/api/lark/bot-check/:ref/scan", async (req) => {
    const ref = q(z.object({ ref: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/) }), req.params).ref;
    return (await import("../bot/lark-bot-check.ts")).updateLarkBotByScan(app, ref, who(req));
  });
}
