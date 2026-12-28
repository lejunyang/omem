import { currentLarkMaterials } from "../messages/recall-material.ts";
import type { App } from "../../../../core/app.ts";
import { one, run } from "../../../../core/db.ts";
import { json, now } from "../../../../core/util.ts";
import { larkCli } from "../lark-cli.ts";
import { flattenReplies, timeMs, type LarkMessage } from "../messages/lark-messages.ts";
import { larkConfig } from "../module/config.ts";

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "+00:00");

/**
 * Messages in a time window, oldest pages first or newest first. lark-cli expands thread
 * replies under their host (`thread_replies`); they are flattened into messages of their own.
 * With `download`, resources are saved under `cwd` and listed on each message.
 */
export async function fetchMessages(args: string[], startMs: number, endMs: number, opts: { pages?: number; timed?: boolean; cwd?: string; download?: boolean; complete?: boolean; requireComplete?: boolean; capture?: { app: App; chatId: string }; onPage?: (messages: LarkMessage[]) => void | Promise<void> } = {}) {
  const { pages = 20, timed = true } = opts;
  const out: LarkMessage[] = [];
  let token: string | undefined;
  for (let page = 0; (opts.complete || page < pages); page++) {
    const range = timed ? ["--start", iso(startMs), "--end", iso(endMs)] : [];
    const v = await larkCli(
      ["im", ...args, ...range, "--page-size", "50", "--no-reactions", ...(opts.download ? ["--download-resources"] : []), ...(token ? ["--page-token", token] : []), "--as", "user", "--format", "json"],
      opts.download ? 300_000 : 90_000,
      opts.cwd,
    );
    if (!Array.isArray(v.data?.messages)) throw new Error("飞书消息分页缺少 messages，未推进游标");
    await opts.onPage?.(flattenReplies(v.data.messages).filter(m => !m.deleted));
    out.push(...v.data.messages);
    if (!v.data.has_more) break;
    if (opts.requireComplete && page + 1 >= pages) throw new Error(`消息超过 ${pages} 页，请缩短回溯时间`);
    if (!v.data.page_token || v.data.page_token === token) throw new Error("飞书消息分页令牌缺失或重复，未推进游标");
    token = v.data.page_token;
  }
  // Thread listing has no time filter: apply the window here.
  const rows = flattenReplies(out);
  const live = opts.capture ? await currentLarkMaterials(opts.capture.app, opts.capture.chatId, rows) : rows;
  return live.filter((m) => !m.deleted && (timed || (timeMs(m.create_time) >= startMs && timeMs(m.create_time) <= endMs)));
}

// ---- cursors -------------------------------------------------------------------
export type MessageCursor = { lastTime: number; lastIds: string[] };
type Cursor = MessageCursor & { key: string };

/** A later page or poll can bring more messages in the same millisecond. Retain all their IDs until time advances. */
export function advanceCursor(messages: LarkMessage[], prev: MessageCursor | null): MessageCursor {
  let lastTime = prev?.lastTime;
  const ids = new Set(prev?.lastIds);
  for (const m of messages) {
    const time = timeMs(m.create_time);
    if (lastTime === undefined || time > lastTime) {
      lastTime = time;
      ids.clear();
    }
    if (time === lastTime) ids.add(m.message_id);
  }
  return { lastTime: lastTime ?? Date.now(), lastIds: [...ids] };
}

export async function cursor(app: App, key: string): Promise<Cursor | null> {
  const r = await one<{ last_time: number; last_ids: string }>(app.db, "select last_time, last_ids from lark_cursors where chat_id = ?", key);
  return r ? { key, lastTime: r.last_time, lastIds: json(r.last_ids, []) } : null;
}
export async function saveCursor(app: App, key: string, name: string, mode: string, messages: LarkMessage[], prev: Cursor | null, extra: { kind?: string; muted?: boolean; involved?: boolean; oldestMs?: number } = {}) {
  const { lastTime, lastIds } = advanceCursor(messages, prev);
  await run(
    app.db,
    `insert into lark_cursors(chat_id,name,chat_mode,last_time,last_ids,updated_at,kind,muted,involved,oldest_ms) values(?,?,?,?,?,?,?,?,?,?)
     on conflict(chat_id) do update set name = excluded.name, chat_mode = case when excluded.chat_mode != '' then excluded.chat_mode else lark_cursors.chat_mode end,
       last_time = excluded.last_time, last_ids = excluded.last_ids, updated_at = excluded.updated_at,
       kind = case when excluded.kind != '' then excluded.kind else lark_cursors.kind end, muted = excluded.muted, involved = max(lark_cursors.involved, excluded.involved),
       oldest_ms = coalesce(lark_cursors.oldest_ms, excluded.oldest_ms)`,
    key,
    name,
    mode,
    lastTime,
    JSON.stringify(lastIds),
    now(),
    extra.kind ?? "",
    extra.muted ? 1 : 0,
    extra.involved ? 1 : 0,
    extra.oldestMs ?? null,
  );
}

/** Earliest time live capture covers for a chat (captured before oldest_ms was kept: first capture minus the lookback). */
async function liveOldest(app: App, chatId: string): Promise<number> {
  const c = await one<{ oldest_ms: number | null; last_time: number }>(app.db, "select oldest_ms, last_time from lark_cursors where chat_id = ?", chatId);
  if (c?.oldest_ms) return c.oldest_ms;
  const src = await one<{ captured_at: string }>(app.db, "select captured_at from sources where uri = ? order by captured_at limit 1", `lark:${chatId}`);
  const lookback = larkConfig(app).capture.lookbackHours * 3600_000;
  return src ? Date.parse(src.captured_at) - lookback : (c?.last_time ?? Date.now() - lookback);
}
/** Messages after the cursor (the boundary millisecond is shared, so ids seen there are skipped). */
export function newer(messages: LarkMessage[], c: MessageCursor | null) {
  if (!c) return messages;
  const seen = new Set(c.lastIds);
  return messages.filter((m) => {
    const time = timeMs(m.create_time);
    return time > c.lastTime || (time === c.lastTime && !seen.has(m.message_id));
  });
}

// ---- per-message extras ----------------------------------------------------------
export const DOC_LINK = /https?:\/\/[\w.-]*(?:feishu\.cn|larksuite\.com|larkoffice\.com)\/(?:docx|docs|wiki)\/[A-Za-z0-9]+/g;
