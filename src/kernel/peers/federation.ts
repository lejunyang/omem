import { disconnectDevices } from "../identity/login/device-auth.ts";
import { seqFlatMap, seqMap, seqReplace } from "../../core/seq.ts";
import { recordIncident } from "../base/diagnostics/incidents.ts";
import type { App } from "../../core/app.ts";
import { all, dbTurn, one, run, withinTx } from "../../core/db.ts";
import { createSpace, findSpace, getSpace, updateSpace } from "../../core/spaces.ts";
import { HttpError, json, newId, now, slugify } from "../../core/util.ts";
import { accessibleSpaces, findUser, OWNER } from "../../core/users.ts";
import { citationKey, type RemoteTarget, type RemoteWindow } from "./live-citations.ts";
import { invite, peerJson, syncPeer } from "./peers.ts";
import { search, type SearchOptions } from "../../context/search/search.ts";
import { deleteSource, sourceText, upsertSource } from "../../context/sources/store.ts";
import { deletePage, pageBase, readPage, writePage } from "../../context/wiki/store.ts";
import { getMemory, remember, retract, type MemoryKind } from "../../context/memory/store.ts";
import { keptHere, keptHereIds } from "../identity/visibility.ts";
import { contextActive } from "../modules/context-state.ts";
import { requireOpenClass } from "../modules/context-classes.ts";
import { privatelyHeld } from "../identity/visibility/private.ts";

/**
 * Sharing between omem servers (docs/v2/kernel/multi-user.md, “多服务连接”).
 *
 * Serving: another server pairs as a *service account* (users.kind = service, no personal space, no
 * login), with grants per space (`peer_shares`): `cite` checks every read online, `query` permits copies, `sync` lets it
 * follow the change log; `kinds` says what: `wiki`, `memory`, and source kinds (`doc`, `chat`, `web`,
 * `note`, `code`…, or `source` for all). Restricted things never leave: other kinds, other spaces.
 *
 * Subscribing: this server keeps `peer_subscriptions` to the other's spaces. Search reaches them live
 * (`peerSearch`). For `cite`, only a stable address is recorded, each read contacts the sharing service.
 * For `query`, `peerRead` stores that one original. `sync` subscriptions copy sources, pages and
 * memories into the mirror on a schedule. Mirrored material is not digested again (its memories came
 * along). Tokens never travel: only content does.
 */
export const SHARE_MODES = ["query", "cite", "sync"] as const;
export type ShareMode = typeof SHARE_MODES[number];
const shareMode = (value: string): ShareMode => value === "sync" || value === "cite" ? value : "query";
export type Share = { space: string; name: string; mode: ShareMode; kinds: string[] };
export const DEFAULT_KINDS = ["wiki", "memory", "doc"];
const MAX_TEXT = 400_000;
export const FED_SEARCH_SPACES = 50;

// ---- serving -------------------------------------------------------------------

/** A service account for another server: created once per label, never able to log in. */
export async function serviceAccount(app: App, label: string) {
  const existing = await one<{ id: string }>(app.db, "select id from users where name = ? and kind = 'service' order by created_at desc limit 1", label);
  if (existing) return existing.id;
  const base = `svc-${slugify(label).replace(/[^a-z0-9-]/g, "") || newId("").slice(0, 8)}`;
  const id = await findUser(app, base) ? `${base}-${newId("")}` : base;
  await run(app.db, "insert into users(id,name,role,kind,status,created_at) values(?,?,'viewer','service','active',?)", id, label, now());
  return id;
}

/** Grants for a service account (replacing its old ones). */
export async function setShares(app: App, userId: string, shares: { space: string; mode?: ShareMode; kinds?: string[] }[]) {
  await withinTx(app.db, async () => {
    const u = await findUser(app, userId);
    if (!u || u.kind !== "service") throw new HttpError(400, "只能给设备的服务账号设共享");
    for (const s of shares) {
      const sp = await getSpace(app, s.space);
      if (s.mode === "cite" && s.kinds && !s.kinds.length) throw new HttpError(400, "每个共享空间至少选择一种内容");
      if (sp.kind === "personal" || sp.kind === "worktree") throw new HttpError(400, `个人空间和临时空间不能共享：${s.space}`);
      if ((sp.settings as { local?: boolean }).local) throw new HttpError(400, `空间 ${sp.name} 设了“仅本机”，不能共享`);
    }
    await run(app.db, "delete from peer_shares where user_id = ?", userId);
    for (const s of shares) await run(app.db, "insert into peer_shares(user_id,space_id,mode,kinds,created_at) values(?,?,?,?,?)", userId, s.space, s.mode ?? "query", JSON.stringify(s.kinds?.length ? s.kinds : DEFAULT_KINDS), now());
  });
}

