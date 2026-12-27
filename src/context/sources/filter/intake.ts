import { unlinkSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import { json, sha256 } from "../../../core/util.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { filtersFor, isTeam, nothingOn } from "../../../kernel/identity/capture/filters.ts";
import { LeftOut, type CaptureScope, type Judged } from "../../../kernel/identity/capture/rules.ts";
import type { Arrived, By } from "../../../kernel/identity/capture/arriving.ts";
import { screen, secretsIn, type Material, type Screened } from "../../../kernel/identity/capture/screen.ts";
import { noteChecks } from "../../../kernel/identity/capture/checks.ts";
import { personalSpaceOwner } from "../../../kernel/identity/space-jobs.ts";
import { keepPrivate } from "../intake/capture-scope.ts";
import { prepareArchive } from "../intake/archive.ts";
import { appendToSource, upsertSource, type UpsertInput, type UpsertResult } from "../store.ts";
import { aboutOf, labelled, passage, sharing } from "./passage.ts";
import { labelsOf, UNJUDGED } from "../../../kernel/identity/capture/labels.ts";
import { eraseJudged } from "./judged.ts";
import { catchUp, fileSource, originalAt } from "./share.ts";

/**
 * Where every single piece of material from outside comes in (docs/v2/context/capture-privacy.md 5.2): looked at, then
 * stored as one thing, or not at all. A chat's messages, which go three ways at once, are looked at by their channel
 * before they part (adapters/channels/lark/personal/screen.ts). What omem makes itself does not come through here;
 * test/context/sources/filter/writers.test.ts has the list.
 *
 * It throws LeftOut for what is not to be kept, and MaterialHeld (kernel/identity/capture/screen.ts) when a plugin, or
 * a model asked about their own sentences, has to look and does not answer: nothing was stored, and the caller does not
 * move on past it.
 */

const ONE = "it";
/** With nothing turned on: labelled and stored at once. Null when something is, and `bringIn` has to be waited for. */
export async function bringInNow(app: App, input: UpsertInput, by: By): Promise<Arrived | null> {
  if (!await nothingOn(app)) return null;
  const at = passage(app, input, { moment: "collect", userId: by.userId, spaceId: input.spaceId, team: false });
  if (!at) return upsertSource(app, input);
  const m: Material = { ...at, title: input.title, about: aboutOf(input) }, found = secretsIn(app, m, [{ id: ONE, text: input.text }]).get(ONE);
  const r = await upsertSource(app, { ...input, meta: labelled(input.meta, found ? [found] : []) });
  if (found && r.status !== "unchanged") await noteChecks(app, { userId: by.userId, ...m.about, name: input.title }, [{ moment: "collect", by: "secret", label: "账号密码", result: "tag", tags: found.tags }]);
  return r;
}

export async function bringIn(app: App, input: UpsertInput, by: By): Promise<Arrived> {
  const now = by.judge ? null : await bringInNow(app, input, by);
  if (now) return now;
  // A processed copy is made from its original and nothing else: new text goes there.
  const original = await originalAt(app, input.spaceId, input.uri);
  if (original) {
    const r = await bringIn(app, { ...input, spaceId: original.spaceId, archive: undefined }, by);
    await catchUp(app, original.copy);
    return { ...r, id: original.copy };
  }
  const to = await prepareArchive(app, input), target = to?.input.spaceId ?? input.spaceId, home = await personalSpaceOwner(app, input.spaceId);
  const team = await isTeam(app, target);
  const share = team && home ? passage(app, input, { moment: "share", userId: home, spaceId: target, team }) : null;
  // Filed on arrival, and changed on the way there: kept at home first, as it is.
  if (share && !(to?.sourceId && await isTeam(app, (await spaceOf(app, to.sourceId))!)) && await sharing(app, share)) {
    const kept = await store(app, { ...input, archive: undefined }, by, false);
    const { visibility, meta } = (await one<{ visibility: string; meta: string }>(app.db, "select visibility, meta from sources where id = ?", kept.id))!;
    if (visibility === "private" || (by.judge && json<{ captureScope?: string }>(meta, {}).captureScope === "mine")) return kept;
    // Filed by the same settings next time, should it not go now.
    await run(app.db, "update source_routes set mode = 'fallback', reason = ?, decision_hash = null, pending = 0 where source_id = ? and mode = 'manual' and copy_of is null and not exists (select 1 from source_routes c where c.copy_of = source_routes.source_id)", to!.reason, kept.id);
    const there = await fileSource(app, kept.id, target, to!.reason, to!.mode, to!.ruleId);
    return { ...kept, id: there.id };
  }
  return store(app, input, by, team);
}
const spaceOf = async (app: App, id: string) => (await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", id))?.space_id;

async function store(app: App, input: UpsertInput, by: By, team: boolean): Promise<Arrived> {
  const at = passage(app, input, { moment: "collect", userId: by.userId, spaceId: input.spaceId, team });
  if (!at) return upsertSource(app, input);
  const had = await one<{ id: string; hash: string; meta: string; deleted_at: string | null }>(app.db, "select id, hash, meta, deleted_at from sources where space_id = ? and uri = ?", input.spaceId, input.uri);
  // Kept though a sentence of theirs had not been judged: that is what is asked now.
  const open = !!by.judge && !!had && !had.deleted_at && had.meta.includes('"scopeBy":"unjudged"'), again = by.again || open;
  // The same as last time, whatever was found in it then: nothing new to look at.
  if (!again && had && !had.deleted_at && had.hash === sha256(input.text.replace(/\r\n?/g, "\n"))) return upsertSource(app, { ...input, meta: { ...input.meta, ...keptMarks(had.meta) } });
  const m: Material = { ...at, title: input.title, ...(typeof input.meta?.url === "string" ? { url: input.meta.url } : {}), about: aboutOf(input) };
  const said = input.meta?.scopeBy ? undefined : input.meta?.captureScope as CaptureScope | undefined;
  if (by.unseen) return keepUnseen(app, input, by, m);
  const found: Screened | undefined = (await screen(app, m, [{ id: ONE, text: input.text, said: { scope: said } }])).get(ONE);
  if (found?.keep === "skip") throw new LeftOut(found.why ?? "插件决定不收");
  const scope = found?.scope, own = await personalSpaceOwner(app, input.spaceId) === by.userId;
  if (team && scope && scope !== "shared") throw new LeftOut("插件认为这一份只能留在个人空间，没有放进团队空间");
  const judged: Judged = (await by.judge?.({ title: input.title, text: found?.text ?? input.text }, { space: input.spaceId, team })) ?? {};
  if (judged.out) {
    if (open) await eraseJudged(app, by.userId, had!.id, judged.out);
    throw new LeftOut(judged.out);
  }
  // Theirs alone by a sentence of theirs, though it was on its way to a team's space: kept with them. What the team has already is changed on its page.
  if (team && !had && judged.scope && judged.scope !== "shared") return store(app, { ...input, spaceId: personalSpaceId(by.userId), meta: { ...input.meta, captureScope: judged.scope } }, { ...by, judge: undefined }, false);
  const changed = found?.text !== undefined && found.text !== input.text;
  const theirs = own && scope !== "private" && said !== "private" ? (judged.open ? { captureScope: "mine", scopeBy: "unjudged" } : judged.scope && (!had || open) ? { captureScope: judged.scope } : null) : null;
  const { original, scopeBy: _, ...meta } = { ...labelled(input.meta, found ? [found] : []) } as Record<string, unknown>;
  const marked = {
    ...meta,
    // The file it was read from says what was covered.
    ...(original !== undefined && !changed ? { original } : {}),
    ...(changed ? { covered: found!.hits || true } : {}),
    ...(own && scope ? { captureScope: scope, scopeBy: "plugin" } : {}),
    ...theirs,
    ...(judged.open ? { labels: [...labelsOf(meta), UNJUDGED] } : {}),
    ...(found?.keep === "store" ? { storeOnly: true } : {}),
  };
  const r = await upsertSource(app, { ...input, text: found?.text ?? input.text, meta: marked }, { forgetOnTextChange: !!by.again && changed });
  if (again && r.status === "unchanged") await run(app.db, "update sources set meta = ? where id = ?", JSON.stringify(marked), r.id);
  if (changed && typeof original === "string") await dropFile(app, original);
  if (own && r.id && (scope === "private" || theirs?.captureScope === "private")) await keepPrivate(app, by.userId, r.id);
  await onlyStored(app, r.id, found?.keep === "store", !!had && had.meta.includes('"storeOnly":true'));
  return changed ? { ...r, covered: true } : r;
}

/** One message at the end of a chat, from a channel that keeps nothing of it but this line. `message.id` is on record, not in the line. */
export async function bringLine(app: App, input: Omit<UpsertInput, "text" | "kind">, message: { id: string; sender: string; at: string; text: string }): Promise<UpsertResult> {
  const chat = { ...input, kind: "chat" as const }, userId = await personalSpaceOwner(app, input.spaceId), team = !userId;
  const at = passage(app, chat, { moment: "collect", userId, spaceId: input.spaceId, team })!;
  const m: Material = { ...at, title: input.title, about: { channel: at.from, kind: "chat", target: input.uri.slice(at.from.length + 1) } }, piece = { id: message.id, text: message.text, sender: message.sender, at: message.at };
  const found = (await nothingOn(app) ? secretsIn(app, m, [piece]) : await screen(app, m, [piece])).get(message.id);
  if (found?.keep === "skip" || (team && found?.scope && found.scope !== "shared")) throw new LeftOut(found.why ?? "插件决定不收");
  const had = json<Record<string, unknown>>((await one<{ meta: string }>(app.db, "select meta from sources where space_id = ? and uri = ?", input.spaceId, input.uri))?.meta, {});
  const r = await appendToSource(app, { ...chat, lines: [`[${message.at}] ${message.sender}: ${(found?.text ?? message.text).replace(/\n/g, " ⏎ ")}`], meta: { ...input.meta, ...(found?.tags.length ? { labels: labelled(undefined, [found], labelsOf(had)).labels } : {}), ...(found?.scope && !team ? { captureScope: found.scope, scopeBy: "plugin" } : {}) } });
  if (found?.scope === "private" && userId) await keepPrivate(app, userId, r.id);
  return r;
}

/** What earlier looks left on a source, for a write that brings the same text. */
export function keptMarks(meta: string): Record<string, unknown> {
  const { labels, covered, storeOnly, scopeBy, captureScope } = JSON.parse(meta || "{}") as Record<string, unknown>;
  return Object.fromEntries(Object.entries({ labels, covered, storeOnly, ...(scopeBy ? { scopeBy, captureScope } : {}) }).filter(([, v]) => v !== undefined));
}

/** 收下但不整理: searchable, and 整理 does not read it (attention.ts). A level someone chose stands. */
export async function onlyStored(app: App, id: string, on: boolean, was: boolean) {
  if (on) await run(app.db, "update sources set attention = 'reference', attention_by = 'rule' where id = ? and (attention_by is null or attention_by = 'rule')", id);
  else if (was) await run(app.db, "update sources set attention = null, attention_by = null where id = ? and attention = 'reference' and attention_by = 'rule'", id);
}

/** Asked for by the person at the page: in their own space, 仅私下, until the plugin has looked; then it goes where it was meant to (redo.ts). */
async function keepUnseen(app: App, input: UpsertInput, by: By, m: Material): Promise<Arrived> {
  const r = await upsertSource(app, { ...input, archive: undefined, spaceId: personalSpaceId(by.userId), meta: { ...input.meta, captureScope: "private", scopeBy: "plugin", meant: input.spaceId } });
  await keepPrivate(app, by.userId, r.id);
  await noteChecks(app, { userId: by.userId, ...m.about, name: m.title }, (await filtersFor(app, m)).map((f) => ({ moment: "collect", by: f.key, label: f.label, result: "later" })));
  return r;
}

/** An original nothing else here uses. */
export async function dropFile(app: App, name: string) {
  if (await one(app.db, "select 1 from stored_file_refs where name = ? limit 1", name)) return;
  try { unlinkSync(join(app.filesDir, name)); } catch { /* Kept by another path, or gone already. */ }
}
