import type { App } from "../../../../core/app.ts";
import { one, run } from "../../../../core/db.ts";
import { json, now } from "../../../../core/util.ts";
import { larkCli } from "../lark-cli.ts";

export type Person = { id?: string; name: string; host?: boolean; bot?: boolean };
export type Row = {
  meeting_id: string;
  meeting_no: string | null;
  topic: string;
  calendar_event_id: string | null;
  status: "seen" | "asked" | "listening" | "joined" | "declined" | "passed" | "ended";
  participants: string;
  /** How many the calendar event invited; null while unknown. */
  invited: number | null;
  plan: string | null;
  bots: string;
  source_id: string | null;
  space_id: string | null;
  page_token: string | null;
  reader: string | null;
  agent_seq: number;
  agent_at: string | null;
  error: string | null;
  started_at: string;
  ended_at: string | null;
  minutes_token: string | null;
  /** Answering in the meeting chat (meeting-answers.ts), JSON. */
  answers: string;
  /** Started in this group (groupMeetingStarted); null for meetings found by the owner joining. */
  chat_id: string | null;
  chat_name: string | null;
  started_by: string | null;
  /** 1 once the owner is in the meeting; 0 for a group's meeting they have not joined. */
  owner_in: number;
  updated_at: string;
};
export const str = (x: unknown) => (typeof x === "string" && x.trim() ? x.trim() : typeof x === "number" ? String(x) : undefined);

/** A meeting's id from its number, as bot `ref`: the latest meeting with that number since an hour before `startMs`. */
export async function resolveMeetingId(app: App, ref: string, no: string, startMs: number): Promise<string | undefined> {
  if (!/^\d{9}$/.test(no)) return undefined;
  const sec = (t: number) => String(Math.floor(t / 1000));
  const from = (Number.isFinite(startMs) ? startMs : Date.now()) - 3600_000;
  const d = await botCall(ref, "GET", "/open-apis/vc/v1/meetings/list_by_no", { params: { meeting_no: no, start_time: sec(from), end_time: sec(Date.now() + 600_000), page_size: 20 } });
  await sample(app, "list-by-no", d);
  const list = (d?.meeting_briefs ?? d?.items ?? []) as Record<string, unknown>[];
  const hit = (Array.isArray(list) ? list : []).filter((b) => !b.meeting_no || str(b.meeting_no) === no).at(-1);
  return str(hit?.id ?? hit?.meeting_id);
}

// ---- calls as one of omem's bots -------------------------------------------------------------------

/** A Feishu API call as one bot; an error says what to check (meeting settings, the app's permissions). */
export async function botCall(ref: string, method: "GET" | "POST", url: string, opts: { data?: unknown; params?: Record<string, unknown> } = {}) {
  const { larkClientFor } = await import("../messages/lark-send.ts");
  let r: { code?: number; msg?: string; data?: any };
  try {
    r = await larkClientFor(ref).request({ method, url, ...opts });
  } catch (e) {
    const body = (e as { response?: { data?: { code?: number; msg?: string } } }).response?.data;
    throw new Error(explainVc(body?.code, body?.msg ?? (e as Error).message));
  }
  if (r?.code && r.code !== 0) throw new Error(explainVc(r.code, r.msg ?? ""));
  return r?.data ?? r;
}

export class MeetingEnded extends Error {}

function explainVc(code: number | undefined, msg: string) {
  const text = `${code ?? ""} ${msg}`.trim();
  if (code === 10022 || /AI Summary.*(off|disabled)/i.test(msg))
    return "这场会议没有打开 AI 纪要，机器人进不来（10022）：请主持人在会议里打开「AI 纪要」；也可以打开后在会议里直接邀请机器人";
  if (code === 20001 || /meeting.*(end|over|finish)|会议已结束/i.test(msg)) return `会议已结束（${text}）`;
  if (code === 121003 || /no permission|agent.*disabled|allow.*agent/i.test(msg))
    return `会议不让机器人进（${text}）：检查会议是否打开“允许智能体加入”和 AI 纪要、会议号、密码、等候室或入会审批、是否限制了入会身份`;
  if (code === 99991672 || code === 99991679 || /scope|permission denied|access denied/i.test(msg)) return `应用缺少会议权限（${text}）：到规则页看权限检查里的申请链接`;
  return text;
}

// ---- reading what happens in the meeting --------------------------------------------------------
export type NormEvent = { id: string; type: string; at: number; items: Record<string, any>[]; actors: Record<string, any>[] };