/** What this caller may see: the owner (one of their own devices) their readable spaces, a service account its grants. */
export async function sharesFor(app: App, userId: string): Promise<Share[]> {
  if (userId === OWNER) {
    const allowed = await accessibleSpaces(app, userId);
    return (await all<{ id: string; name: string }>(app.db, "select id, name from spaces where kind not in ('worktree')"))
      .filter(s => !allowed || allowed.includes(s.id)).map((s) => ({ space: s.id, name: s.name, mode: "sync" as const, kinds: ["wiki", "memory", "source"] }));
  }
  const u = await findUser(app, userId);
  if (!u || u.kind !== "service" || u.disabledAt) return [];
  return seqFlatMap(await all<{ space_id: string; mode: string; kinds: string }>(app.db, "select space_id, mode, kinds from peer_shares where user_id = ?", userId), async (r) => {
    const s = await findSpace(app, r.space_id);
    // A shared space can be marked local after the invitation.
    if (!s || s.kind === "personal" || s.kind === "worktree" || s.settings.local) return [];
    return [{ space: r.space_id, name: s.name, mode: shareMode(r.mode), kinds: json<string[]>(r.kinds, DEFAULT_KINDS) } as Share];
  });
}

const allowsSource = (kinds: string[], kind: string) => kinds.includes("source") || kinds.includes(kind);

/** A pairing code for another server: a service account of its own, with these grants. */
export async function shareInvite(app: App, input: { label: string; shares: { space: string; mode?: ShareMode; kinds?: string[] }[]; url?: string }) {
  return withinTx(app.db, async () => {
    const userId = await serviceAccount(app, input.label);
    // A fresh pairing replaces a revoked grant. Never reactivate old tokens or unrelated privileges.
    if ((await findUser(app, userId))?.disabledAt) {
      await run(app.db, "delete from api_tokens where user_id = ?", userId);
      await run(app.db, "delete from peer_grants where user_id = ?", userId);
      await run(app.db, "update users set disabled_at = null where id = ? and kind = 'service'", userId);
    }
    await setShares(app, userId, input.shares);
    const code = await invite(app, { url: input.url, label: input.label, userId });
    return { ...code, userId };
  });
}

export async function listShareAccounts(app: App) {
  return seqMap(await all<{ id: string; name: string; created_at: string; disabled_at: string | null }>(app.db, "select id, name, created_at, disabled_at from users where kind = 'service' order by created_at"), async (u) => ({
    id: u.id,
    name: u.name,
    createdAt: u.created_at,
    disabled: !!u.disabled_at,
    lastUsedAt: (await one<{ at: string | null }>(app.db, "select max(last_used_at) at from api_tokens where user_id = ?", u.id))?.at ?? null,
    shares: await sharesFor(app, u.id),
  }));
}

/** Stop sharing with a server: its tokens go, the account stays (disabled) for the record. */
export async function revokeShareAccount(app: App, userId: string) {
  await withinTx(app.db, async () => {
    const u = await findUser(app, userId);
    if (!u || u.kind !== "service") throw new HttpError(404, "没有这个服务账号");
    await run(app.db, "delete from api_tokens where user_id = ?", userId);
    disconnectDevices(app, { user: userId });
    await run(app.db, "delete from peer_shares where user_id = ?", userId);
    await run(app.db, "update users set disabled_at = ? where id = ?", now(), userId);
  });
}

async function grant(app: App, userId: string, space: string, mode?: ShareMode) {
  const g = (await sharesFor(app, userId)).find((s) => s.space === space);
  if (!g || (mode === "sync" && g.mode !== "sync")) throw new HttpError(403, `没有共享空间 ${space}${mode === "sync" ? "（同步）" : ""}`);
  return g;
}

export type FedHit = { type: "source" | "page" | "memory"; id: string; space: string; title: string; snippet: string; sourceId?: string; lineStart?: number; lineEnd?: number; originKey?: string | null; kind?: string; live?: true };

