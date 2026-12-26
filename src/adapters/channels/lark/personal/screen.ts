import { seqFilter, seqFlatMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import type { CapturePolicy } from "../../../../core/config.ts";
import { personalSpaceId } from "../../../../core/users.ts";
import { json } from "../../../../core/util.ts";
import { noteChecks, openIn } from "../../../../kernel/identity/capture/checks.ts";
import { isTeam, nothingOn } from "../../../../kernel/identity/capture/filters.ts";
import { judge, noteVerdict, undecided, type ToJudge } from "../../../../kernel/identity/capture/judge.ts";
import { refused, SCOPES, theirWord, type CaptureScope } from "../../../../kernel/identity/capture/rules.ts";
import { screen, secretsIn, type Material, type Piece, type Screened } from "../../../../kernel/identity/capture/screen.ts";
import { currentLarkMaterials } from "../messages/recall-material.ts";
import { fmtTime, messageText, parentOf, timeMs, type LarkMessage } from "../messages/lark-messages.ts";
import type { ChatCapture, Lean } from "./chats.ts";

/**
 * Messages on their way in, before they part into the chat's text, their rows and the events rules and “有人找你” go by
 * (docs/v2/context/capture-privacy.md 5.2): what plugins and the look for passwords and keys made of them goes to all
 * three. Then a model judges what is left by its person's own sentences, where one of those decides (3.2). Throws
 * MaterialHeld when one has to look and does not answer: the caller stores nothing and does not move its cursor, or notes
 * which messages the bot heard (they are on record, and read again by their ids).
 */
export type Heard = {
  /** Without those left out; a covered one says what is kept of it. */
  messages: LarkMessage[];
  /** What persistChatMessages takes with them. */
  store: { labels?: string[]; quotes?: ReadonlyMap<string, string> };
  /** Who the chat's copy is for now that one of them said so, or that some of it is not judged yet; null: as its person has it. */
  scope: Lean | null;
  /** What is done with this one, a plugin's “只收下” included. */
  policy(m: LarkMessage, said: CapturePolicy): CapturePolicy;
  /** The same for messages only fetched because one of these replies to them. */
  cover(messages: LarkMessage[]): Promise<LarkMessage[]>;
};
type From = { /** Null: a chat bound to a team's space, the team's own. */ userId: string | null; chatId: string; name: string; does: ChatCapture | null; /** Where it goes; asked only when something is turned on. */ space: () => string | Promise<string>; messages: LarkMessage[] };

const coveredBy = (m: LarkMessage, s: Screened | undefined): LarkMessage => (!s ? m : { ...m, ...(s.text === undefined ? {} : { content: s.text, raw_content: undefined, covered: true as const }), ...(s.tags.length ? { labels: s.tags } : {}) });

const piecesOf = (messages: LarkMessage[]): Piece[] => messages.filter((m) => m.msg_type !== "system").map((m) => ({ id: m.message_id, text: messageText(m), sender: m.sender?.name ?? "", at: fmtTime(m.create_time) }));

/** With nothing turned on: only what passwords and keys there are is labelled. No waiting, and nothing written unless there are some. */
export const labelsNow = async (app: App, from: Pick<From, "userId" | "chatId" | "name" | "messages">): Promise<{ labels?: string[] }> => { const found = await secretsNow(app, from); return found.size ? { labels: labels(found) } : {}; };
async function secretsNow(app: App, from: Pick<From, "userId" | "chatId" | "name" | "messages">) {
  const about = { channel: "lark", kind: "chat", target: from.chatId };
  const found = secretsIn(app, { moment: "collect", userId: from.userId, spaceId: "", team: false, kind: "chat", from: "lark", title: from.name, about }, piecesOf(from.messages));
  for (const [id, f] of found) await noteChecks(app, { userId: from.userId, ...about, messageId: id, name: from.name }, [{ moment: "collect", by: "secret", label: "账号密码", result: "tag", tags: f.tags }]);
  return found;
}

export async function hear(app: App, from: From): Promise<Heard> {
  const heard = await pastPlugins(app, from);
  return from.userId && from.does?.book.sentences.size ? judged(app, { ...from, userId: from.userId, does: from.does }, heard) : heard;
}
async function pastPlugins(app: App, from: From): Promise<Heard> {
  const now = await nothingOn(app) && await secretsNow(app, from);
  if (now) return { messages: now.size ? from.messages.map((m) => coveredBy(m, now.get(m.message_id))) : from.messages, store: now.size ? { labels: labels(now) } : {}, scope: null, policy: (_, said) => said, cover: async (more) => more };
  const { messages, does } = from, about = { channel: "lark", kind: "chat", target: from.chatId }, pieces = piecesOf(messages);
  const spaceId = await from.space(), team = await isTeam(app, spaceId);
  const m: Material = { moment: "collect", userId: from.userId, spaceId, team, kind: "chat", from: "lark", title: from.name, about };
  const scope = does && does.scope.by !== "default" ? does.scope.value : null;
  for (const [i, x] of messages.filter((x) => x.msg_type !== "system").entries()) if (does) pieces[i].said = { collect: theirWord(await does.of(x)), scope };
  const quoted = (await parentsElsewhere(app, from, spaceId)).map((p) => p.piece);
  const found = await screen(app, m, [...pieces, ...quoted]);
  // In a team's space a message said to be its person's alone is not kept at all: there is no telling lines of a chat apart.
  const out = (id: string) => { const f = found.get(id); return f?.keep === "skip" || (team && !!f?.scope && f.scope !== "shared"); };
  const kept = messages.filter((x) => !out(x.message_id)).map((x) => coveredBy(x, found.get(x.message_id)));
  const said = kept.flatMap((x) => found.get(x.message_id)?.scope ?? []);
  // One of them said so before: it holds for the chat, whatever this batch is about.
  const before = does && !scope ? from.userId && await pluginScope(app, from.userId, from.chatId) : null;
  const strictest = SCOPES.find((s) => said.includes(s) || before === s) ?? null;
  return {
    messages: kept, scope: strictest !== scope ? strictest : null,
    store: { labels: labels(new Map([...found].filter(([id]) => kept.some((x) => x.message_id === id)))), quotes: new Map(quoted.flatMap((q) => { const f = found.get(q.id); return f?.keep === "skip" ? [[q.id, "［这条没有收下］"]] : f?.text !== undefined ? [[q.id, f.text]] : []; })) },
    policy: (x, was) => (found.get(x.message_id)?.keep === "store" && was !== "skip" ? "store" : was),
    async cover(more) {
      const seen = more.length ? await screen(app, m, more.map((x) => ({ id: x.message_id, text: messageText(x), sender: x.sender?.name ?? "", quiet: true }))) : new Map<string, Screened>();
      return more.filter((x) => seen.get(x.message_id)?.keep !== "skip").map((x) => coveredBy(x, seen.get(x.message_id)));
    },
  };
}
const labels = (found: Map<string, Screened>) => [...new Set([...found.values()].flatMap((f) => f.tags))];

/** What these reply to that is on record, but not from this copy: its words have not been looked at for it. */
async function parentsElsewhere(app: App, from: Pick<From, "chatId" | "messages">, spaceId: string): Promise<{ piece: Piece; message: LarkMessage }[]> {
  const here = new Set(from.messages.map((m) => m.message_id));
  const parents = [...new Set((await currentLarkMaterials(app, from.chatId, from.messages)).map(parentOf).filter((p) => p && !here.has(p)))];
  return seqFlatMap(parents, async (id) => (await all<{ content: string; sender: string; at: number }>(app.db, `select content, sender_name sender, create_ms at from lark_messages m where chat_id = ? and message_id = ?
    and not exists (select 1 from lark_message_lines l join sources s on s.id = l.source_id where l.message_id = m.message_id and s.space_id = ?)`, from.chatId, id, spaceId))
    .map((r) => ({ piece: { id, text: r.content, sender: r.sender, quiet: true as const }, message: { message_id: id, msg_type: "text", content: r.content, create_time: String(r.at), sender: { id: "", name: r.sender } } })));
}

async function pluginScope(app: App, userId: string, chatId: string): Promise<CaptureScope | null> {
  const meta = json<{ captureScope?: CaptureScope; scopeBy?: string }>((await one<{ meta: string }>(app.db, "select meta from sources where space_id = ? and uri = ?", personalSpaceId(userId), `lark:${chatId}`))?.meta, {});
  return meta.scopeBy === "plugin" ? meta.captureScope ?? null : null;
}

// ---- by their own sentences ----------------------------------------------------------

type Theirs = Pick<From, "chatId" | "name" | "space"> & { userId: string; does: ChatCapture };
const NOT_YET = "［这条还没判过］";

async function judged(app: App, from: Theirs, heard: Heard): Promise<Heard> {
  const quotes = new Map(heard.store.quotes), open = await judgeQuoted(app, from, heard.messages);
  const came = await judgeMessages(app, from, heard.messages);
  for (const id of open) quotes.set(id, NOT_YET);
  // Some of it waits for a model: the chat stays with them till then.
  const { does, chatId, userId } = from, scope = heard.scope ?? does.scope.value;
  const waits = scope !== "private" && await openIn(app, userId, "lark", chatId);
  return {
    ...heard, messages: heard.messages.filter((m) => came.get(m.message_id) !== "out"), scope: waits ? "unjudged" : heard.scope, store: { ...heard.store, quotes },
    async cover(more) {
      const covered = await heard.cover(more);
      await ask(app, from, covered, covered);
      return seqFilter(covered, async (m) => !refused(await does.of(m)) && !(await does.asks(m)).length);
    },
  };
}

const outcome = async (from: Theirs, id: string) => ({ userId: from.userId, id, about: { userId: from.userId, channel: "lark", kind: "chat", target: from.chatId, messageId: id, name: from.name }, space: await from.space() });
async function ask(app: App, from: Theirs, messages: LarkMessage[], open: LarkMessage[]) {
  const pieces = await seqFlatMap(open, async (m): Promise<ToJudge[]> => {
    const sentences = await from.does.asks(m);
    return sentences.length ? [{ id: m.message_id, text: messageText(m), sender: m.sender?.name ?? "", about: (await outcome(from, m.message_id)).about, ask: sentences }] : [];
  });
  if (pieces.length) await judge(app, { userId: from.userId, kind: "chat", title: from.name, pieces, before: await earlier(app, from, messages) });
}
/**
 * What became of each message a sentence of theirs decides about: `out`, not kept; `open`, kept though not judged yet.
 * The others are not in it. What goes right into a team's space, and what only a sentence would have kept, waits.
 */
export async function judgeMessages(app: App, from: Theirs, messages: LarkMessage[]): Promise<Map<string, "out" | "open" | "kept">> {
  const { does } = from, came = new Map<string, "out" | "open" | "kept">(), open = await seqFilter(messages, async (m) => (await does.asks(m)).length);
  if (!open.length) return came;
  await ask(app, from, messages, open);
  const team = await isTeam(app, await from.space());
  for (const m of open) {
    const left = await does.asks(m), d = await does.of(m), o = await outcome(from, m.message_id);
    if (left.length) came.set(m.message_id, await undecided(app, o, left, !team && d.value !== "skip") ? "open" : "out");
    else {
      if (!await noteVerdict(app, o, does.book, d) && refused(d)) await does.note(m);
      came.set(m.message_id, refused(d) ? "out" : "kept");
    }
  }
  return came;
}

/** Said in this chat just before these, as this person's copy has it. */
async function earlier(app: App, from: Theirs, messages: LarkMessage[]): Promise<string[]> {
  const first = Math.min(...messages.map((m) => timeMs(m.create_time)));
  return (await all<{ sender: string; content: string; redactions: string | null }>(app.db, `select m.sender_name sender, m.content, l.redactions from lark_messages m
    join lark_message_lines l on l.message_id = m.message_id join sources s on s.id = l.source_id where m.chat_id = ? and m.create_ms < ? and s.space_id = ? and s.deleted_at is null
    order by m.create_ms desc limit 4`, from.chatId, first, await from.space())).reverse()
    .map((r) => `${r.sender}：${(json<{ text?: string }>(r.redactions, {}).text ?? r.content).replace(/\s+/g, " ").slice(0, 200)}`);
}
/** What these reply to, on record out of someone else's copy only: judged for this one before it is quoted here. Gives what nobody could tell. */
async function judgeQuoted(app: App, from: Theirs, messages: LarkMessage[]): Promise<string[]> {
  const asked = messages.filter((m) => parentOf(m));
  if (!asked.length) return [];
  const quoted = (await parentsElsewhere(app, { chatId: from.chatId, messages }, await from.space())).map((p) => p.message);
  await ask(app, from, messages, await seqFilter(quoted, async (m) => (await from.does.asks(m)).length));
  return (await seqFilter(quoted, async (m) => (await from.does.asks(m)).length)).map((m) => m.message_id);
}
