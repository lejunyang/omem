import { createHash } from "node:crypto";
import { z } from "zod";
import { HttpError } from "../../src/core/util.ts";
import { PER_PASS, WatchChanged, watchScope } from "../../src/kernel/modules/plugins/catalog/watch-scope.ts";
import type { PlatformReader, PluginConnection } from "../../src/kernel/modules/plugins/types.ts";

// 平台可能返回空页或不足一页。按请求次数设限，不能靠已收条数判断还要不要翻页。
const MAIL = { pages: 3, size: 100 }, CALENDAR = { pages: 4, size: 250 };
// 以两轮满额日历列表为限。过期重读更早的项目时，仍按材料的稳定 URI 更新。
const HISTORY = 2 * CALENDAR.size * CALENDAR.pages;
const MONTH = 30 * 86400_000;
const PREFIX = "google:pages:1:";
const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
type Kind = "query" | "calendar";
const rows = z.array(z.object({
  id: z.string().min(1), updated: z.string().optional(), historyId: z.string().optional(), status: z.string().optional(),
}));
const list = z.object({ threads: rows.optional(), items: rows.optional(), nextPageToken: z.string().nullish() });

// from 是上次读完整个范围的位置。翻页期间固定 until，即使隔天重启也沿用相同的查询。
// token 为空字符串表示从第一页读，null 表示已读完列表，但还可能有待采集的正文。
const keys = z.array(z.string());
const batches = new WeakSet<PluginConnection>();
export const inBatch = (c: PluginConnection) => batches.has(c);
const progress = z.object({
  scope: z.string(), from: z.number().nullable(), previous: keys,
  scan: z.object({
    until: z.number(), token: z.string().nullable(), pending: keys, seen: keys, boundary: keys, visited: keys, pages: z.number(), retriedAt: z.number(),
  }).optional(),
});
type Progress = z.infer<typeof progress>;

function restore(kind: Kind, scope: string, cursor: string | null): Progress {
  if (cursor?.startsWith(PREFIX)) {
    let raw: unknown;
    try { raw = JSON.parse(cursor.slice(PREFIX.length)); } catch { /* 下方统一报错，避免回显页令牌 */ }
    const saved = progress.safeParse(raw);
    if (!saved.success) throw new Error("Google 同步进度不完整");
    if (saved.data.scope === scope) return saved.data;
  }
  // 旧版分别存 Gmail 的秒数和日历 updated 时间。新账号或新查询不能沿用旧范围。
  const from = kind === "query" && cursor && /^\d+$/.test(cursor) ? Number(cursor) * 1000
    : kind === "calendar" && cursor && /^\d{4}-\d\d-\d\dT/.test(cursor) ? Date.parse(cursor) : NaN;
  return { scope, from: Number.isFinite(from) ? from : null, previous: [] };
}

function request(kind: Kind, target: string, from: number | null, until: number) {
  const month = (offset: number) => new Date(until + offset * MONTH).toISOString();
  if (kind === "query") {
    // Gmail 时间只精确到秒。上界留给下个范围，回看一秒，避免恰好在边界到达的邮件被跳过。
    const after = Math.floor((from ?? until - MONTH) / 1000) - 1;
    const q = `${target} after:${after} before:${Math.floor(until / 1000)}`;
    return `/gmail/v1/users/me/threads?q=${encodeURIComponent(q)}&maxResults=${MAIL.size}`;
  }
  const range = from === null ? `timeMin=${encodeURIComponent(month(-1))}&timeMax=${encodeURIComponent(month(1))}`
    : `updatedMin=${encodeURIComponent(new Date(from - 1000).toISOString())}`;
  return `/calendar/v3/calendars/${encodeURIComponent(target)}/events?singleEvents=true&showDeleted=false&maxResults=${CALENDAR.size}&${range}`;
}

// 订阅错误会显示在账号页。只保留操作、状态码和重新授权提示，不回显请求地址或响应内容。
export async function batchJson(c: PluginConnection, path: string, part: "列表" | "详情", token = "") {
  let response: Response;
  try {
    response = await c.fetch(path + (token ? `&pageToken=${encodeURIComponent(token)}` : ""));
  } catch (error) {
    if (error instanceof WatchChanged) throw error;
    if (error instanceof HttpError && error.status === 403) throw new HttpError(403, "Google 连接已失效，请在账号页重新授权");
    throw new Error(`Google 读取${part}失败`);
  }
  if (!response.ok) {
    if (token && (response.status === 400 || response.status === 410)) {
      const message = await response.text().catch(() => "");
      if (/page[ _-]?token/i.test(message) || (response.status === 410 && !/updatedMin|syncToken/i.test(message))) return null;
    } else {
      await response.body?.cancel().catch(() => {});
      if (part === "详情" && (response.status === 404 || response.status === 410)) return null;
    }
    throw new Error(`Google 读取${part}失败（HTTP ${response.status}）`);
  }
  const body: unknown = await response.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body) || "error" in body)
    throw new Error(`Google 返回的${part}格式不正确`);
  return body;
}