/** Search within what is shared with the caller. */
export async function fedSearch(app: App, userId: string, input: { query: string; spaces?: string[]; limit?: number }): Promise<FedHit[]> {
  const shares = (await sharesFor(app, userId)).filter((s) => !input.spaces?.length || input.spaces.includes(s.space));
  if (!shares.length) return [];
  const bySpace = new Map(shares.map(s => [s.space, s.kinds]));
  const shared: NonNullable<SearchOptions["shared"]> = {
    spaces: [...bySpace.keys()],
    allows(space, kind) {
      const kinds = bySpace.get(space);
      if (!kinds) return false;
      if (kind === "chunk") return kinds.some(k => k !== "wiki" && k !== "memory");
      return kinds.includes(kind === "page" ? "wiki" : "memory");
    },
    async filter(hits) {
      const localOnly = await keptHereIds(app, Array.from(hits).flatMap(h => h.sourceId ?? []));
      return hit => {
        if (hit.type === "page" || hit.type === "memory") return shared.allows(hit.spaceId, hit.type);
        const kinds = bySpace.get(hit.spaceId);
        return !!kinds && !!hit.sourceId && !!hit.sourceKind && allowsSource(kinds, hit.sourceKind) && !localOnly.has(hit.sourceId);
      };
    },
  };
  const hits = await search(app, input.query, { userId, shared, spaces: shared.spaces, only: ["sources", "pages", "memory"], routes: { symbol: false }, limit: Math.min(input.limit ?? 10, 30) * 2 });
  const out: FedHit[] = [];
  // Asked from another server, there is no telling who hears the answer: 仅私下 stays here, their own included.
  const kept = new Set(await seqFlatMap(["page", "memory"] as const, async kind => [...await privatelyHeld(app, kind, hits.flatMap(h => h.type === kind ? [h.id] : []))]));
  for (const h of hits.filter(await shared.filter(hits))) {
    if (kept.has(h.id)) continue;
    if (h.type === "page") out.push({ type: "page", id: h.id, space: h.spaceId, title: h.title, snippet: h.snippet });
    else if (h.type === "memory") out.push({ type: "memory", id: h.id, space: h.spaceId, title: h.title, snippet: h.snippet });
    else if (h.type === "chunk" && h.sourceKind) {
      const origin = h.sourceId ? (await one<{ origin_key: string | null }>(app.db, "select origin_key from sources where id = ?", h.sourceId))?.origin_key : null;
      out.push({ type: "source", id: h.sourceId!, space: h.spaceId, title: h.title, snippet: h.snippet, sourceId: h.sourceId, lineStart: h.lineStart, lineEnd: h.lineEnd, originKey: origin, kind: h.sourceKind });
    }
  }
  const live = new Set(shares.filter(s => s.mode === "cite").map(s => s.space));
  return out.slice(0, input.limit ?? 10).map(h => live.has(h.space)
    ? { ...h, live: true as const, snippet: h.snippet.slice(0, 300), originKey: undefined } : h);
}

/** One shared source, whole (up to a size). */
export async function fedSource(app: App, userId: string, id: string, expectedSpace?: string) {
  const s = await one<{ id: string; space_id: string; kind: string; uri: string; title: string; origin_key: string | null; updated_at: string; deleted_at: string | null }>(app.db, "select id, space_id, kind, uri, title, origin_key, updated_at, deleted_at from sources where id = ?", id);
  if (!s || s.deleted_at || (expectedSpace && expectedSpace !== s.space_id)) throw new HttpError(404, "材料不存在");
  const g = await grant(app, userId, s.space_id);
  if (g.mode === "cite") throw new HttpError(403, "这个空间只允许检索和在线引用，不能取回副本");
  if (!allowsSource(g.kinds, s.kind) || await keptHere(app, s.id)) throw new HttpError(403, "这类材料没有共享");
  const text = await sourceText(app, s.id);
  return { id: s.id, space: s.space_id, kind: s.kind, uri: s.uri, title: s.title, originKey: s.origin_key, updatedAt: s.updated_at, text: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT };
}