/** One page run of in-meeting events, as a bot in the meeting or as the owner. */
export async function fetchEvents(app: App, row: Row, reader: string, token: string | null): Promise<{ events: NormEvent[]; token: string | null; ended: boolean }> {
  const events: NormEvent[] = [];
  let next = token;
  try {
    if (reader === "user") {
      const v = await larkCli(["vc", "+meeting-events", "--as", "user", "--meeting-id", row.meeting_id, "--page-all", "--format", "json", ...(next ? ["--page-token", next] : [])], 60_000);
      const d = v?.data ?? v;
      await sample(app, "events:user", v);
      events.push(...normalize(d));
      next = str(d?.page_token) ?? next;
    } else {
      for (let page = 0; page < 20; page++) {
        const d = await botCall(reader.slice(4), "GET", "/open-apis/vc/v1/bots/events", { params: { meeting_id: row.meeting_id, page_size: 100, ...(next ? { page_token: next } : {}) } });
        await sample(app, "events:bot", d);
        events.push(...normalize(d));
        next = str(d?.page_token) ?? next;
        if (!d?.has_more) break;
      }
    }
  } catch (e) {
    if (/会议已结束|20001|meeting.*(end|over)/i.test((e as Error).message)) return { events, token: next, ended: true };
    throw e;
  }
  return { events, token: next, ended: false };
}

/** Events from either form: lark-cli's (event_type + payload) or the API's (activity_event_type + *_items). */
function normalize(d: any): NormEvent[] {
  const list: any[] = d?.events ?? d?.items ?? d?.event_list ?? [];
  const out: NormEvent[] = [];
  for (const e of Array.isArray(list) ? list : []) {
    const type = String(e.event_type ?? e.activity_event_type ?? e.type ?? "");
    const payload = e.payload ?? e;
    const items = payload?.[`${type}_items`] ?? payload?.items ?? [];
    out.push({ id: String(e.event_id ?? e.id ?? ""), type, at: ms(e.event_time ?? e.create_time ?? e.time) ?? Date.now(), items: Array.isArray(items) ? items : [], actors: Array.isArray(e.actors) ? e.actors : [] });
  }
  return out;
}

export function ms(x: unknown): number | undefined {
  if (x === undefined || x === null || x === "") return undefined;
  const n = Number(x);
  if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
  const t = Date.parse(String(x));
  return Number.isNaN(t) ? undefined : t;
}

/** Who an item is about (speaker, sender, participant), falling back to the event's actor. */
export function person(it: Record<string, any>, e: NormEvent): Person | null {
  const u = it.participant ?? it.speaker ?? it.sender ?? it.user ?? it.operator ?? (it.name || it.user_name ? it : e.actors[0]);
  if (!u) return null;
  const id = str(typeof u.id === "object" ? (u.id.open_id ?? u.id.user_id) : u.id) ?? str(u.open_id ?? u.user_id);
  const name = str(u.name ?? u.user_name ?? u.display_name ?? u.nick_name ?? u.label) ?? id;
  if (!name) return null;
  // user_type 10 is an app (an agent such as omem's bot); participant_type says so in the owner's view.
  const bot = u.user_type === 10 || /bot|agent|app/i.test(String(u.participant_type ?? ""));
  return { id, name, ...(/host|主持/i.test(String(u.role ?? it.role ?? "")) || u.is_host ? { host: true } : {}), ...(bot ? { bot: true } : {}) };
}

/**
 * What Feishu actually sent, kept for checking the field names this code guesses at (the newest of
 * each kind, cut to 20 000 characters, in kv `lark_meeting_samples`). Read it with
 * `select value from kv where key = 'lark_meeting_samples'`.
 */
export async function sample(app: App, kind: string, value: unknown) {
  try {
    const all_ = json<Record<string, { at: string; value: string }>>((await one<{ value: string }>(app.db, "select value from kv where key = 'lark_meeting_samples'"))?.value, {});
    const text = JSON.stringify(value);
    // An empty page says little: keep the last one that had events.
    if (/^events:/.test(kind) && all_[kind] && !/"event_id"|"_items"/.test(text)) return;
    all_[kind] = { at: now(), value: text.slice(0, 20_000) };
    await run(app.db, "insert into kv(key,value) values('lark_meeting_samples', ?) on conflict(key) do update set value = excluded.value", JSON.stringify(all_));
  } catch {}
}
export const log = (text: string) => console.log(`[omem] 会议：${text}`);

export function findKey(v: unknown, key: string, depth = 0): string | undefined {
  if (!v || typeof v !== "object" || depth > 6) return undefined;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (k === key && typeof x === "string" && x) return x;
    const found = findKey(x, key, depth + 1);
    if (found) return found;
  }
  return undefined;
}
