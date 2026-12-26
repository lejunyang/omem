import { seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { FastifyInstance } from "fastify";
import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { listNotifications, markRead, notificationHistory } from "../notify.ts";
import { who } from "../../http/request.ts";

export function registerNotificationRoutes(server: FastifyInstance, app: App) {
  // ----------------------------------------------------- notifications/status
  server.get("/api/notifications", async (req) => {
    const list = await listNotifications(app, who(req), 50);
    // Unread on the web: only what reached the person nowhere else (core/notify.ts countsAsUnread).
    // A change the assistant made to its own ways that can still be taken back: which option of its ask does that.
    const undoOf = async (askId: string) => {
      const a = await one<{ options: string }>(app.db, "select options from asks where id=? and user_id=? and status='pending' and json_extract(context,'$.handler')='behavior-change'", askId, who(req));
      const undo = a ? (JSON.parse(a.options) as { label: string }[]).findIndex((o) => o.label === "撤回") : -1;
      return undo < 0 ? {} : { behaviorChange: { askId, undo } };
    };
    // The states a notification replaced are folded under it (notificationHistory).
    const notifications = await seqMap(list, async (n) => ({ ...n, ...(n.replaces ? await notificationHistory(app, n.id, who(req)) : {}), ...(n.askId ? await undoOf(n.askId) : {}), ...(n.bundle?.length ? { bundleItems: await seqFlatMap(n.bundle, async (id) => {
      const item = await one<{ id: string; title: string; link: string | null }>(app.db, "select id, title, link from notifications where id = ? and user_id = ?", id, who(req));
      return item ? [item] : [];
    }) } : {}) }));
    return { notifications, unread: list.filter((n) => n.unread).length };
  });
  server.post("/api/notifications/read", async (req) => {
    await markRead(app, (req.body as { id?: string } | null)?.id, who(req));
    return { ok: true };
  });
}
