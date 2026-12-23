import { all } from "../../../../core/db.ts";
import type { App } from "../../../../core/app.ts";
import { personalSpaceId } from "../../../../core/users.ts";
import { json } from "../../../../core/util.ts";
import { CAPTURE_KINDS, type CaptureKind, type CaptureScope } from "../../../../kernel/identity/capture/rules.ts";
import { restrictedSourceFilter } from "../../../../kernel/identity/visibility.ts";
import { classExclusion, closedClassRules } from "../../../../kernel/modules/context-classes.ts";
import { DOC_PATHS, parseDocRule } from "../docs/lark-doc-filter.ts";
import { defaultScopes } from "./my-capture.ts";

/**
 * What capture has stored of this person's Feishu, for “我的资料 → 已经收的” (docs/v2/context/capture-privacy.md 第 8 节): the
 * chats, documents, events and minutes in their personal space, newest first. What went on to a team space is
 * context/sources/intake/member-moves.ts. A chat is one line, whose months put aside go with it.
 */
export const KEPT_KINDS = ["chat", "doc", "event", "meeting"] as const;
type KeptKind = (typeof KEPT_KINDS)[number];
export type Kept = {
  id: string; kind: KeptKind; what: string; title: string; updatedAt: string; url?: string;
  /** Who it is for now; `said`: they or a rule of theirs said so, not the default. */
  scope: CaptureScope; said: boolean;
  /** What PUT /my-capture/setting takes for it; an event or minutes have none and only go between 跟着我 and 仅私下. */
  target?: string;
};
const OF_KIND: Record<KeptKind, string> = {
  chat: "kind = 'chat' and uri like 'lark:%' and uri not like '%@%'",
  doc: `kind = 'doc' and (${DOC_PATHS.map((p) => `uri like 'http%/${p}/%'`).join(" or ")})`,
  event: "kind = 'event' and uri like 'lark:%'", meeting: "kind = 'meeting' and uri like 'lark:%'",
};
const chatKind = (kind: unknown): CaptureKind => (kind === "p2p" || kind === "bot" || kind === "topic" ? kind : "group");

/** `after`: the `next` of the page before. */
export function kept(app: App, userId: string, o: { kind?: KeptKind; q?: string; since?: string; until?: string; after?: string; limit: number }): { items: Kept[]; next: string | null } {
  const filter = restrictedSourceFilter(app, userId), closed = classExclusion(closedClassRules("sources"), { kind: "kind", uri: "uri" });
  const [at, id] = o.after?.split("~") ?? [];
  const where: [string, ...string[]][] = [
    ["space_id = ? and deleted_at is null", personalSpaceId(userId)], [`(${o.kind ? OF_KIND[o.kind] : KEPT_KINDS.map((k) => `(${OF_KIND[k]})`).join(" or ")})`],
    [filter.sql, ...filter.params], ...(closed ? [[closed.sql, ...closed.params] as [string, ...string[]]] : []),
    ...(o.q ? [["title like ?", `%${o.q}%`] as [string, string]] : []), ...(o.since ? [["updated_at >= ?", o.since] as [string, string]] : []), ...(o.until ? [["updated_at < ?", o.until] as [string, string]] : []),
    ...(at ? [["(updated_at < ? or (updated_at = ? and id < ?))", at, at, id ?? ""] as [string, string, string, string]] : []),
  ];
  const rows = all<{ id: string; kind: KeptKind; title: string; uri: string; visibility: string; meta: string; updatedAt: string }>(app.db,
    `select id, kind, title, uri, visibility, meta, updated_at "updatedAt" from sources where ${where.map(([sql]) => sql).join(" and ")} order by updated_at desc, id desc limit ?`,
    ...where.flatMap(([, ...params]) => params), o.limit + 1);
  const scopes = defaultScopes(app, userId);
  const items = rows.slice(0, o.limit).map((r): Kept => {
    const meta = json<Record<string, unknown>>(r.meta, {}), kind = r.kind === "chat" ? chatKind(meta.chatKind ?? meta.chatMode) : r.kind;
    // “仅私下” is the source's own; one taken back on its page still carries what capture last wrote.
    const said = r.visibility === "private" ? "private" : meta.captureScope === "shared" ? "shared" : meta.captureScope ? "mine" : undefined;
    const target = r.kind === "chat" ? r.uri.slice("lark:".length) : r.kind === "doc" ? parseDocRule(r.uri)?.url : undefined;
    return { id: r.id, kind: r.kind, what: CAPTURE_KINDS[kind], title: r.title, updatedAt: r.updatedAt, scope: said ?? scopes[kind], said: !!said, ...(target ? { target } : {}), ...(r.kind === "doc" ? { url: r.uri } : {}) };
  });
  const last = items.at(-1);
  return { items, next: rows.length > o.limit && last ? `${last.updatedAt}~${last.id}` : null };
}