async function page(c: PluginConnection, path: string, token: string, gmail: boolean) {
  const body = await batchJson(c, path, "列表", token);
  if (body === null) return null;
  // 空页可以省略数组，但另一种列表不能当成空页推进进度。
  const result = list.safeParse(body);
  if (!result.success || (gmail ? result.data.items : result.data.threads) !== undefined)
    throw new Error("Google 返回的列表格式不正确");
  return result.data;
}

type Reader = NonNullable<PlatformReader["changes"]>;
export function changes(kind: Kind): Reader {
  const gmail = kind === "query", budget = gmail ? MAIL : CALENDAR;
  return async (c, id, cursor) => {
    const target = gmail ? id.trim() : id.trim() || "primary";
    const watch = await watchScope(c);
    const scope = digest(watch.key, c.base, kind, target);
    const state = restore(kind, scope, cursor);
    const now = Date.now();
    const until = gmail ? Math.floor(now / 1000) * 1000 : now;
    if (!state.scan && state.from !== null && until <= state.from) return { items: [], cursor };
    if (!state.scan) {
      state.scan = { until, token: "", pending: [], seen: [], boundary: [], visited: [], pages: 0, retriedAt: -1 };
      if (state.from === null) await watch.start?.(PREFIX + JSON.stringify(state));
    }
    const scan = state.scan;
    if (!scan.pending.length) {
      const path = request(kind, target, state.from, scan.until);
      const seen = new Set(scan.seen), previous = new Set(state.previous), visited = new Set(scan.visited);
      for (let n = 0; n < budget.pages && scan.token !== null; n++) {
        const result = await page(c, path, scan.token, gmail);
        if (result === null) {
          if (scan.pages <= scan.retriedAt) throw new Error("Google 分页令牌反复失效");
          scan.retriedAt = scan.pages;
          scan.pages = 0;
          scan.token = "";
          visited.clear();
          continue;
        }
        scan.pages++;
        if (scan.token) visited.add(digest(scan.token));
        const next = result.nextPageToken || null;
        if (next && visited.has(digest(next))) throw new Error("Google 返回了重复的分页令牌");
        const rows = (gmail ? result.threads : result.items) ?? [];
        if (rows.length > budget.size) throw new Error("Google 返回的列表格式不正确");
        for (const row of rows) {
          if (row.status === "cancelled") continue;
          const stamp = gmail ? 0 : Date.parse(row.updated ?? "");
          if (!Number.isFinite(stamp)) throw new Error("日程缺少有效的更新时间");
          if (!gmail && (stamp > scan.until || (state.from !== null && stamp < state.from - 1000))) continue;
          const key = digest(row.id, gmail ? row.historyId : stamp);
          if (seen.has(key)) continue;
          seen.add(key);
          // 同一时刻可以有任意多条。Gmail 的列表没有时间，只有带版本的会话能安全跨范围去重。
          if (!gmail && stamp >= scan.until - 1000) scan.boundary.push(key);
          if (!previous.has(key) || (gmail && !row.historyId)) scan.pending.push(row.id);
        }
        scan.token = next;
      }
      if (scan.token === null) {
        // 列表已经读完，不必等最后一批正文写完才释放翻页用的记录。
        state.previous = (gmail ? [...seen] : scan.boundary).slice(-HISTORY);
        scan.seen = scan.boundary = scan.visited = [];
      } else {
        scan.seen = [...seen].slice(-HISTORY);
        scan.visited = [...visited].slice(-HISTORY);
        scan.boundary = scan.boundary.slice(-HISTORY);
      }
    }
    // 只将这一小批交给宿主。它写完所有正文后才保存整个进度，任何一项失败都可重试。
    const items = scan.pending.splice(0, PER_PASS).map(key => gmail ? { kind: "thread", id: key } : { kind: "event", id: target + "/" + key });
    if (!scan.pending.length && scan.token === null) {
      state.from = scan.until;
      delete state.scan;
    }
    batches.add(c);
    return { items, cursor: PREFIX + JSON.stringify(state) };
  };
}
