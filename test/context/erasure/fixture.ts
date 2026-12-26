import { seqEach } from "../../../src/core/seq.ts";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { newId, now } from "../../../src/core/util.ts";
import { persistChatMessages, type LarkMessage } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import "../../../src/adapters/channels/lark/hooks/index.ts";

/** Everything the database says: every text column of every table but the search engine's own, whatever tables there are. */
export async function tablesWith(app: App, word: string, skip: string[] = []): Promise<string[]> {
  const out: string[] = [];
  const tables = (await all<{ name: string }>(app.db, "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '%\\_fts%' escape '\\'")).map((t) => t.name);
  for (const table of tables.filter((t) => !skip.includes(t))) {
    const columns = (await all<{ name: string; type: string }>(app.db, `select name, type from pragma_table_info('${table}')`)).filter((c) => !/int|real|blob/i.test(c.type)).map((c) => c.name);
    if (!columns.length) continue;
    // 一表读一遍，每列仍单独判断，保留所有命中位置。
    const tests = columns.map((c, i) => `max(case when cast("${c}" as text) like ? then 1 else 0 end) as c${i}`);
    const hits = (await one<Record<string, number>>(app.db, `select ${tests.join(",")} from "${table}"`, ...columns.map(() => `%${word}%`)))!;
    columns.forEach((c, i) => { if (hits[`c${i}`]) out.push(`${table}.${c}`); });
  }
  return out;
}

/** The files of the data directory with the word in them: not the database, nor the library's Git objects (which the receipt names). */
export function filesWith(app: App, word: string, dir = "."): string[] {
  return readdirSync(join(app.home, dir), { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === ".git" ? [] : filesWith(app, word, path);
    if (e.name.startsWith("omem.db")) return [];
    return readFileSync(join(app.home, path)).includes(word) ? [path.replaceAll("\\", "/")] : [];
  });
}

export const member = async (app: App, id: string, name: string) => { await createUser(app, { id, name }); return personalSpaceId(id); };

const started = Date.now(), east = 12 - new Date(started).getUTCHours();
/** A zone where it is about noon as the tests start: what waits for the night (rewrite.ts) must not find it is night already. */
export const NOON_ZONE = `Etc/GMT${east > 0 ? "-" : "+"}${Math.abs(east)}`;
/** That hour in `NOON_ZONE`, some days from now. */
export function clock(hour: number, days: number) {
  const day = new Date(started + east * 3600_000);
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + days, hour - east);
}

let minute = 0;
export function message(chat: string, id: string, text: string, from: { id: string; name: string }, more: Partial<LarkMessage> = {}): LarkMessage {
  const at = new Date(Date.UTC(2026, 11, 1, 2, minute++)).toISOString();
  return { message_id: `om_${id}`, chat_id: chat, msg_type: "text", content: text, create_time: at, sender: { id: from.id, name: from.name, sender_type: "user" }, ...more } as LarkMessage;
}
export const mei = { id: "ou_mei", name: "小梅" }, wang = { id: "ou_wang", name: "小王" }, lin = { id: "ou_lin", name: "小林" };

/** One person's copy of a chat, as capture writes it. */
export async function capture(app: App, userId: string, chat: string, messages: LarkMessage[], mode: "p2p" | "group" = "p2p", spaceId = personalSpaceId(userId)) {
  return persistChatMessages(app, { chatId: chat, spaceId, name: mode === "p2p" ? "小王" : "项目 A 群", chat: { mode, kind: mode }, messages, userId: userId === "owner" ? undefined : userId });
}

/** A finished run and what it recorded. */
export async function finishedRun(app: App, r: { kind: string; user: string; space?: string; title: string; input: Record<string, unknown>; output?: Record<string, unknown>; events?: [string, unknown][]; at?: string }) {
  const id = newId("r"), at = r.at ?? now();
  await run(app.db, "insert into runs(id, kind, space_id, status, title, input, output, user_id, created_at, finished_at) values(?,?,?,'done',?,?,?,?,?,?)", id, r.kind, r.space ?? personalSpaceId(r.user), r.title, JSON.stringify(r.input), JSON.stringify(r.output ?? {}), r.user, at, at);
  await seqEach(r.events ?? [], ([type, data], i) => run(app.db, "insert into run_events(run_id, seq, at, type, data) values(?,?,?,?,?)", id, i + 1, at, type, JSON.stringify(data)));
  return id;
}

export function storedFile(app: App, name: string, body: string) {
  mkdirSync(app.filesDir, { recursive: true });
  writeFileSync(join(app.filesDir, name), body);
  return name;
}
export const textOf = async (app: App, id: string) => (await one<{ text: string }>(app.db, "select text from sources where id = ?", id))!.text;
