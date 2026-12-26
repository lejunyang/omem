import { maybe, seqFilter, seqFind, seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, stmt } from "../../core/db.ts";
import { OWNER, personalSpaceId } from "../../core/users.ts";
import { can } from "./permissions.ts";
import { hostAccount } from "./space-jobs.ts";
import { findSpace } from "../../core/spaces.ts";
import { json } from "../../core/util.ts";
import { captureRoutingOf } from "../channels/points.ts";

import { archivedMessageSpaces } from "../base/message-origins.ts";
export { archivedMessageSpaces };

/** Shared by conversations, collection and rules. Explicit settings precede inferred locations. */
export async function chatBinding(app: App, channel: string, chatId: string): Promise<string | undefined> {
  return maybe(await captureRoutingOf(channel)?.binding?.(app, chatId), (xs) => seqFind(xs, async id => id && await findSpace(app, id)));
}

/** `captureSpace` for the owner over many chats at once (the settings list): a few queries, not several per chat. */
export async function ownerCaptureSpaces(app: App, channel: string, chatIds: string[]): Promise<Map<string, string>> {
  const userId = OWNER;
  const personal = personalSpaceId(userId);
  const routing = captureRoutingOf(channel);
  const bindings = await routing?.bindings?.(app, chatIds);
  const spaces = new Map((await all<{ id: string; kind: string }>(app.db, "select id,kind from spaces")).map((s) => [s.id, s.kind]));
  // One indexed lookup per unbound chat (sources_uri); a `like` over sources would scan the whole table.
  const existing = stmt(app.db, "select space_id from sources where uri = ? and deleted_at is null order by captured_at");
  const candidate = routing?.defaultSpace(app, userId);
  const def = candidate !== undefined && spaces.has(candidate) ? candidate : personal;
  return new Map(
    await seqMap(chatIds, async (id) => {
      const binding = (bindings?.get(id) ?? []).find((s) => s && spaces.has(s));
      const uri = routing?.sourceUri?.(id);
      const copy = binding || !uri ? undefined : (await existing.all(uri) as { space_id: string }[])
        .find((r) => spaces.has(r.space_id) && (spaces.get(r.space_id) !== "personal" || r.space_id === personal))?.space_id;
      return [id, binding ?? copy ?? def];
    }),
  );
}
/**
 * Where a chat's capture goes. `userId`: whose capture it is (docs/v2/kernel/multi-user.md, “采集进哪个空间”):
 * a binding or an existing copy of the chat counts only in a space that person may capture into
 * (`capture.route`), otherwise their own personal space — someone else's capture of a shared private
 * chat never lands in the owner's personal space.
 */
export async function captureSpace(app: App, channel: string, chatId: string | undefined, userId: string): Promise<string> {
  if (chatId) {
    const bound = await chatBinding(app, channel, chatId);
    if (bound && await can(app, userId, "capture.route", bound)) return bound;
    const existing = await existingChatSpace(app, channel, chatId, userId);
    if (existing) return existing;
  }
  const personal = personalSpaceId(userId);
  if (userId !== OWNER) return personal;
  const def = captureRoutingOf(channel)?.defaultSpace(app, userId);
  return def !== undefined && await findSpace(app, def) ? def : personal;
}

/** The installation's collection, meeting rules and incoming inbox share one account. */
export async function hostCaptureSpace(app: App, channel: string, chatId?: string) {
  return captureSpace(app, channel, chatId, (await hostAccount(app)).userId);
}

/** Being able to administer someone else's personal space does not make it a
 * destination for this account's messages, even for a shared chat. */
export async function existingChatSpace(app: App, channel: string, chatId: string, userId: string) {
  const uri = captureRoutingOf(channel)?.sourceUri?.(chatId);
  if (!uri) return undefined;
  const copies = await all<{ space_id: string; kind: string }>(app.db,
    "select s.space_id,p.kind from sources s join spaces p on p.id=s.space_id where s.uri=? and s.deleted_at is null order by s.captured_at", uri);
  return (await seqFind(copies, async r => (r.kind !== "personal" || r.space_id === personalSpaceId(userId)) &&
    await can(app, userId, "capture.route", r.space_id)))?.space_id;
}

/** Snapshot incoming messages together, before rules or watches wait to handle them. */
export async function messageSourceSpaces(app: App, channel: string, messages: { id?: string; chatId?: string }[]) {
  const archived = await archivedMessageSpaces(app, messages.flatMap(m => m.id ? [m.id] : []));
  const bindings = new Map<string, string>();
  return seqMap(messages, async ({ id, chatId }) => {
    const stored = id && archived.get(id);
    if (stored) return stored;
    if (!chatId) return undefined;
    const space = bindings.get(chatId) ?? await hostCaptureSpace(app, channel, chatId);
    bindings.set(chatId, space);
    return [space];
  });
}

/**
 * Someone other than the owner capturing a thing (by origin_key) that already has a copy in a shared
 * space they read: it is not stored again for them; they are recorded as able to see it
 * (source_viewers, docs/v2/kernel/multi-user.md “采集前先查”). Returns that copy, or null. One filed there out of their
 * own capture because they said it may be shared (capture/rules.ts) does not count: it goes on being fed from it.
 * Nor does a processed copy (context/sources/filter/share.ts): it is not what they would have read.
 */
export async function sharedCopyFor(app: App, userId: string, originKey: string, evidence: string) {
  if (userId === OWNER) return null;
  const readable = new Set(await seqFilter((await all<{ id: string }>(app.db, "select id from spaces")).map((s) => s.id), (s) => can(app, userId, "space.read", s)));
  const copy = (await all<{ id: string; space_id: string; meta: string; origin: string | null }>(app.db, "select s.id, s.space_id, s.meta, r.origin_space origin from sources s left join source_routes r on r.source_id = s.id where s.origin_key = ? and s.deleted_at is null and r.copy_of is null", originKey))
    .filter((c) => c.origin !== personalSpaceId(userId) || json<Record<string, unknown>>(c.meta, {}).captureScope !== "shared").find((c) => readable.has(c.space_id) && !c.space_id.startsWith("personal"));
  if (!copy) return null;
  await run(app.db, "insert into source_viewers(source_id,user_id,evidence,at) values(?,?,?,?) on conflict(source_id,user_id) do update set at = excluded.at", copy.id, userId, evidence, new Date().toISOString());
  return copy;
}