/** A live read is addressed to one space and object. Never use the mirror/export route for this grant. */
export async function fedCitation(app: App, userId: string, input: RemoteTarget & RemoteWindow) {
  const { space, type, id } = input;
  const g = await grant(app, userId, space);
  const denied = () => new HttpError(403, "未授权在线引用这份内容");
  const gone = () => new HttpError(410, "内容已删除或撤回");
  if (g.mode !== "cite" || (await privatelyHeld(app, type, [id])).size) throw denied();
  let text: string, title: string, updatedAt: string;
  if (type === "source") {
    const s = await one<{ space_id: string; kind: string; title: string; uri: string; updated_at: string; deleted_at: string | null }>(app.db,
      "select space_id,kind,title,uri,updated_at,deleted_at from sources where id=?", id);
    if (!s || s.space_id !== space || !allowsSource(g.kinds, s.kind) || await keptHere(app, id)) throw denied();
    if (s.deleted_at) throw gone();
    requireOpenClass("sources", s, "在线引用材料");
    text = await sourceText(app, id);
    title = s.title;
    updatedAt = s.updated_at;
  } else if (type === "page") {
    if (!g.kinds.includes("wiki") || !contextActive("pages") || !id.startsWith(space + "/")) throw denied();
    const page = await readPage(app, space, id.slice(space.length + 1)).catch(() => { throw gone(); });
    if (page.spaceId !== space || page.meta.visibility === "private" || (await privatelyHeld(app, "page", [page.id])).size) throw denied();
    requireOpenClass("pages", { slug: page.slug, kind: page.meta.kind ?? "page" }, "在线引用 Wiki");
    text = page.body;
    title = page.meta.title;
    updatedAt = page.updatedAt;
  } else {
    if (!g.kinds.includes("memory") || !contextActive("memory")) throw denied();
    const memory = await getMemory(app, id);
    if (memory.spaceId !== space) throw denied();
    if (memory.status !== "active") throw gone();
    text = memory.content;
    title = memory.subject || "记忆";
    updatedAt = memory.updatedAt;
  }
  const lines = text.split("\n");
  const lineStart = input.from ?? 1;
  const lineEnd = Math.min(lines.length, input.to ?? lineStart + 99, lineStart + 199);
  if (!input.check && lineEnd < lineStart) throw new HttpError(416, "引用行已超出原文范围");
  return { title, updatedAt, lines: lines.length, lineStart, lineEnd, text: input.check ? "" : lines.slice(lineStart - 1, lineEnd).join("\n") };
}

export type Change = { seq: number; entity: "source" | "page" | "memory"; op: "upsert" | "delete"; id: string; data?: Record<string, unknown> };

/** What changed in a space shared for syncing since `since`, with each thing as it is now. */
export async function fedChanges(app: App, userId: string, space: string, since: number, limit = 100) {
  const g = await grant(app, userId, space, "sync");
  const rows = await all<{ seq: number; entity: string; entity_id: string; op: string }>(app.db, "select seq, entity, entity_id, op from change_log where space_id = ? and seq > ? order by seq limit ?", space, since, Math.min(limit, 500) + 1);
  const more = rows.length > limit;
  const page = rows.slice(0, limit);
  // The latest change of each thing in this page is enough: it carries the current state.
  const last = new Map<string, (typeof page)[number]>();
  for (const r of page) last.set(`${r.entity}:${r.entity_id}`, r);
  const changes: Change[] = [];
  for (const r of [...last.values()].sort((a, b) => a.seq - b.seq)) {
    const c: Change = { seq: r.seq, entity: r.entity as Change["entity"], op: r.op as Change["op"], id: r.entity_id };
    // Set 仅私下 since: the copy there goes (range.ts logs the change either way).
    if (r.op === "upsert" && (await privatelyHeld(app, c.entity, [c.id])).size) c.op = "delete";
    else if (r.op === "upsert") {
      if (r.entity === "source") {
        const s = await one<{ kind: string; uri: string; title: string; origin_key: string | null; space_id: string; deleted_at: string | null }>(app.db, "select kind, uri, title, origin_key, space_id, deleted_at from sources where id = ?", r.entity_id);
        if (!s || s.deleted_at || s.space_id !== space) c.op = "delete";
        else if (!allowsSource(g.kinds, s.kind) || await keptHere(app, r.entity_id)) continue;
        else c.data = { kind: s.kind, uri: s.uri, title: s.title, originKey: s.origin_key, text: (await sourceText(app, r.entity_id)).slice(0, MAX_TEXT) };
      } else if (r.entity === "page") {
        if (!g.kinds.includes("wiki")) continue;
        try {
          const p = await readPage(app, space, r.entity_id.slice(space.length + 1));
          c.data = { slug: p.slug, meta: p.meta, body: p.body };
        } catch {
          c.op = "delete";
        }
      } else if (r.entity === "memory") {
        if (!g.kinds.includes("memory")) continue;
        try {
          const m = await getMemory(app, r.entity_id);
          if (m.spaceId !== space) continue;
          c.data = { kind: m.kind, subject: m.subject, content: m.content, status: m.status, sourceRefs: m.sourceRefs };
        } catch {
          c.op = "delete";
        }
      }
    } else if ((r.entity === "page" && !g.kinds.includes("wiki")) || (r.entity === "memory" && !g.kinds.includes("memory"))) continue;
    changes.push(c);
  }
  return { changes, next: page.at(-1)?.seq ?? since, more };
}

