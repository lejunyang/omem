import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { HttpError, json } from "../../core/util.ts";
import { chatOfUri } from "../channels/chat-uri.ts";
import { storedChannelSemantics } from "../channels/stored-semantics.ts";
import { isHiddenPrivate, namedIn, type PrivateKind } from "../identity/visibility/private.ts";
import { findProposalKind } from "./registry.ts";
import type { Proposal } from "./types.ts";

/** One thing in the proposer's own space a proposal takes from: `private` 仅私下, `chat` said in a private chat, `unjudged` kept before one of their capture rules could be judged for it. */
export type ProposalOrigin = { ref: string; title: string; private: boolean; chat: boolean; unjudged?: true };

const parse = (ref: string): { kind: PrivateKind; id: string } | null => {
  const m = /^(src|mem|page):([^#]+)/.exec(ref);
  return m ? { kind: ({ src: "source", mem: "memory", page: "page" } as const)[m[1] as "src" | "mem" | "page"], id: m[2] } : null;
};

/** What the proposal itself is made from, before what that was written from. */
const direct = (p: Proposal) => [...new Set([...(p.evidence.published ?? []).map(e => e.ref), ...p.evidence.refs, ...findProposalKind(p.ref.kind)?.madeFrom?.(p) ?? []])];

const saidInPrivate = async (app: App, s: { kind: string; uri: string; meta: string }) => {
  if (s.kind !== "chat") return false;
  const chat = chatOfUri(s.uri), group = chat ? await storedChannelSemantics("lark")?.capturedGroup(app, chat) : undefined;
  if (group !== undefined) return !group;
  const meta = json<{ chatKind?: string; chatMode?: string }>(s.meta, {});
  return (meta.chatKind ?? meta.chatMode) === "p2p";
};

/**
 * What a proposal out of a personal space rests on there (docs/v2/context/capture-privacy.md 2.1): the content itself,
 * and one step back, the materials it was written from.
 */
export async function proposalOrigins(app: App, p: Proposal): Promise<ProposalOrigin[]> {
  if (p.from.level !== "personal") return [];
  const space = p.from.spaceId, out = new Map<string, ProposalOrigin>();
  const add = async (ref: string, further: boolean) => {
    const at = parse(ref);
    if (!at) return;
    if (at.kind === "source") {
      const s = await one<{ title: string; kind: string; uri: string; meta: string; visibility: string }>(app.db, "select title, kind, uri, meta, visibility from sources where id = ? and space_id = ?", at.id, space);
      if (s) out.set(`src:${at.id}`, { ref: `src:${at.id}`, title: s.title, private: s.visibility === "private", chat: await saidInPrivate(app, s), ...(json<{ scopeBy?: string }>(s.meta, {}).scopeBy === "unjudged" ? { unjudged: true } : {}) });
      return;
    }
    const row = at.kind === "memory"
      ? await one<{ title: string; refs: string; visibility: string }>(app.db, "select case when subject <> '' then subject else substr(content, 1, 40) end title, source_refs refs, visibility from memories where id = ? and space_id = ?", at.id, space)
      : await one<{ title: string; refs: string; visibility: string }>(app.db, "select title, '[]' refs, visibility from pages where id = ? and space_id = ?", at.id, space);
    if (!row) return;
    out.set(`${at.kind === "memory" ? "mem" : "page"}:${at.id}`, { ref, title: row.title, private: row.visibility === "private", chat: false });
    if (!further) return;
    const { sources, memories } = namedIn(json<string[]>(row.refs, []));
    const cited = at.kind === "page" ? (await all<{ id: string }>(app.db, "select distinct source_id id from page_cites where page_id = ? and entry_id is null", at.id)).map(r => r.id) : [];
    for (const id of [...sources, ...cited]) await add(`src:${id}`, false);
    for (const id of memories) await add(`mem:${id}`, false);
  };
  for (const ref of direct(p)) await add(ref, true);
  return [...out.values()];
}

/** Only what the proposer may use now: an answer others hear cannot propose what is kept 仅私下 from it either. */
export async function requireOwnOrigins(app: App, userId: string, p: Proposal) {
  if (p.from.level !== "personal") return;
  for (const ref of direct(p)) {
    const at = parse(ref);
    if (at && await isHiddenPrivate(app, userId, at.kind, at.id)) throw new HttpError(404, `来源不存在：${ref}`);
  }
  if (p.to?.level === "personal") return;
  const open = (await proposalOrigins(app, p)).find(o => o.unjudged);
  if (open) throw new HttpError(409, `「${open.title}」里有内容还没按他的采集规则判过，判过以后才能提给团队；他可以到“采集设置 → 记录”里先说采不采集`);
}
