import type { App } from "../../../core/app.ts";
import { updateThread, type Thread } from "../../../kernel/agent/session/threads.ts";

/** Synchronous gate; ordinary questions with double disabled never touch the database. */
export function doubleRequestAllowed(app: App, thread: Thread, userId: string) {
  const cfg = app.config.pairing.double;
  if (!cfg.enabled || (userId !== "owner" && !cfg.members)) return false;
  const channel = thread.channel === "web" ? "web" : /^lark(?::|$)/.test(thread.channel)
    ? thread.settings.group ? "lark-group" : "lark-p2p" : null;
  return channel !== null && cfg.channels.includes(channel);
}

export async function consumeDoubleRequest(app: App, thread: Thread, text: string, userId: string) {
  if (!doubleRequestAllowed(app, thread, userId) || !text || text.startsWith("/") || thread.settings.pairing?.double?.pendingFor !== userId) return false;
  await updateThread(app, thread.id, { settings: { pairing: { ...thread.settings.pairing, double: { pendingFor: null } } } });
  return true;
}
