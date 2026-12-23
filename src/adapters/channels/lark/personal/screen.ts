import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import type { CapturePolicy } from "../../../../core/config.ts";
import { personalSpaceId } from "../../../../core/users.ts";
import { json } from "../../../../core/util.ts";
import { noteChecks } from "../../../../kernel/identity/capture/checks.ts";
import { isTeam, nothingOn } from "../../../../kernel/identity/capture/filters.ts";
import { SCOPES, type CaptureScope } from "../../../../kernel/identity/capture/rules.ts";
import { screen, secretsIn, type Material, type Piece, type Screened } from "../../../../kernel/identity/capture/screen.ts";
import { currentLarkMaterials } from "../messages/recall-material.ts";
import { fmtTime, messageText, parentOf, type LarkMessage } from "../messages/lark-messages.ts";
import type { ChatCapture } from "./chats.ts";

/**
 * Messages on their way in, before they part into the chat's text, their rows and the events rules and “有人找你” go by
 * (docs/v2/context/capture-privacy.md 5.2): what plugins and the look for passwords and keys made of them goes to all
 * three. Throws MaterialHeld when one has to look and does not answer: the caller stores nothing and does not move its
 * cursor, or notes which messages the bot heard (they are on record, and read again by their ids).
 */
export type Heard = {
  /** Without those left out; a covered one says what is kept of it. */
  messages: LarkMessage[];
  /** What persistChatMessages takes with them. */
  store: { labels?: string[]; quotes?: ReadonlyMap<string, string> };
  /** Who the chat's copy is for now that one of them said so; null: as its person has it. */
  scope: CaptureScope | null;
  /** What is done with this one, a plugin's “只收下” included. */
  policy(m: LarkMessage, said: CapturePolicy): CapturePolicy;
  /** The same for messages only fetched because one of these replies to them. */
  cover(messages: LarkMessage[]): Promise<LarkMessage[]>;
};
type From = { /** Null: a chat bound to a team's space, the team's own. */ userId: string | null; chatId: string; name: string; does: ChatCapture | null; /** Where it goes; asked only when something is turned on. */ space: () => string; messages: LarkMessage[] };

const coveredBy = (m: LarkMessage, s: Screened | undefined): LarkMessage => (!s ? m : { ...m, ...(s.text === undefined ? {} : { content: s.text, raw_content: undefined, covered: true as const }), ...(s.tags.length ? { labels: s.tags } : {}) });

const piecesOf = (messages: LarkMessage[]): Piece[] => messages.filter((m) => m.msg_type !== "system").map((m) => ({ id: m.message_id, text: messageText(m), sender: m.sender?.name ?? "", at: fmtTime(m.create_time) }));

/** With nothing turned on: only what passwords and keys there are is labelled. No waiting, and nothing written unless there are some. */
export const labelsNow = (app: App, from: Pick<From, "userId" | "chatId" | "name" | "messages">): { labels?: string[] } => { const found = secretsNow(app, from); return found.size ? { labels: labels(found) } : {}; };
function secretsNow(app: App, from: Pick<From, "userId" | "chatId" | "name" | "messages">) {
  const about = { channel: "lark", kind: "chat", target: from.chatId };
  const found = secretsIn(app, { moment: "collect", userId: from.userId, spaceId: "", team: false, kind: "chat", from: "lark", title: from.name, about }, piecesOf(from.messages));
  for (const [id, f] of found) noteChecks(app, { userId: from.userId, ...about, messageId: id, name: from.name }, [{ moment: "collect", by: "secret", label: "账号密码", result: "tag", tags: f.tags }]);
  return found;
}

export async function hear(app: App, from: From): Promise<Heard> {
  const now = nothingOn(app) && secretsNow(app, from);
  if (now) return { messages: now.size ? from.messages.map((m) => coveredBy(m, now.get(m.message_id))) : from.messages, store: now.size ? { labels: labels(now) } : {}, scope: null, policy: (_, said) => said, cover: async (more) => more };
  const { messages, does } = from, about = { channel: "lark", kind: "chat", target: from.chatId }, pieces = piecesOf(messages);
  const spaceId = from.space(), team = isTeam(app, spaceId);
  const m: Material = { moment: "collect", userId: from.userId, spaceId, team, kind: "chat", from: "lark", title: from.name, about };
  const scope = does && does.scope.by !== "default" ? does.scope.value : null;
  for (const [i, x] of messages.filter((x) => x.msg_type !== "system").entries()) if (does) pieces[i].said = { collect: does.of(x).by !== "default", scope };
  const quoted = parentsElsewhere(app, from, spaceId);
  const found = await screen(app, m, [...pieces, ...quoted]);
  // In a team's space a message said to be its person's alone is not kept at all: there is no telling lines of a chat apart.
  const out = (id: string) => { const f = found.get(id); return f?.keep === "skip" || (team && !!f?.scope && f.scope !== "shared"); };
  const kept = messages.filter((x) => !out(x.message_id)).map((x) => coveredBy(x, found.get(x.message_id)));
  const said = kept.flatMap((x) => found.get(x.message_id)?.scope ?? []);
  // One of them said so before: it holds for the chat, whatever this batch is about.
  const before = does && !scope ? from.userId && pluginScope(app, from.userId, from.chatId) : null;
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
function parentsElsewhere(app: App, from: From, spaceId: string): Piece[] {
  const here = new Set(from.messages.map((m) => m.message_id));
  const parents = [...new Set(currentLarkMaterials(app, from.chatId, from.messages).map(parentOf).filter((p) => p && !here.has(p)))];
  return parents.flatMap((id) => all<{ content: string; sender: string }>(app.db, `select content, sender_name sender from lark_messages m where chat_id = ? and message_id = ?
    and not exists (select 1 from lark_message_lines l join sources s on s.id = l.source_id where l.message_id = m.message_id and s.space_id = ?)`, from.chatId, id, spaceId)
    .map((r) => ({ id, text: r.content, sender: r.sender, quiet: true as const })));
}

function pluginScope(app: App, userId: string, chatId: string): CaptureScope | null {
  const meta = json<{ captureScope?: CaptureScope; scopeBy?: string }>(one<{ meta: string }>(app.db, "select meta from sources where space_id = ? and uri = ?", personalSpaceId(userId), `lark:${chatId}`)?.meta, {});
  return meta.scopeBy ? meta.captureScope ?? null : null;
}
