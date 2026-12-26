import { recordIncident } from "../../../base/diagnostics/incidents.ts";
import { callTelemetry, telemetryBusy, telemetryPacketEvent, telemetrySubscriptions, type TelemetryPacket } from "../telemetry/telemetry.ts";
import { mark } from "../../../base/diagnostics/loop-monitor.ts";
import { DELIVERY_LEASE_MS, DELIVERY_TIMEOUT_MS, retryFailure } from "../services/delivery-policy.ts";
import { drainOutlets } from "../services/notifier.ts";
import type { App } from "../../../../core/app.ts";
import { all, run, dbAfter } from "../../../../core/db.ts";
import { subscriptions } from "./process-hooks.ts";
import type { PluginEventV1 } from "../types.ts";

/** Lease before calling out. A crash after the callback can redeliver the same stable event id. */
let swept = 0;

export async function deliverPluginEvents(app: App) {
  const cutoff = new Date(Date.now() - 14 * 86400_000).toISOString();
  // Old events go once an hour, not on every tick; with nobody subscribed there is nothing to deliver.
  if (Date.now() - swept > 3600_000) {
    swept = Date.now();
    await run(app.db, "delete from plugin_events where seq in (select seq from plugin_events where at < ? order by at limit 500)", cutoff);
  }
  if (!subscriptions.size && !telemetrySubscriptions.size) return;
  for (const [key, entry] of [...subscriptions, ...telemetrySubscriptions]) {
    const telemetry = telemetrySubscriptions.get(key);
    if (telemetry && app.config.plugins.disabled.includes(entry.plugin)) continue;
    if (telemetry && telemetryBusy(app, telemetry)) continue;
    const rows = await all<{ seq: number; body: string; attempts: number; user_id: string }>(app.db, `select d.seq,e.body,e.user_id,d.attempts from plugin_deliveries d
      join plugin_events e on e.seq=d.seq where d.subscriber=? and d.state='pending' and d.due<=? and e.at>=?
      and not exists(select 1 from plugin_deliveries older where older.subscriber=d.subscriber and older.entity=d.entity and older.seq<d.seq and older.state!='done')
      order by d.due,d.seq limit 32`, key, Date.now(), cutoff);
    for (const row of rows) {
      if ((telemetry ? telemetrySubscriptions.get(key) : subscriptions.get(key)) !== entry) break;
      if (telemetry && telemetryBusy(app, telemetry)) break;
      const body: PluginEventV1 | TelemetryPacket = JSON.parse(row.body);
      const lease = Date.now() + DELIVERY_LEASE_MS;
      const claimed = (await run(app.db, "update plugin_deliveries set due=? where subscriber=? and seq=? and state='pending' and due<=?", lease, key, row.seq, Date.now())).changes;
      if (!claimed) continue;
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      try {
        if (telemetry) {
          const event = telemetryPacketEvent(app, telemetry, body as TelemetryPacket);
          if (event) await callTelemetry(app, telemetry, [event]);
        } else {
          const legacy = subscriptions.get(key)!;
          const event = body as PluginEventV1;
          if (legacy.def.events.includes(event.type) && app.config.plugins.eventSpaces[entry.plugin]?.includes(event.spaceId)) {
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => { controller.abort(); reject(new Error("订阅回调超过 15 秒")); }, DELIVERY_TIMEOUT_MS);
          });
          await Promise.race([legacy.def.handle(await legacy.context(app, row.user_id, event.spaceId, controller.signal), event), timeout]);
        }
        }
        await run(app.db, "update plugin_deliveries set state='done',attempts=attempts+1,error=null where subscriber=? and seq=? and due=?", key, row.seq, lease);
      } catch (err) {
        const failure = retryFailure(row.attempts, err);
        await run(app.db, "update plugin_deliveries set state=?,attempts=?,due=?,error=? where subscriber=? and seq=? and due=?",
          failure.state, failure.attempts, failure.due, failure.error, key, row.seq, lease);
        if (failure.state === "failed") await recordIncident(app, { area: "plugin", code: "delivery-paused", severity: "error",
          message: failure.error, fingerprint: key, detail: { subscriber: key } });
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    }
  }
}

export function startPluginDelivery(app: App, eventsEnabled = true) {
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    mark("定时：插件投递");
    try {
      const results = await Promise.allSettled([dbAfter(() => drainOutlets(app)), eventsEnabled && dbAfter(() => deliverPluginEvents(app))]);
      for (const result of results) if (result.status === "rejected") console.warn("[omem] 插件投递失败", result.reason);
    }
    finally { busy = false; }
  }, 2000).unref();
  app.events.once("close", () => clearInterval(timer));
}