// ---- subscribing -----------------------------------------------------------------

export type Subscription = { id: string; peer: string; remoteSpace: string; remoteName: string; localSpace: string; mode: ShareMode; lastSeq: number; syncedAt: string | null; error: string | null };
type SubRow = { id: string; peer: string; remote_space: string; remote_name: string; local_space: string; mode: string; last_seq: number; synced_at: string | null; error: string | null };
const toSub = (r: SubRow): Subscription => ({ id: r.id, peer: r.peer, remoteSpace: r.remote_space, remoteName: r.remote_name, localSpace: r.local_space, mode: shareMode(r.mode), lastSeq: r.last_seq, syncedAt: r.synced_at, error: r.error });
export const listSubscriptions = async (app: App) => (await all<SubRow>(app.db, "select * from peer_subscriptions order by created_at")).map(toSub);

type Mirror = { peer: string; remoteSpace: string };
/** Whether a space mirrors another server's: read-only here (src/kernel/identity/permissions.ts). */
export const mirrorOf = async (app: App, spaceId: string) => ((await findSpace(app, spaceId))?.settings.mirror as Mirror | undefined) ?? null;

/** The old copies stay searchable. Future changes from this peer must not touch them. */
async function releaseMirror(app: App, s: SubRow) {
  const sp = await findSpace(app, s.local_space);
  const mirror = sp?.settings.mirror as Mirror | undefined;
  if (!sp || mirror?.peer !== s.peer || mirror.remoteSpace !== s.remote_space) return;
  await run(app.db, `delete from peer_aliases where peer = ? and (
    (entity = 'search-source' and local_id = ?) or
    (entity = 'source' and local_id in (select id from sources where space_id = ?)) or
    (entity = 'memory' and local_id in (select id from memories where space_id = ?)))`, s.peer, address(toSub(s)), sp.id, sp.id);
  await updateSpace(app, sp.id, { settings: { ...sp.settings, mirror: undefined } });
}

/** Follow a space another server shares with this one; `sync` copies it into a local mirror space. */
export async function subscribe(app: App, input: { peer: string; remoteSpace: string; localSpace?: string; mode?: ShareMode }) {
  if (input.mode === "sync") syncPeer(app, input.peer);
  const info = await peerJson<{ node: string; shares: Share[] }>(app, input.peer, "/api/fed/info", undefined, 15_000);
  const share = info.shares.find((s) => s.space === input.remoteSpace);
  if (!share) throw new HttpError(404, `${input.peer} 没有向这里共享空间 ${input.remoteSpace}`);
  // Older clients request query when the sync checkbox is off. The producer's restriction wins.
  if (input.mode === "cite" && share.mode !== "cite") throw new HttpError(403, "对方没有开放检索和在线引用");
  if (input.mode === "sync" && share.mode !== "sync") throw new HttpError(403, `${input.peer} 的空间 ${input.remoteSpace} 不能同步`);
  const mode = share.mode === "cite" ? "cite" : input.mode ?? share.mode;
  if (mode === "sync") syncPeer(app, input.peer);
  const previous = await one<SubRow>(app.db, "select * from peer_subscriptions where peer = ? and remote_space = ?", input.peer, input.remoteSpace);
  const localSpace = input.localSpace ?? previous?.local_space ?? slugify(`${input.peer}-${input.remoteSpace}`);
  const sp = await findSpace(app, localSpace) ?? await createSpace(app, { id: localSpace, name: `${share.name}（${input.peer}）`, kind: "topic", description: mode === "cite" ? `在线引用 ${input.peer} 的「${share.name}」，打开时核对权限。` : `镜像 ${input.peer} 的空间 ${share.name}，只读。` });
  const mirror = sp.settings.mirror as Mirror | undefined;
  if (mirror && (mirror.peer !== input.peer || mirror.remoteSpace !== input.remoteSpace))
    throw new HttpError(409, `空间 ${localSpace} 已经是其他空间的镜像，换一个空间名`);
  if (!mirror && await one(app.db, `select 1 where exists(select 1 from sources where space_id = ?)
    or exists(select 1 from pages where space_id = ?) or exists(select 1 from memories where space_id = ?)`, localSpace, localSpace, localSpace))
    throw new HttpError(409, `空间 ${localSpace} 已有内容，换一个空间名`);
  return withinTx(app.db, async () => {
    if (previous && previous.local_space !== localSpace) {
      await releaseMirror(app, previous);
      await run(app.db, "update peer_subscriptions set last_seq = 0, synced_at = null, error = null where id = ?", previous.id);
    }
    await updateSpace(app, localSpace, { settings: { ...sp.settings, mirror: { peer: input.peer, remoteSpace: input.remoteSpace, ...(mode === "cite" && { live: true }) }, autoOrganize: false } });
    await run(
      app.db,
      `insert into peer_subscriptions(id,peer,remote_space,remote_name,local_space,mode,created_at) values(?,?,?,?,?,?,?)
       on conflict(peer, remote_space) do update set mode = excluded.mode, local_space = excluded.local_space, remote_name = excluded.remote_name`,
      newId("sub"), input.peer, input.remoteSpace, share.name, localSpace, mode, now(),
    );
    return toSub((await one<SubRow>(app.db, "select * from peer_subscriptions where peer = ? and remote_space = ?", input.peer, input.remoteSpace))!);
  });
}

