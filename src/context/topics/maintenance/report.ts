import { all, dbTurn } from "../../../core/db.ts";
import { HttpError, json, now } from "../../../core/util.ts";
import { check, type View } from "../access.ts";
import { candidates, inspect, type Cache, type Prepared, type Row } from "../read.ts";
import { observation, type Wake } from "./changes.ts";
import { plan, points, watchOf, watchSettings, type Point, type Policy } from "./policy.ts";

export const reason = {
  conflict: "依据冲突", changed: "字段有变", new: "新增记录", entered: "开始符合条件", left: "不再符合条件",
  revision: "定义或适用条件有变，需重新选择", moved: "空间合并后需重新选择", access: "读取权限已变，订阅已暂停",
  dependency: "暂时无法核对来源或范围，稍后重试",
};
const note = (key?: string | null) => key && Object.hasOwn(reason, key) ? reason[key as keyof typeof reason] : null;
function title(row: Row, p: Prepared) {
  const fields = p.d.model ? ["records." + p.d.model.identity, "records.model"] :
    ["items.title", "definitions.title", "pages.title"];
  const titles = fields.map(f => row.values.find(v => v.field === f && v.state !== "conflict")?.value)
    .filter((v): v is string => typeof v === "string");
  return titles.join(" · ") || "查看原记录";
}
async function refresh(p: Prepared, policy: Policy, slot: Point, at: number, cache: Cache) {
  if (!slot.done || slot.issue || slot.seen !== slot.done) return;
  const row = await inspect(p, slot.object_ref, {}, at, cache);
  if (!row) return;
  const fresh = observation(p, policy, row, at);
  if (fresh.stamp !== slot.done) return;
  return { title: title(row, p), row, fresh };
}

type Review = { key: string; title: string; ref: string; field: string; end: string; date?: string; topics: string[] };
/** Merge across this viewer's own subscriptions only. No title, count or reason survives a failed re-read. */
async function pending(ctx: View, topic: string, at: number, cache: Cache) {
  const due = await all<Point & { topic_id: string }>(ctx.app.db,
    `select c.*,w.topic_id from topic_checks c join topic_watches w on w.id=c.watch_id
      join topic_heads h on h.id=w.topic_id where w.user_id=? and h.space_id=? and w.enabled=1 and h.enabled=1
      and h.revision=w.topic_revision and c.due_key is not null and w.issue is null and c.issue is null order by c.due_at,c.id`,
    ctx.viewer, ctx.space);
  const result = new Map<string, Review>();
  const add = (wake: Wake, name: string, id: string, field: string) => {
    const r = result.get(wake.key) ?? { key: wake.key, title: name, ref: wake.ref, field,
      end: new Date(wake.end).toISOString(), date: wake.date, topics: [] as string[] };
    if (!r.topics.includes(id)) r.topics.push(id);
    result.set(wake.key, r);
  };
  for (const row of due) {
    try {
      const { head, watch } = await watchOf(ctx, row.topic_id);
      if (!watch) continue;
      const settings = watchSettings.parse(JSON.parse(watch.settings));
      const p = plan(ctx, head, settings);
      const current = await refresh(p, settings, row, at, cache);
      if (!current) continue;
      for (const wake of current.fresh.active)
        add(wake, current.title, head.id, p.fields.find(f => f.field === wake.field)?.label ?? "到期时间");
    } catch (e) { if (!(e instanceof HttpError)) throw e; }
  }
  return [...result.values()].filter(entry => entry.topics.includes(topic));
}

export function watchReport(ctx: View, topic: string) {
  return dbTurn(async () => {
    const { head, watch } = await watchOf(ctx, topic);
    const off = { enabled: false as const, version: watch?.version, reason: note(watch?.issue) };
    if (!watch?.enabled || !head.enabled || head.revision !== watch.topic_revision) return off;
    await check(ctx, head.scope, true);
    const settings = watchSettings.parse(JSON.parse(watch.settings));
    let p: Prepared;
    try { p = plan(ctx, head, settings); }
    catch (e) {
      if (!(e instanceof HttpError) || e.status !== 409) throw e;
      // A broken dependency cannot prevent stopping a subscription. Do not reveal the old scope or counts.
      return { enabled: true as const, blocked: true as const, version: watch.version, reason: reason.dependency, changes: [], review: [] };
    }
    const cache: Cache = new Map(), at = Date.parse(now());
    const roster = await candidates(ctx, head.draft, head.scope, settings.refs);
    const visible = new Set(roster.refs);
    const allPoints = (await points(ctx, watch.id)).filter(slot => visible.has(slot.object_ref));
    const changes: { ref: string; title: string; fields: string[]; reason: string; at: string }[] = [];
    let stale = 0, failed = 0, waiting = 0;
    for (const slot of allPoints.sort((a, b) => (b.notice_at ?? "").localeCompare(a.notice_at ?? ""))) {
      if (slot.issue) { failed++; continue; }
      if (slot.seen !== slot.done || !slot.done) { waiting++; continue; }
      const why = note(slot.notice);
      if (!why || !slot.notice_at || changes.length >= 30) continue;
      const current = await refresh(p, settings, slot, at, cache);
      if (!current) { stale++; continue; }
      const ids = json<string[]>(slot.changes ?? "[]", []);
      changes.push({ title: current.title, ref: slot.object_ref, reason: why, at: slot.notice_at,
        fields: p.fields.filter(f => ids.includes(f.field)).map(f => f.label) });
    }
    const review = await pending(ctx, topic, at, cache);
    return {
      enabled: true as const, blocked: false as const, version: watch.version, settings: { ...settings, ...(settings.refs && { refs: roster.refs }) },
      since: watch.started_at, through: watch.scanned_at, continued: !!watch.cursor_ref, reason: note(watch.issue),
      visible: roster.refs.length, queued: waiting + stale + Math.max(0, visible.size - allPoints.length), failed,
      changes, review, next: watch.next_scan, modelCalls: 0, notifications: 0,
    };
  });
}
