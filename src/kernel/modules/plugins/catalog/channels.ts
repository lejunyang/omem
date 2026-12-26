import type { App } from "../../../../core/app.ts";
import { identitiesOf } from "../../../../core/users.ts";
import type { ChannelInstance } from "../../../channels/contract.ts";
import { receiveMessage, registerChannel } from "../../../channels/registry.ts";
import type { LoadedPlugin } from "../registry.ts";
import type { PluginChannel, PluginChannelMessage } from "../types.ts";

export type ChannelState = { id: string; label: string; running: boolean; lastError: string | null };

/** Platform code only supplies send and receive; identities, turns and cleanup belong to the host. */
export function registerPluginChannel(app: App, p: LoadedPlugin, def: PluginChannel) {
  if (!/^[a-z][a-z0-9-]{0,30}$/.test(def.id) || !def.label.trim() || !Number.isInteger(def.maxLength) || def.maxLength < 2) throw new Error("渠道需要合法的 id、名称和 maxLength（至少 2）");
  const id = `${p.manifest.id}-${def.id}`;
  if (p.channels.some((c) => c.id === id && c.running)) throw new Error(`已经有渠道 ${id}`);
  const state: ChannelState = { id, label: def.label, running: true, lastError: null };
  const owner = async () => String(def.owner?.(await p.env.settings(app, "owner")) ?? "").trim();
  const inst: ChannelInstance = {
    id, provider: p.manifest.id, label: def.label, maxLength: def.maxLength, caps: {}, owner,
    unboundHint: (senderId) => `这个机器人还没有绑定主人。请在 设置 → 插件 → ${p.manifest.name} 填主人在这个平台上的 id：${senderId}`,
    async send(to, text) {
      try { await def.send({ chatId: to.chatId, topicId: to.topicId }, text); state.lastError = null; }
      catch (e) {
        state.lastError = e instanceof Error ? e.message : String(e);
        console.warn(`[omem] 插件渠道 ${id} 发送失败：${state.lastError}`);
        throw e;
      }
      // PluginChannel does not return a platform message id, even on success.
      return null;
    },
    // send already recorded it; let the registry stop without failing the thread delivery or notice.
    onSendError() {},
    async direct(userId) {
      const chatId = (userId === "owner" ? await owner() : "") || (await identitiesOf(app, userId)).find((i) => i.channel === id)?.external_id;
      return chatId ? { channel: id, chatId, kind: "p2p" } : null;
    },
  };
  const undo = registerChannel(app, inst);
  return {
    state,
    stop() {
      if (!state.running) return;
      state.running = false;
      undo();
      // What the plugin opened itself (a poll timer, a socket) is its own to close; a failure there does not keep the channel alive.
      void Promise.resolve().then(() => def.close?.()).catch((e) => console.warn(`[omem] 插件渠道 ${id} 关闭自己的连接时出错：${(e as Error).message}`));
    },
    async receive(m: PluginChannelMessage) {
      await receiveMessage(app, inst, {
        address: { channel: id, chatId: m.chatId, kind: m.isGroup ? "group" : "p2p", ...(m.topicId ? { topicId: m.topicId } : {}) },
        senderId: m.senderId, text: m.text, messageId: m.messageId, addressed: !m.isGroup || !!m.addressed,
      });
    },
  };
}
