import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { personalSpaceId } from "../../core/users.ts";
import { HttpError, json } from "../../core/util.ts";
import type { EraseScope } from "../../kernel/base/erase-scope.ts";
import { channelErasures, erasureOf, type ChannelErasure } from "../../kernel/channels/erasure-points.ts";
import { chatAddress } from "../../kernel/identity/capture/blocks.ts";
import { sourceFamily } from "../shared/range.ts";
import { canonicalSourceId } from "../sources/links/duplicates.ts";
import { eraseRight } from "./access.ts";

const id = z.string().min(1).max(200);
const when = z.string().refine((v) => !Number.isNaN(Date.parse(v)), "时间要是 ISO 格式");
/** What is to be deleted, as the person says it (docs/v2/context/capture-privacy.md 4.1). */
export const scopeSchema: z.ZodType<EraseScope> = z.discriminatedUnion("kind", [
  /** Materials by id, or what was ticked in a search or a list: a chat's lines (`from`, `to`) or all of the conversation (`chat`), any other material whole. */
  z.object({ kind: z.literal("sources"), sources: z.array(z.object({ id, from: z.number().int().min(1).optional(), to: z.number().int().min(1).optional(), /** All of the conversation it is of; anything else whole. */ chat: z.literal(true).optional() })).min(1).max(500) }),
  /** A whole conversation: every month put aside, and what was sent in it. */
  z.object({ kind: z.literal("chat"), source: id }),
  z.object({ kind: z.literal("messages"), source: id, messages: z.array(id).min(1).max(2000) }),
  /** A period: of one conversation, or of everything collected into one's own space then (talks with the assistant are deleted on their own page). */
  z.object({ kind: z.literal("period"), from: when, to: when, chat: id.optional() }),
  /** Someone: the private chats with them, and what they said, or was said to them, in one's own copies of groups. */
  z.object({ kind: z.literal("person"), person: z.string().min(1).max(200) }),
]);
export type Scope = EraseScope;

/** Which materials, and which lines of them; null: all of it. */
export type Targets = Map<string, Set<number> | null>;
export type Resolved = {
  targets: Targets;
  /** The messages on the lines of targets taken in part, by source: line → message id. */
  messages: Map<string, Map<number, string>>;
  /** Someone else's: only a manager of their space can. `shared`: collected by others as well. */
  apply: string[];
  shared: string[];
  /** Some of it is not their own but in a space they manage: they say why. */
  managed: boolean;
};

type Line = { sourceId: string; line: number; message?: string };

/** The channel's own answer for the messages it keeps, and the other lines by what they say of when and who. */
function linesOf(app: App, sources: string[], what: Parameters<ChannelErasure["find"]>[2], byText?: (at: number, head: string) => boolean): Line[] {
  const known = new Map<ChannelErasure, string[]>(), out: Line[] = [];
  for (const s of sources) {
    const c = erasureOf(uriOf(app, s));
    if (c) known.set(c, [...(known.get(c) ?? []), s]);
    if (!byText) continue;
    const kept = new Set(c?.lines(app, s).map((l) => l.line));
    for (const l of linesByText(app, s, byText)) if (!kept.has(l.line)) out.push(l);
  }
  for (const [c, ids] of known) for (const l of c.find(app, ids, what)) out.push(l);
  return out;
}
const textOf = (app: App, sourceId: string) => (one<{ text: string }>(app.db, "select text from sources where id = ?", sourceId)?.text ?? "").split("\n");
const uriOf = (app: App, sourceId: string) => one<{ uri: string }>(app.db, "select uri from sources where id = ?", sourceId)?.uri ?? "";
const HEAD = /^\[(\d{4}-\d\d-\d\d) (\d\d:\d\d)[^\]]*\] ([^:：]{0,80})[:：]/;
const linesByText = (app: App, sourceId: string, wanted: (at: number, head: string) => boolean): Line[] => textOf(app, sourceId).flatMap((l, i) => {
  const m = HEAD.exec(l);
  return m && wanted(Date.parse(`${m[1]}T${m[2]}:00Z`), m[3]) ? [{ sourceId, line: i + 1 }] : [];
});