export async function unsubscribe(app: App, id: string) {
  await withinTx(app.db, async () => {
    const s = await one<SubRow>(app.db, "select * from peer_subscriptions where id = ?", id);
    if (!s) throw new HttpError(404, "没有这个订阅");
    await run(app.db, "delete from peer_subscriptions where id = ?", id);
    await releaseMirror(app, s);
  });
}

export type PeerHit = FedHit & { peer: string; reference?: string; localSpace: string };

/** Search the spaces subscribed to on other servers, live; a server that does not answer in time is left out. */
export async function peerSearch(app: App, query: string, opts: { peer?: string; limit?: number; timeoutMs?: number; subscriptions?: Subscription[] } = {}) {
  const byPeer = new Map<string, string[]>();
  const subscriptions = opts.subscriptions ?? await listSubscriptions(app);
  for (const s of subscriptions) {
    if (opts.peer && s.peer !== opts.peer) continue;
    const spaces = byPeer.get(s.peer) ?? [];
    spaces.push(s.remoteSpace);
    byPeer.set(s.peer, spaces);
  }
  const limit = opts.limit ?? 8;
  const missed: string[] = [];
  const results = await Promise.all(
    [...byPeer].map(async ([peer, spaces]) => {
      const hits: PeerHit[] = [];
      const until = Date.now() + (opts.timeoutMs ?? 5000);
      // The request has a space limit. Its result count and time budget apply to the whole peer.
      try {
        for (let i = 0; i < spaces.length && hits.length < limit; i += FED_SEARCH_SPACES) {
          const remaining = until - Date.now();
          if (remaining <= 0) { missed.push(peer); break; }
          const batch = spaces.slice(i, i + FED_SEARCH_SPACES);
          const found = await peerJson<FedHit[]>(app, peer, "/api/fed/search", { query, spaces: batch, limit: limit - hits.length }, remaining);
          for (const h of found) {
            const sub = subscriptions.find(s => s.peer === peer && s.remoteSpace === h.space);
            if (!sub || !batch.includes(h.space) || (sub.mode === "cite") !== !!h.live) continue;
            const cite = h.live && citationKey(peer, h);
            if (cite && !await aliasOf(app, peer, "cite", cite.address))
              await dbTurn(() => setAlias(app, peer, "cite", cite.address, cite.ref));
            hits.push({ ...h, peer, localSpace: sub.localSpace, reference: cite?.ref });
          }
        }
      } catch {
        missed.push(peer);
      }
      return hits.slice(0, limit);
    }),
  );
  return { hits: results.flat(), missed };
}

