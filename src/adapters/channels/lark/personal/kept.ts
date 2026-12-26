import { all } from "../../../../core/db.ts";
import type { App } from "../../../../core/app.ts";
import { personalSpaceId } from "../../../../core/users.ts";
import { json } from "../../../../core/util.ts";
import type { CaptureKind, CaptureScope } from "../../../../kernel/identity/capture/rules.ts";
import { labelPattern, labelsOf } from "../../../../kernel/identity/capture/labels.ts";
import { contextActive } from "../../../../kernel/modules/context-state.ts";
import { parseDocRule } from "../docs/lark-doc-filter.ts";
import { defaultScopes } from "./my-capture.ts";

/**
 * What capture has stored of this person's Feishu, for “采集设置 → 已采集的内容” (docs/v2/context/capture-privacy.md 第 8 节): the
 * chats, documents, events and minutes in their own personal space, 仅私下 ones included, newest first. What went on to a
 * team space is context/sources/intake/member-moves.ts. A chat is one line, whose months put aside go with it.
 */
export const KEPT_KINDS = ["chat", "doc", "event", "meeting"] as const;
type KeptKind = (typeof KEPT_KINDS)[number];
export type Kept = {
  id: string; kind: KeptKind; what: CaptureKind; title: string; updatedAt: string; url?: string;
  /** Who it is for now; `said`: they or a rule of theirs said so, not the default. */
  scope: CaptureScope; said: boolean;
  /** What PUT /my-capture/setting takes for it; an event or minutes have none and only go between 跟着我 and 仅私下. */
  target?: string;
  /** What plugins and the look for passwords and keys put on it (context/sources/filter/). */
  labels?: string[];
};
const chatKind = (kind: unknown): CaptureKind => (kind === "p2p" || kind === "bot" || kind === "topic" ? kind : "group");

/** `after`: the `next` of the page before. Documents are told from the rest by the addresses parseDocRule knows. */
export async function kept(app: App, userId: string, o: { kind?: KeptKind; q?: string; since?: string; until?: string; after?: string; label?: string; limit: number }): Promise<{ items: Kept[]; next: string | null }> {
  const kind = o.kind ?? "", [at = "9999", id = ""] = o.after?.split("~") ?? [];
  const rows = await all<{ id: string; kind: KeptKind; title: string; uri: string; visibility: string; meta: string; updatedAt: string }>(app.db,
    `select id, kind, title, uri, visibility, meta, updated_at "updatedAt" from sources where space_id = ? and deleted_at is null and (? = '' or kind = ?)
      and ((kind = 'chat' and ? = 1 and uri like 'lark:%' and uri not like '%@%') or (kind in ('event', 'meeting') and uri like 'lark:%')
        or (kind = 'doc' and (uri like 'http%/wiki/%' or uri like 'http%/docx/%' or uri like 'http%/docs/%' or uri like 'http%/doc/%' or uri like 'http%/sheets/%'
          or uri like 'http%/base/%' or uri like 'http%/mindnotes/%' or uri like 'http%/file/%' or uri like 'http%/slides/%')))
      and (? = '' or meta like ?) and title like ? and updated_at >= ? and updated_at < ? and (updated_at < ? or (updated_at = ? and id < ?))
      order by updated_at desc, id desc limit ?`,
    personalSpaceId(userId), kind, kind, Number(contextActive("chats")), o.label ?? "", labelPattern(o.label ?? ""), `%${o.q ?? ""}%`, o.since ?? "", o.until ?? "9999", at, at, id, o.limit + 1);
  const scopes = await defaultScopes(app, userId);
  const items = rows.slice(0, o.limit).map((r): Kept => {
    const meta = json<Record<string, unknown>>(r.meta, {}), what = r.kind === "chat" ? chatKind(meta.chatKind ?? meta.chatMode) : r.kind;
    // “仅私下” is the source's own; one taken back on its page still carries what capture last wrote.
    const said = r.visibility === "private" ? "private" : meta.captureScope === "shared" ? "shared" : meta.captureScope ? "mine" : undefined;
    const target = r.kind === "chat" ? r.uri.slice("lark:".length) : r.kind === "doc" ? parseDocRule(r.uri)?.url : undefined;
    return { id: r.id, kind: r.kind, what, title: r.title, updatedAt: r.updatedAt, scope: said ?? scopes[what], said: !!said, ...(target ? { target } : {}), ...(labelsOf(meta).length ? { labels: labelsOf(meta) } : {}), ...(r.kind === "doc" ? { url: r.uri } : {}) };
  });
  const last = items.at(-1);
  return { items, next: rows.length > o.limit && last ? `${last.updatedAt}~${last.id}` : null };
}
