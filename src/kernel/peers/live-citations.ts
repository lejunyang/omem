import { z } from "zod";
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { findSpace } from "../../core/spaces.ts";
import { seqEvery } from "../../core/seq.ts";
import { HttpError, sha256 } from "../../core/util.ts";
import { can } from "../identity/permissions.ts";
import { contextActive } from "../modules/context-state.ts";
import { peerFetch } from "./peers.ts";

/** Only the address of a citation is durable. A subscription or a pairing token can be replaced. */
export type RemoteTarget = { space: string; type: "source" | "page" | "memory"; id: string };
export type RemoteWindow = { from?: number; to?: number; check?: boolean };
export type CitationAccess = { readers: readonly string[]; spaces: readonly string[] | null };
export const liveId = (id: string) => /^fed_[a-f0-9]{24}$/.test(id);
const key = (peer: string, address: string) => "fed_" + sha256(JSON.stringify([peer, address])).slice(0, 24);
const unavailable = () => new HttpError(404, "这条共享引用已失效或你没有阅读权限。恢复原授权后可以重新打开。");

export function citationKey(peer: string, { space, type, id }: RemoteTarget) {
  const address = JSON.stringify({ space, type, id });
  return { address, ref: key(peer, address) };
}

export async function allowedReference(app: App, access: CitationAccess, local: string, type: RemoteTarget["type"]) {
  const kind = type === "source" ? "sources" : type === "page" ? "pages" : "memory";
  const cap = type === "source" ? "sources.view" : type === "page" ? "wiki.view" : "memories.view";
  return contextActive(kind) && (!access.spaces || access.spaces.includes(local)) && !!access.readers.length
    && await seqEvery(access.readers, async user => await can(app, user, "space.read", local) && await can(app, user, cap, local));
}

export async function referenceAddress(app: App, ref: string, access: CitationAccess) {
  if (!liveId(ref)) throw unavailable();
  const row = await one<{ peer: string; remote_id: string }>(app.db,
    "select peer,remote_id from peer_aliases where entity='cite' and local_id=?", ref);
  if (!row || key(row.peer, row.remote_id) !== ref) throw unavailable();
  const target: RemoteTarget = JSON.parse(row.remote_id);
  const sub = await one<{ local_space: string }>(app.db,
    "select local_space from peer_subscriptions where peer=? and remote_space=? and mode='cite'", row.peer, target.space);
  if (!sub) throw unavailable();
  const mirror = (await findSpace(app, sub.local_space))?.settings.mirror as { peer?: string; remoteSpace?: string } | undefined;
  if (mirror?.peer !== row.peer || mirror.remoteSpace !== target.space || !await allowedReference(app, access, sub.local_space, target.type)) throw unavailable();
  return { target, peer: row.peer, local: sub.local_space };
}

const windowResult = z.object({
  title: z.string(), text: z.string(), lineStart: z.number().int(), lineEnd: z.number().int(),
  lines: z.number().int(), updatedAt: z.string(),
});

/** This is also the path for an agent reading a result. No fallback to local sources or to a previous read. */
export async function readReference(app: App, ref: string, access: CitationAccess, range: RemoteWindow = {}) {
  const { peer, target, local } = await referenceAddress(app, ref, access);
  const unreachable = () => new HttpError(503, "暂时连不上共享方，无法核对原文。请稍后重试。");
  const res = await peerFetch(app, peer, "/api/fed/cite", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...range, ...target }), timeoutMs: 8000,
  }).catch(() => { throw unreachable(); });
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status >= 500) throw unreachable();
    if (res.status === 416) throw new HttpError(416, "引用的行已超出原文范围。");
    if (res.status === 410) throw new HttpError(410, "共享方已删除或撤回这份内容。");
    throw unavailable();
  }
  const result = windowResult.safeParse(await res.json().catch(() => null));
  if (!result.success) throw unreachable();
  // Local membership or the subscription may have changed while waiting for the other server.
  if ((await referenceAddress(app, ref, access)).local !== local) throw unavailable();
  return { ...result.data, id: ref, spaceId: local, type: target.type, peer };
}