const aliasOf = async (app: App, peer: string, entity: string, remoteId: string) => (await one<{ local_id: string }>(app.db, "select local_id from peer_aliases where peer = ? and entity = ? and remote_id = ?", peer, entity, remoteId))?.local_id ?? null;
const setAlias = (app: App, peer: string, entity: string, remoteId: string, localId: string) =>
  run(app.db, "insert into peer_aliases(peer,entity,remote_id,local_id) values(?,?,?,?) on conflict(peer,entity,remote_id) do update set local_id = excluded.local_id", peer, entity, remoteId, localId);

/** Another server's `src:<id>` in mirrored text, as this server's copy where there is one. */
async function localRefs(app: App, peer: string, text: string) {
  return seqReplace(text, /src:([A-Za-z0-9_-]{6,})/g, async (m, id: string) => {
    const local = await aliasOf(app, peer, "source", id);
    return local ? `src:${local}` : m;
  });
}

const mirrorUri = (peer: string, remoteId: string) => `peer:${peer}:${remoteId}`;

async function storeMirrorSource(app: App, peer: string, space: string, remoteId: string, d: { kind: string; uri: string; title: string; originKey?: string | null; text: string }) {
  const r = await upsertSource(app, { spaceId: space, kind: d.kind as "doc", uri: mirrorUri(peer, remoteId), title: d.title, text: d.text, meta: { mirror: { peer, id: remoteId, uri: d.uri }, ...(d.originKey ? { originKey: d.originKey } : {}) } });
  if (d.originKey) await run(app.db, "update sources set origin_key = ? where id = ?", d.originKey, r.id);
  await setAlias(app, peer, "source", remoteId, r.id);
  return r.id;
}

/** Bind a returned source id to its subscription. The mapping is not a permission. */
const address = (s: Subscription) => JSON.stringify([s.id, s.remoteSpace, s.localSpace, s.mode]);
export async function notePeerSource(app: App, hit: PeerHit, sub: Subscription) {
  if (hit.type !== "source" || hit.reference || sub.mode === "cite" || hit.peer !== sub.peer ||
      hit.space !== sub.remoteSpace || hit.localSpace !== sub.localSpace) return;
  await setAlias(app, sub.peer, "search-source", hit.id, address(sub));
}

/** A caller with limited scope must resolve the exact subscription before sending a source id. */
export async function peerRead(app: App, peer: string, remoteId: string, permit?: (s: Subscription) => Promise<boolean>) {
  const denied = () => new HttpError(403, "请先在有权限的镜像空间用 peer_search 检索这份材料");
  const expected = permit ? await aliasOf(app, peer, "search-source", remoteId) : null;
  const before = expected && (await listSubscriptions(app)).find(s => s.peer === peer && address(s) === expected);
  if (permit && (!before || before.mode === "cite" || !await permit(before))) throw denied();
  const known = await aliasOf(app, peer, "source", remoteId);
  const bound = before ? `?space=${encodeURIComponent(before.remoteSpace)}` : "";
  const d = await peerJson<{ id: string; space: string; kind: string; uri: string; title: string; originKey: string | null; text: string; truncated: boolean }>(app, peer, `/api/fed/source/${encodeURIComponent(remoteId)}${bound}`, undefined, 30_000);
  if (d.id !== remoteId || (before && before.remoteSpace !== d.space)) throw denied();
  return withinTx(app.db, async () => {
    const sub = (await listSubscriptions(app)).find(s => s.peer === peer && s.remoteSpace === d.space);
    if (permit && (!sub || address(sub) !== expected || !await permit(sub))) throw denied();
    if (!sub) throw new HttpError(404, `没有订阅 ${peer} 的空间 ${d.space}`);
    if (sub.mode === "cite") throw new HttpError(403, "这个空间只允许在线引用，不能取回副本");
    const id = await storeMirrorSource(app, peer, sub.localSpace, remoteId, d);
    return { id, title: d.title, space: sub.localSpace, lines: d.text.split("\n").length, truncated: d.truncated, existed: known === id };
  });
}