export function resolveScope(app: App, userId: string, scope: Scope): Resolved {
  const out: Resolved = { targets: new Map(), messages: new Map(), apply: [], shared: [], managed: false };
  const own = personalSpaceId(userId);
  const find = (raw: string) => {
    const s = one<{ id: string; space_id: string; kind: string; deleted_at: string | null }>(app.db, "select id, space_id, kind, deleted_at from sources where id = ?", canonicalSourceId(app, raw));
    if (!s || s.deleted_at || eraseRight(app, userId, s.id) === "none") throw new HttpError(404, `材料不存在：${raw}`);
    return s;
  };
  const whole = (ids: Iterable<string>) => { for (const s of ids) out.targets.set(s, null); };
  const lines = (found: Line[]) => {
    for (const l of found) {
      const at = out.targets.get(l.sourceId);
      if (at === null) continue;
      (at ?? out.targets.set(l.sourceId, new Set()).get(l.sourceId)!).add(l.line);
      if (l.message) (out.messages.get(l.sourceId) ?? out.messages.set(l.sourceId, new Map()).get(l.sourceId)!).set(l.line, l.message);
    }
  };
  const family = (s: { id: string; space_id: string }) => sourceFamily(app, s.id, s.space_id);
  const chatsOf = (s: { id: string; space_id: string }) => family(s).filter((f) => f.chat).map((f) => f.id);
  const conversation = (s: { id: string; space_id: string }) => {
    whole(family(s).map((f) => f.id));
    // A file sent in it and filed in another space since, when it is theirs there too.
    const base = chatAddress(uriOf(app, s.id));
    for (const { id } of all<{ id: string }>(app.db, "select id from spaces where id <> ?", s.space_id))
      whole(all<{ id: string }>(app.db, "select id from sources where space_id = ? and uri > ? and uri < ? and deleted_at is null", id, `${base}/`, `${base}0`).flatMap((f) => (eraseRight(app, userId, f.id) === "own" ? [f.id] : [])));
  };

  if (scope.kind === "sources") {
    for (const t of scope.sources) {
      const s = find(t.id);
      if (t.chat && s.kind === "chat") conversation(s);
      else if (s.kind === "chat" && t.from) {
        const to = t.to ?? t.from;
        lines(Array.from({ length: Math.min(to - t.from, 20_000) + 1 }, (_, i) => ({ sourceId: s.id, line: t.from! + i })));
        lines((erasureOf(uriOf(app, s.id))?.lines(app, s.id, t.from, to) ?? []).map((l) => ({ sourceId: s.id, ...l })));
      } else whole([s.id]);
    }
  } else if (scope.kind === "chat") {
    const s = find(scope.source);
    if (s.kind !== "chat") throw new HttpError(400, "这份材料不是会话");
    conversation(s);
  } else if (scope.kind === "messages") {
    lines(linesOf(app, chatsOf(find(scope.source)), { ids: scope.messages }));
  } else if (scope.kind === "period") {
    const from = Date.parse(scope.from), to = Date.parse(scope.to);
    if (!(from <= to)) throw new HttpError(400, "开始时间要早于结束时间");
    const chats = scope.chat ? chatsOf(find(scope.chat)) : liveChats(app, own);
    lines(linesOf(app, chats, { from, to }, (at) => at >= from && at <= to));
    if (!scope.chat) whole(all<{ id: string }>(app.db, `select id from sources where space_id = ? and deleted_at is null and kind not in ('chat','code','work','activity','conversation')
      and captured_at >= ? and captured_at <= ?`, own, new Date(from).toISOString(), new Date(to).toISOString()).map((r) => r.id));
  } else {
    const names = new Set([scope.person, ...channelErasures().flatMap((c) => c.names(app, scope.person))]);
    const found = linesOf(app, liveChats(app, own), { person: scope.person }, (_, head) => names.has(head) || [...names].some((n) => head.startsWith(`${n} ↩`)));
    for (const s of new Set(found.map((l) => l.sourceId))) if (isPrivateChat(app, s)) whole(sourceFamily(app, s, own).map((f) => f.id));
    lines(found);
  }
  // A line from before messages had rows of their own ends with its message's id all the same.
  for (const [source, at] of out.targets) if (at && erasureOf(uriOf(app, source))) {
    const had = out.messages.get(source) ?? out.messages.set(source, new Map()).get(source)!, missing = [...at].filter((n) => !had.has(n));
    const text = missing.length ? textOf(app, source) : [];
    for (const n of missing) { const id = /\(([\w-]+)\)$/.exec(text[n - 1] ?? "")?.[1]; if (id) had.set(n, id); }
  }
  // What was sent with a message goes with it.
  for (const [source, at] of out.messages) whole(erasureOf(uriOf(app, source))?.sentWith(app, source, [...at.values()]) ?? []);
  // The processed copy a team has of it (sources/filter/share.ts) is made from it, line by line: it goes with it.
  for (const [source, at] of [...out.targets]) for (const c of all<{ id: string }>(app.db, "select r.source_id id from source_routes r join sources c on c.id = r.source_id where r.copy_of = ? and c.deleted_at is null", source)) {
    if (out.targets.has(c.id)) continue;
    out.targets.set(c.id, at && new Set(at));
    const said = out.messages.get(source);
    if (said) out.messages.set(c.id, new Map(said));
  }
  for (const s of [...out.targets.keys()]) {
    const right = eraseRight(app, userId, s);
    if (right === "manage") out.managed = true;
    if (right === "own" || right === "manage") continue;
    out.targets.delete(s);
    out.messages.delete(s);
    if (right !== "none") (right === "shared" ? out.shared : out.apply).push(s);
  }
  return out;
}

/** Their private chats with someone, one for each whatever months were put aside. */
export function privateChatsWith(app: App, userId: string, person: string): { id: string; title: string }[] {
  const names = new Set([person, ...channelErasures().flatMap((c) => c.names(app, person))]);
  return all<{ id: string; title: string; uri: string }>(app.db, "select id, title, uri from sources where space_id = ? and kind = 'chat' and deleted_at is null order by title", personalSpaceId(userId))
    .filter((s) => s.uri === chatAddress(s.uri) && names.has(s.title) && isPrivateChat(app, s.id)).map(({ id, title }) => ({ id, title }));
}
const liveChats = (app: App, spaceId: string) => all<{ id: string }>(app.db, "select id from sources where space_id = ? and kind = 'chat' and deleted_at is null", spaceId).map((r) => r.id);
const isPrivateChat = (app: App, sourceId: string) => {
  const m = json<{ chatMode?: string; chatKind?: string }>(one<{ meta: string }>(app.db, "select meta from sources where id = ?", sourceId)?.meta, {});
  return m.chatMode === "p2p" || m.chatKind === "p2p" || m.chatKind === "bot";
};
