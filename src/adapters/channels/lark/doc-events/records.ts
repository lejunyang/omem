import type { App } from "../../../../core/app.ts";
import { truncate } from "../../../../core/util.ts";

/** A Feishu API call as one bot; the error carries Feishu's code. */
export async function botCall(ref: string, method: "GET" | "POST", url: string, opts: { data?: unknown; params?: Record<string, unknown> } = {}) {
  const { larkClientFor } = await import("../../../../channels/lark-send.ts");
  let r: { code?: number; msg?: string; data?: any };
  try {
    r = await larkClientFor(ref).request({ method, url, ...opts });
  } catch (e) {
    const body = (e as { response?: { data?: { code?: number; msg?: string } } }).response?.data;
    throw Object.assign(new Error(`${body?.code ?? ""} ${body?.msg ?? (e as Error).message}`.trim()), { code: body?.code });
  }
  if (r?.code) throw Object.assign(new Error(`${r.code} ${r.msg ?? ""}`.trim()), { code: r.code });
  return r?.data ?? {};
}

/**
 * One record of a multidimensional table, as changed within a burst: Feishu may send a record several
 * times while someone types (and several records in one event); each record becomes its own rule event.
 * `before` keeps the first value seen in the burst, `after` the last; `heard` is when it was first heard.
 */
export type RecordChange = { tableId: string; recordId: string; action: "added" | "edited" | "deleted"; before: Map<string, CellValue>; after: Map<string, CellValue>; editors: Set<string>; heard: number; revision?: number };
/** A cell as the event gives it: the raw value, and the names of people when Feishu adds them. */
export type CellValue = { value: unknown; users?: string[] };

// ---- table fields: names, and values as a person reads them ---------------------------------------------

/** A field of a multidimensional table: its name, type (Feishu's number) and the options of a choice field. */
type FieldInfo = { name: string; type: number; options: Map<string, string> };
const FIELD_TTL_MS = 3600_000;
export const fieldSchemas = new Map<string, { at: number; fields: Map<string, FieldInfo> | null }>();
/** Tests: forget the field tables read so far. */
export function clearFieldSchemasForTests() {
  fieldSchemas.clear();
}

/**
 * The fields of one table, read as the bot once and kept an hour (or until the table's fields change):
 * record events name fields by id only. Unreadable (no permission, say): null, and the ids stay.
 */
async function tableFields(bot: string, appToken: string, tableId: string): Promise<Map<string, FieldInfo> | null> {
  const key = `${appToken}:${tableId}`;
  const c = fieldSchemas.get(key);
  if (c && Date.now() - c.at < FIELD_TTL_MS) return c.fields;
  let fields: Map<string, FieldInfo> | null = new Map();
  try {
    let pageToken: string | undefined;
    for (let i = 0; i < 10; i++) {
      const d = await botCall(bot, "GET", `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields`, { params: { page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) } });
      for (const f of (d.items ?? []) as { field_id?: string; field_name?: string; type?: number; property?: { options?: { id?: string; name?: string }[] } | null }[]) {
        if (!f.field_id) continue;
        const options = new Map((f.property?.options ?? []).filter((o) => o.id).map((o) => [o.id!, o.name ?? o.id!] as const));
        fields.set(f.field_id, { name: f.field_name || f.field_id, type: Number(f.type) || 0, options });
      }
      if (!d.has_more || !d.page_token) break;
      pageToken = d.page_token;
    }
  } catch {
    fields = null;
  }
  fieldSchemas.set(key, { at: Date.now(), fields });
  return fields;
}

/** Feishu's field types whose numbers are times: date, created time, modified time. */
const TIME_TYPES = new Set([5, 1001, 1002]);
/** Values often come as JSON in a string. */
const parsed = (raw: unknown) => {
  if (typeof raw !== "string") return raw;
  if (!/^\s*[[{"]/.test(raw)) return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

/**
 * A cell as a person reads it: text, numbers, single and multiple choices (option names when the
 * table's fields were read), people, dates, links, attachments. Anything else stays short JSON.
 */
export function cellText(cell: CellValue | undefined, f?: FieldInfo, timeZone?: string): string {
  if (!cell) return "（空）";
  if (cell.users?.length) return truncate(cell.users.join("、"), 200);
  const v = parsed(cell.value);
  if (v === null || v === undefined || v === "" || (Array.isArray(v) && !v.length)) return "（空）";
  const show = (x: unknown): string => {
    if (typeof x === "string") return f && TIME_TYPES.has(f.type) && /^\d{9,}$/.test(x) ? timeText(Number(x), timeZone) : (f?.options.get(x) ?? x);
    if (typeof x === "number") return f && TIME_TYPES.has(f.type) ? timeText(x, timeZone) : String(x);
    if (typeof x === "boolean") return x ? "是" : "否";
    if (!x || typeof x !== "object") return JSON.stringify(x ?? "");
    const o = x as Record<string, any>;
    if (typeof o.link === "string") return o.text && o.text !== o.link ? `${o.text}（${o.link}）` : o.link;
    if (typeof o.text === "string") return o.text;
    if (typeof o.name === "string" && o.name) return o.name;
    if (typeof o.en_name === "string" && o.en_name) return o.en_name;
    const ids = o.link_record_ids ?? o.record_ids;
    if (Array.isArray(ids)) return ids.join("、");
    if (Array.isArray(o.users)) return o.users.map((u: any) => u?.name || u?.en_name || u?.id || "").filter(Boolean).join("、");
    return JSON.stringify(o);
  };
  if (!Array.isArray(v)) return truncate(show(v), 200);
  // Rich text comes as segments (text, @, link) read in a row; choices, people and files as a list.
  const segments = v.every((x) => !!x && typeof x === "object" && typeof (x as any).type === "string" && ("text" in (x as any) || "link" in (x as any)));
  return truncate(v.map(show).join(segments ? "" : "、"), 200);
}

function timeText(n: number, timeZone?: string) {
  const ms = n < 1e12 ? n * 1000 : n;
  try {
    const s = new Intl.DateTimeFormat("sv-SE", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
    return s.endsWith(" 00:00") ? s.slice(0, -6) : s;
  } catch {
    return new Date(ms).toISOString();
  }
}

const ACTION_LABEL: Record<RecordChange["action"], string> = { added: "新增记录", edited: "修改记录", deleted: "删除记录" };
/** What one record's change says: which fields went from what to what, by name where the table was read. */
export async function recordText(app: App, bot: string, token: string, r: RecordChange) {
  const fields = r.tableId ? await tableFields(bot, token, r.tableId) : null;
  const tz = app.config.timezone;
  const same = (a?: CellValue, b?: CellValue) => JSON.stringify(a?.value) === JSON.stringify(b?.value) && JSON.stringify(a?.users) === JSON.stringify(b?.users);
  const changes = [...new Set([...r.before.keys(), ...r.after.keys()])]
    .filter((k) => !same(r.before.get(k), r.after.get(k)))
    .map((k) => {
      const f = fields?.get(k);
      const name = f?.name ?? k;
      if (r.action === "added") return `${name}：${cellText(r.after.get(k), f, tz)}`;
      if (r.action === "deleted") return `${name}：${cellText(r.before.get(k), f, tz)}`;
      return `${name}：${cellText(r.before.get(k), f, tz)} → ${cellText(r.after.get(k), f, tz)}`;
    });
  return `${ACTION_LABEL[r.action]} ${r.recordId}${r.tableId ? `（表 ${r.tableId}）` : ""}${changes.length ? `：${changes.join("；")}` : ""}`;
}