/** One sync subscription: apply the other server's changes since the last time. */
export async function syncSubscription(app: App, id: string) {
  const s = await one<SubRow>(app.db, "select * from peer_subscriptions where id = ?", id);
  if (!s) throw new HttpError(404, "没有这个订阅");
  if (s.mode !== "sync") throw new HttpError(400, "这个订阅只检索，不同步");
  let since = s.last_seq;
  let applied = 0;
  try {
    for (let page = 0; page < 50; page++) {
      const r = await peerJson<{ changes: Change[]; next: number; more: boolean }>(app, s.peer, `/api/fed/changes?space=${encodeURIComponent(s.remote_space)}&since=${since}&limit=100`, undefined, 60_000);
      // The user may have cancelled or redirected the subscription while the request was in flight.
      if (!await one(app.db, "select 1 from peer_subscriptions where id = ? and local_space = ? and mode = 'sync' and last_seq = ?", id, s.local_space, since)) break;
      // Sources first, so pages and memories that cite them find their local copies.
      const order = { source: 0, page: 1, memory: 2 } as const;
      for (const c of [...r.changes].sort((a, b) => order[a.entity] - order[b.entity])) {
        await applyChange(app, s, c);
        applied++;
      }
      since = r.next;
      await run(app.db, "update peer_subscriptions set last_seq = ?, synced_at = ?, error = null where id = ? and local_space = ?", since, now(), id, s.local_space);
      if (!r.more) break;
    }
  } catch (e) {
    await recordIncident(app, { area: "sync", code: "subscription-failed", severity: "error", message: String(e) });
    await run(app.db, "update peer_subscriptions set error = ? where id = ? and local_space = ?", (e as Error).message.slice(0, 300), id, s.local_space);
    throw e;
  }
  return { applied, lastSeq: since };
}

async function applyChange(app: App, s: SubRow, c: Change) {
  const space = s.local_space;
  if (c.entity === "source") {
    if (c.op === "delete") {
      // After a move the alias may already point to the destination's copy.
      const local = await one<{ id: string }>(app.db, "select id from sources where space_id = ? and uri = ? and deleted_at is null", space, mirrorUri(s.peer, c.id));
      if (local) await deleteSource(app, local.id);
      return;
    }
    await storeMirrorSource(app, s.peer, space, c.id, c.data as { kind: string; uri: string; title: string; originKey?: string | null; text: string });
  } else if (c.entity === "page") {
    const slug = c.id.slice(s.remote_space.length + 1);
    if (c.op === "delete") {
      try {
        await deletePage(app, space, slug, "peer");
      } catch {}
      return;
    }
    const d = c.data as { slug: string; meta: { title: string } & Record<string, unknown>; body: string };
    const base = pageBase(app, space, d.slug);
    await writePage(app, space, d.slug, { meta: d.meta, body: await localRefs(app, s.peer, d.body) }, { base, actor: "peer", message: `peer ${s.peer}: sync ${d.slug}` });
  } else if (c.entity === "memory") {
    const local = await aliasOf(app, s.peer, "memory", c.id);
    const d = c.data as { kind: MemoryKind; subject: string; content: string; status: string; sourceRefs: string[] } | undefined;
    if (c.op === "delete" || (d && d.status !== "active")) {
      if (local && (await getMemory(app, local)).status === "active") await retract(app, local, `${s.peer} 上已${d?.status === "superseded" ? "更新" : "撤回"}`);
      if (!d || d.status !== "active") return;
    }
    if (!d) return;
    const content = await localRefs(app, s.peer, d.content);
    if (local && (await getMemory(app, local)).content === content) return;
    if (local) await retract(app, local, `${s.peer} 上已更新`);
    const m = await remember(app, { spaceId: space, kind: d.kind, subject: d.subject, content, sourceRefs: await seqMap(d.sourceRefs, (r) => localRefs(app, s.peer, r)), createdBy: "agent", agentProfile: `peer:${s.peer}` });
    // Reviewed where it was written: this server's reviewer leaves it alone.
    await run(app.db, "update memories set reviewed_at = ?, review_verdict = 'keep' where id = ?", now(), m.id);
    await setAlias(app, s.peer, "memory", c.id, m.id);
  }
}

/** The scheduler's pass over every sync subscription. */
export async function syncAll(app: App) {
  // Writes that waited for a home go first, so the sync brings them back (mesh-write.ts).
  await (await import("./mesh-write.ts")).flushOutbox(app).catch((e) => console.warn("[omem] 补发镜像空间的写入失败：", (e as Error).message));
  const out: { id: string; applied?: number; error?: string }[] = [];
  for (const s of (await listSubscriptions(app)).filter((x) => x.mode === "sync")) {
    try {
      out.push({ id: s.id, applied: (await syncSubscription(app, s.id)).applied });
    } catch (e) {
      out.push({ id: s.id, error: (e as Error).message });
    }
  }
  return out;
}
