import { dbAfter } from "../../../core/db.ts";
import { scheduleIngest } from "../../../kernel/agent/jobs.ts";
import type { App } from "../../../core/app.ts";
import { materialIntake } from "../../../kernel/identity/capture/arriving.ts";
import { findSourceByUri, sourceText } from "../../../context/sources/store.ts";
import { LeftOut } from "../../../kernel/identity/capture/rules.ts";
import { MaterialHeld } from "../../../kernel/identity/capture/screen.ts";
import { identitiesOf } from "../../../core/users.ts";
import type { ChannelInstance, ChatAddress } from "../../../kernel/channels/contract.ts";
import { receiveMessage, registerChannel, sendTo } from "../../../kernel/channels/registry.ts";

/**
 * OneBot v11 channel over a forward WebSocket. QQ (NapCat, LLOneBot, Lagrange)
 * and several WeChat bridges speak this protocol, so one adapter covers them.
 *
 * - Private messages from the owner → assistant; replies go back privately.
 * - Group messages → captured as chat sources (per group) and handed to the
 *   ingest role in batches; an @ of the bot by the owner also gets an answer.
 * - Notifications → the owner's private chat.
 */
type Segment = { type: string; data: Record<string, string> };
type MessageEvent = {
  post_type: string;
  message_type?: "private" | "group";
  self_id?: number;
  user_id?: number;
  group_id?: number;
  message_id?: number;
  raw_message?: string;
  message?: Segment[] | string;
  sender?: { nickname?: string; card?: string };
  time?: number;
};

function plain(e: MessageEvent) {
  if (typeof e.message === "string") return e.message;
  if (!Array.isArray(e.message)) return e.raw_message ?? "";
  return e.message
    .map((s) => (s.type === "text" ? s.data.text : s.type === "at" ? `@${s.data.qq}` : s.type === "image" ? "[图片]" : s.type === "face" ? "" : `[${s.type}]`))
    .join("")
    .trim();
}

export async function startOneBot(app: App) {
  const cfg = app.config.onebot;
  if (!cfg.url) throw new Error("需要配置 onebot.url（例如 ws://127.0.0.1:3001）");
  const token = cfg.tokenEnv ? process.env[cfg.tokenEnv] : undefined;
  let ws: WebSocket | null = null;
  let seq = 0;
  let stopped = false;
  let reconnect: NodeJS.Timeout | undefined;
  const call = (action: string, params: Record<string, unknown>) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ action, params, echo: String(++seq) }));
  const inst: ChannelInstance = {
    id: "onebot", provider: "onebot", label: cfg.name, maxLength: 3000, caps: {},
    owner: () => cfg.ownerUserId,
    unboundHint: (id) => `这个机器人还没有绑定主人。请在 omem 配置中设置 onebot.ownerUserId 为 ${id}，然后重启服务。`,
    emptyAnswer: null,
    onTurnError: (error) => { console.warn("[omem] OneBot 消息处理失败", error); return null; },
    send: async (to, text) => {
      const [kind, id] = to.chatId.split(":");
      if (kind === "group") call("send_group_msg", { group_id: Number(id), message: text });
      else if (kind === "private") call("send_private_msg", { user_id: Number(id), message: text });
      return null;
    },
    direct: async (userId) => {
      const id = userId === "owner" ? cfg.ownerUserId : (await identitiesOf(app, userId)).find((i) => i.channel === "onebot")?.external_id;
      return id ? { channel: "onebot", chatId: `private:${id}`, kind: "p2p" } : null;
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      undo();
      clearTimeout(reconnect);
      ws?.close();
    },
  };
  const undo = registerChannel(app, inst);

  const handle = async (e: MessageEvent) => {
    if (e.post_type !== "message") return;
    const text = plain(e);
    if (!text) return;
    if (e.message_type === "group" && e.group_id) {
      const spaceId = cfg.groupSpaces[String(e.group_id)] ?? cfg.defaultSpace;
      const at = new Date((e.time ?? Date.now() / 1000) * 1000).toISOString().slice(0, 16).replace("T", " ");
      const uri = `onebot:group:${e.group_id}`;
      // Left out by a plugin, or one that has to look does not answer: the message is not here to read again, so it is not kept.
      const r = await materialIntake().bringLine(app, { spaceId, uri, title: `${cfg.name} 群 ${e.group_id}` }, { id: String(e.message_id ?? e.time ?? Date.now()), sender: String(e.sender?.card || e.sender?.nickname || e.user_id), at, text })
        .catch((x) => { if (x instanceof LeftOut || x instanceof MaterialHeld) return null; throw x; });
      if (r) await scheduleIngest(app, spaceId, [r.id], "", { origin: `${cfg.name} 群新消息` });
      const mentionsBot = Array.isArray(e.message) && e.message.some((s) => s.type === "at" && String(s.data.qq) === String(e.self_id));
      if (mentionsBot) {
        const lines = (await sourceText(app, r?.id ?? (await findSourceByUri(app, spaceId, uri))?.id ?? "")).split("\n").filter(Boolean);
        if (r) lines.pop();
        await receiveMessage(app, inst, {
          address: { channel: "onebot", chatId: `group:${e.group_id}`, kind: "group" },
          senderId: String(e.user_id), addressed: true, allowEmptyText: true,
          text: text.replace(/@\d+/g, "").trim(),
          spaceId,
          context: lines.slice(-15).join("\n"),
        });
      }
      return;
    }
    if (e.message_type === "private") {
      const senderId = String(e.user_id);
      const address: ChatAddress = { channel: "onebot", chatId: `private:${senderId}`, kind: "p2p" };
      // OneBot asks even registered members to bind an owner before accepting private messages.
      if (!cfg.ownerUserId) return sendTo(app, address, inst.unboundHint!(senderId));
      const owner = senderId === cfg.ownerUserId || (await identitiesOf(app, "owner")).some((i) => i.channel === "onebot" && i.external_id === senderId);
      await receiveMessage(app, inst, { address, senderId, addressed: true, text, spaceId: owner ? cfg.defaultSpace : undefined });
    }
  };

  const connect = () => {
    ws = new WebSocket(cfg.url!, token ? { headers: { authorization: `Bearer ${token}` } } as never : undefined);
    ws.onopen = () => console.log(`[omem] ${cfg.name}（OneBot）已连接`);
    ws.onmessage = (m) => {
      try {
        const e = JSON.parse(String(m.data)) as MessageEvent;
        dbAfter(() => handle(e)).catch((err) => console.warn("[omem] OneBot 消息处理失败", err));
      } catch {}
    };
    ws.onclose = () => { if (!stopped) reconnect = setTimeout(connect, 10_000); };
    ws.onerror = () => ws?.close();
  };
  connect();
}
