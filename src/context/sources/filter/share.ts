import { createHash } from "node:crypto";
import type { App } from "../../../core/app.ts";
import { all, one, run, setKv, tx } from "../../../core/db.ts";
import { HttpError, json, now } from "../../../core/util.ts";
import { chatAddress } from "../../../kernel/identity/capture/blocks.ts";
import { noteChecks } from "../../../kernel/identity/capture/checks.ts";
import { isTeam, nothingOn } from "../../../kernel/identity/capture/filters.ts";
import { MaterialHeld, screen, type Material, type Piece, type Screened } from "../../../kernel/identity/capture/screen.ts";
import { channelMaterialsOf, type LineCover } from "../../../kernel/channels/material-points.ts";
import { personalSpaceOwner } from "../../../kernel/identity/space-jobs.ts";
import { keepPrivate } from "../intake/capture-scope.ts";
import { movable, moveSource, sourceRoute, type Route } from "../intake/archive.ts";
import { deleteSource, getSource, originKeyOf, sourceText, upsertSource, type Source } from "../store.ts";
import { readLine, withoutQuote, writeLine, type ChatLine } from "./lines.ts";
import { aboutOf, labelled, passage, SECRET_LABELS, sharing } from "./passage.ts";
import { labelsOf } from "../../../kernel/identity/capture/labels.ts";

/**
 * From someone's own space to a team's (docs/v2/context/capture-privacy.md 5.2, 5.5). With nothing turned on for the
 * way there, a source moves as it always did. Where something may be covered, the original stays with its person and
 * the team's space gets a processed copy (`source_routes.copy_of`), made again whenever the original changes: line by
 * line for a chat, so that `#L12` is the same line in both. A copy is never written in any other way.
 */
const MINE = "归到团队的是处理过的副本，原文留在这里";

type Shares = { /** Original → its copies. */ ids: Map<string, string[]>; /** `<space> <chat address>` → the spaces it is shared to: its later months go there too. */ chats: Map<string, Set<string>>; spaces: Set<string> };
const shares = new WeakMap<App, Shares>();
/** Read once, then kept up here: capture asks it for every write. */
function sharesOf(app: App): Shares {
  let known = shares.get(app);
  if (!known) {
    known = { ids: new Map(), chats: new Map(), spaces: new Set() };
    shares.set(app, known);
    for (const r of all<{ copy: string; original: string; target: string; space: string; kind: string; uri: string }>(app.db, `select r.source_id copy, p.id original, c.space_id target, p.space_id space, p.kind, p.uri
      from source_routes r join sources c on c.id = r.source_id join sources p on p.id = r.copy_of where r.copy_of is not null and c.deleted_at is null`)) remember(known, r);
  }
  return known;
}
const chatKey = (space: string, uri: string) => `${space} ${chatAddress(uri)}`;
function remember(s: Shares, r: { copy: string; original: string; target: string; space: string; kind: string; uri: string }) {
  s.ids.set(r.original, [...new Set([...(s.ids.get(r.original) ?? []), r.copy])]);
  s.spaces.add(r.space);
  if (r.kind === "chat") (s.chats.get(chatKey(r.space, r.uri)) ?? s.chats.set(chatKey(r.space, r.uri), new Set()).get(chatKey(r.space, r.uri))!).add(r.target);
}

/** The original of the processed copy at this address, if that is what is there. */
export function originalAt(app: App, spaceId: string, uri: string): { copy: string; spaceId: string } | null {
  if (!sharesOf(app).ids.size) return null;
  return one<{ copy: string; spaceId: string }>(app.db, `select c.id copy, p.space_id "spaceId" from sources c join source_routes r on r.source_id = c.id join sources p on p.id = r.copy_of
    where c.space_id = ? and c.uri = ? and c.deleted_at is null and p.deleted_at is null`, spaceId, uri) ?? null;
}
/** What 整理 reads of it once it was filed: its processed copies, or the source itself. */
export const filedAs = (app: App, id: string): string[] => sharesOf(app).ids.get(id) ?? [id];
export const copyOf = (app: App, id: string) => one<{ copy_of: string | null }>(app.db, "select copy_of from source_routes where source_id = ?", id)?.copy_of ?? null;

/**
 * What `moveSource` does, for anything that may take material out of someone's own space. Gives what is there now: the
 * source itself, or its processed copy. `asked`: they said yes to it, keys and all; by hand is a yes too.
 */
export async function fileSource(app: App, id: string, target: string, reason: string, mode: Route["mode"] = "manual", ruleId?: string, expectedHash?: string, detail?: Record<string, unknown>, asked = mode === "manual"): Promise<Source> {
  const s = getSource(app, id), original = copyOf(app, id);
  // Taken back: the original is there already.
  if (original && getSource(app, original).spaceId === target) return withdraw(app, id, reason);
  const move = () => moveSource(app, id, target, reason, mode, ruleId, expectedHash, detail);
  const owner = personalSpaceOwner(app, s.spaceId);
  if (!owner || nothingOn(app) || !isTeam(app, target)) return move();
  const at = passage(app, s, { moment: "share", userId: owner, spaceId: target, team: true }), does = at && sharing(app, at);
  if (!at || !does) return move();
  movable(app, id, target, expectedHash, does.splits);
  const seen = await look(app, s, at);
  const stay = (why: string, verdict: string | null) => {
    run(app.db, "update source_routes set mode = 'fallback', reason = ?, decision_hash = ?, pending = 0, verdict = ?, suggested = ? where source_id = ?", why, s.hash, verdict, JSON.stringify(verdict ? [target] : []), id);
    return new HttpError(409, why);
  };
  const secrets = [...new Set([...seen.found.values()].filter((f) => f.secret).flatMap((f) => f.tags.filter((t) => SECRET_LABELS.includes(t))))];
  if (does.asks && secrets.length && !asked) {
    noteChecks(app, { userId: owner, ...aboutOf(s), name: s.title }, [{ moment: "share", by: "secret", label: "账号密码", result: "ask", tags: secrets }]);
    throw stay(`${secrets.join("、")}，移到团队空间之前先问你`, "proposed");
  }
  const whole = s.kind === "chat" ? undefined : seen.found.get(s.id);
  if (whole?.keep === "skip") throw stay(`${whole.why}：不放进团队空间`, null);
  if (whole?.scope && whole.scope !== "shared") {
    if (whole.scope === "private") await keepPrivate(app, owner, id);
    throw stay("插件认为这一份只能留在个人空间", null);
  }
  if (!does.splits) {
    const moved = move();
    const labels = labelled(moved.meta, seen.found.values(), labelsOf(moved.meta));
    if (labelsOf(labels).length !== labelsOf(moved.meta).length) run(app.db, "update sources set meta = ? where id = ?", JSON.stringify(labels), id);
    return getSource(app, id);
  }
  return makeCopy(app, s, target, seen, { reason, mode, ruleId: ruleId ?? null, detail: detail ?? {} });
}

// ---- looking ------------------------------------------------------------------------

/** One line of a chat, or the whole of anything else, and what was found in it; `lines`: which were looked at now. */
export type Seen = { found: Map<string, Screened>; lines?: Map<number, ChatLine>; prints?: string };
export const lineId = (i: number, l: ChatLine) => l.id ?? `L${i + 1}`;

export async function look(app: App, s: Source, at: NonNullable<ReturnType<typeof passage>>, only?: (line: number, text: string) => boolean): Promise<Seen> {
  const m: Material = { ...at, title: s.title, ...(typeof s.meta.url === "string" ? { url: s.meta.url } : {}), about: aboutOf(s) }, text = sourceText(app, s.id);
  if (s.kind !== "chat") return { found: await screen(app, m, [{ id: s.id, text }]) };
  const all = text ? text.split("\n") : [], lines = new Map<number, ChatLine>();
  const pieces: Piece[] = [];
  all.forEach((line, i) => {
    if (only && !only(i, line)) return;
    const l = readLine(line);
    lines.set(i, l);
    if (l.body.trim()) pieces.push({ id: lineId(i, l), text: l.body, ...(l.sender ? { sender: l.sender } : {}), ...(l.at ? { at: l.at } : {}) });
  });
  return { found: pieces.length ? await screen(app, m, pieces) : new Map(), lines, prints: all.map(print).join("") };
}
/** Enough to tell that a line of the original changed; four characters a line, and nothing to read it back from. */
const print = (line: string) => createHash("sha256").update(line).digest("base64").slice(0, 4);
/** On the route of a copy that went because its original did; it comes back with it (an undone deletion). */
const GONE = "original-deleted";
const printsKey = (copy: string) => `material_copy:${copy}`;

const WITHHELD = "［这条没有共享］";
/** What the copy says on these lines. */
function linesOf(app: App, target: string, seen: Seen): { text: Map<number, string>; covers: LineCover[] } {
  const text = new Map<number, string>(), covers: LineCover[] = [];
  for (const [i, l] of seen.lines!) {
    const f = seen.found.get(lineId(i, l)), withheld = f?.keep === "skip" || (f?.scope && f.scope !== "shared");
    const body = withheld ? WITHHELD : f?.text ?? l.body;
    // A file sent in the chat is material of its own: here only as what of it is here.
    const refs = [...l.refs.matchAll(/src:([\w-]+)/g)].flatMap((r) => { const there = inSpace(app, r[1], target); return there ? [` → src:${there}`] : []; }).join("");
    text.set(i, writeLine(l, body, body === l.body ? refs : ""));
    // Only what it quotes was changed: the message itself says what it said.
    if (withoutQuote(body) !== withoutQuote(l.body)) covers.push({ line: i + 1, text: withoutQuote(body) });
  }
  return { text, covers };
}
function inSpace(app: App, id: string, space: string): string | undefined {
  return one<{ id: string }>(app.db, `select s.id from sources s left join source_routes r on r.source_id = s.id
    where s.space_id = ? and s.deleted_at is null and (s.id = ? or r.copy_of = ?)`, space, id, id)?.id;
}

// ---- the copy ------------------------------------------------------------------------

function settle(app: App, id: string, r: { origin: string; mode: Route["mode"]; reason: string; ruleId: string | null; hash: string; copyOf: string | null }) {
  run(app.db, "insert into source_routes(source_id, origin_space, mode, reason) select ?, ?, ?, ? where not exists (select 1 from source_routes where source_id = ?)", id, r.origin, r.mode, r.reason, id);
  run(app.db, "update source_routes set mode = ?, reason = ?, rule_id = ?, decision_hash = ?, pending = 0, verdict = null, suggested = '[]', copy_of = coalesce(?, copy_of) where source_id = ?", r.mode, r.reason, r.ruleId, r.hash, r.copyOf, id);
}

function makeCopy(app: App, s: Source, target: string, seen: Seen, route: { reason: string; mode: Route["mode"]; ruleId: string | null; detail: Record<string, unknown> }): Source {
  const c = contents(app, s, target, seen, null);
  const copy = tx(app.db, () => {
    const { id } = upsertSource(app, { spaceId: target, kind: s.kind, uri: s.uri, title: s.title, mime: s.mime, text: c.text, meta: c.meta });
    if (!one(app.db, "select 1 from sources where id = ? and deleted_at is null", id)) throw new HttpError(409, "这个会话在目标空间里删掉过，设了别再收");
    run(app.db, "update sources set attention = ?, attention_by = ? where id = ?", s.attention ?? null, s.attentionBy ?? null, id);
    settle(app, id, { origin: s.spaceId, mode: route.mode, reason: route.reason, ruleId: route.ruleId, hash: s.hash, copyOf: s.id });
    run(app.db, "insert into source_moves(source_id, from_space, to_space, reason, at, mode, detail) values(?,?,?,?,?,?,?)", id, s.spaceId, target, route.reason, now(), route.mode, JSON.stringify({ ...route.detail, copyOf: s.id }));
    // The original is settled where it is: neither rules, judging nor the nightly passes take it further.
    settle(app, s.id, { origin: s.spaceId, mode: "manual", reason: MINE, ruleId: null, hash: s.hash, copyOf: null });
    run(app.db, "delete from archive_recheck where source_id = ?", s.id);
    if (seen.prints !== undefined) setKv(app.db, printsKey(id), seen.prints);
    if (c.covers) channelMaterialsOf(s.uri)?.mirror(app, s.id, id, c.covers);
    return id;
  });
  remember(sharesOf(app), { copy, original: s.id, target, space: s.spaceId, kind: s.kind, uri: s.uri });
  return getSource(app, copy);
}

/** `had`: the copy's lines so far, when only some of the original's were looked at. */
function contents(app: App, s: Source, target: string, seen: Seen, had: { lines: string[]; labels: string[] } | null) {
  const { original, meant: _, covered: __, ...rest } = s.meta;
  if (s.kind !== "chat") {
    const f = seen.found.get(s.id), text = f?.text ?? sourceText(app, s.id), changed = f?.text !== undefined;
    // The file it was read from says what was covered: it does not go along.
    return { text, meta: labelled({ ...rest, ...(original !== undefined && !changed ? { original } : {}) }, seen.found.values()) };
  }
  const { text, covers } = linesOf(app, target, seen), all = sourceText(app, s.id).split("\n");
  return { text: all.map((_, i) => text.get(i) ?? had!.lines[i]).join("\n"), covers, meta: labelled(rest, seen.found.values(), had?.labels) };
}

/** The original as it is now, looked at where it changed (`whole`: all of it, after the settings did). Nothing to do: false. */
export async function catchUp(app: App, copyId: string, whole = false): Promise<boolean> {
  const route = sourceRoute(app, copyId), from = copyOf(app, copyId);
  if (!route || !from) return false;
  const s = getSource(app, from), copy = getSource(app, copyId), target = copy.spaceId;
  if (s.deletedAt) {
    if (!copy.deletedAt) {
      deleteSource(app, copyId);
      run(app.db, "update source_routes set decision_hash = ? where source_id = ?", GONE, copyId);
    }
    return true;
  }
  // Deleted there, not here: whoever did wants none, and none is made again.
  if (copy.deletedAt && route.decision_hash !== GONE) {
    run(app.db, "update source_routes set copy_of = null where source_id = ?", copyId);
    shares.delete(app);
    return false;
  }
  // Said since to be theirs alone: the team's stays as it was until they take it back.
  if (s.visibility === "private" || s.meta.captureScope === "private" || s.meta.captureScope === "mine") return false;
  if (!whole && !copy.deletedAt && route.decision_hash === s.hash && copy.uri === s.uri) return false;
  if (copy.uri !== s.uri) run(app.db, "update sources set uri = ?, origin_key = ? where id = ?", s.uri, originKeyOf(s), copyId);
  const at = passage(app, s, { moment: "share", userId: personalSpaceOwner(app, s.spaceId), spaceId: target, team: true })!;
  const prints = one<{ value: string }>(app.db, "select value from kv where key = ?", printsKey(copyId))?.value ?? "";
  const lines = sourceText(app, copyId).split("\n"), partly = s.kind === "chat" && !whole && !copy.deletedAt && !!prints;
  const seen = await look(app, s, at, partly ? (i, line) => prints.slice(i * 4, i * 4 + 4) !== print(line) : undefined);
  const c = contents(app, s, target, seen, partly ? { lines, labels: labelsOf(copy.meta) } : null);
  tx(app.db, () => {
    const r = upsertSource(app, { spaceId: target, kind: s.kind, uri: s.uri, title: s.title, mime: s.mime, text: c.text, meta: c.meta, previousText: lines.join("\n") });
    if (r.status === "unchanged") run(app.db, "update sources set meta = ? where id = ?", JSON.stringify(c.meta), copyId);
    run(app.db, "update source_routes set decision_hash = ? where source_id = ?", s.hash, copyId);
    if (seen.prints !== undefined) setKv(app.db, printsKey(copyId), seen.prints);
    if (c.covers) channelMaterialsOf(s.uri)?.mirror(app, s.id, copyId, c.covers, partly ? [...seen.lines!.keys()].map((i) => i + 1) : undefined);
  });
  return true;
}

/** Someone took the team's copy back: it goes, and the original stays with them for good. */
function withdraw(app: App, copyId: string, reason: string): Source {
  const from = copyOf(app, copyId)!, gone = sourceRoute(app, copyId)!;
  deleteSource(app, copyId);
  run(app.db, "update source_routes set copy_of = null where source_id = ?", copyId);
  run(app.db, "delete from kv where key = ?", printsKey(copyId));
  run(app.db, "update source_routes set reason = ? where source_id = ?", reason || gone.reason, from);
  shares.delete(app);
  return getSource(app, from);
}

// ---- keeping up ----------------------------------------------------------------------

/** Chats shared to a space whose months here do not all have a copy there: a new month began, or older ones were read in. */
function missing(app: App): { original: string; target: string; like: string }[] {
  const out: { original: string; target: string; like: string }[] = [];
  for (const [key, targets] of sharesOf(app).chats) {
    const at = key.indexOf(" "), space = key.slice(0, at), address = key.slice(at + 1);
    for (const target of targets) for (const s of all<{ id: string; like: string | null }>(app.db, `select s.id,
      (select r.source_id from source_routes r join sources c on c.id = r.source_id join sources p on p.id = r.copy_of where c.space_id = ? and c.deleted_at is null and p.space_id = ? and (p.uri = ? or p.uri like ?) limit 1) "like"
      from sources s where s.space_id = ? and s.kind = 'chat' and s.deleted_at is null and s.visibility <> 'private' and (s.uri = ? or s.uri like ?)
        and not exists (select 1 from source_routes r join sources c on c.id = r.source_id where r.copy_of = s.id and c.space_id = ?)`,
      target, space, address, `${address}@%`, space, address, `${address}@%`, target)) if (s.like) out.push({ original: s.id, target, like: s.like });
  }
  return out;
}

/** Copies behind their originals, brought up to them. One whose plugin does not answer waits; the others go on. `afresh`: with those another device's data brought (kernel/peers/pull.ts). */
export async function catchUpAll(app: App, afresh = false): Promise<string[]> {
  if (afresh) shares.delete(app);
  const done: string[] = [];
  const each = async (id: string, go: () => Promise<unknown>) => {
    try { if (await go()) done.push(id); }
    catch (e) { if (!(e instanceof MaterialHeld)) console.warn(`[omem] 团队空间那份处理过的副本没跟上 ${id}：${(e as Error).message}`); }
  };
  if (!sharesOf(app).ids.size) return done;
  // The copies there are first: one whose original was put aside as a past month makes way for the new month's.
  for (const r of all<{ id: string }>(app.db, `select r.source_id id from source_routes r join sources p on p.id = r.copy_of join sources c on c.id = r.source_id
    where r.copy_of is not null and (r.decision_hash is null or r.decision_hash <> p.hash or c.uri <> p.uri or (p.deleted_at is null) <> (c.deleted_at is null))`)) await each(r.id, () => catchUp(app, r.id));
  for (const m of missing(app)) await each(m.original, async () => {
    const s = getSource(app, m.original), like = sourceRoute(app, m.like)!;
    const at = passage(app, s, { moment: "share", userId: personalSpaceOwner(app, s.spaceId), spaceId: m.target, team: true })!;
    movable(app, s.id, m.target, undefined, true);
    const copy = makeCopy(app, s, m.target, await look(app, s, at), { reason: like.reason, mode: like.mode, ruleId: like.rule_id, detail: {} });
    done.push(copy.id);
    return false;
  });
  return done;
}

/** While the service runs: an original changed by whichever way is followed at once, and the team's 整理 told. */
export function followOriginals(app: App) {
  let running: Promise<void> | null = null, again = false;
  const go = () => {
    if (running) { again = true; return; }
    running = new Promise((r) => setTimeout(r, 200)).then(() => catchUpAll(app)).then(async (ids) => {
      const { scheduleIngest } = await import("../../../kernel/agent/jobs.ts");
      for (const id of ids) { const s = getSource(app, id); if (!s.deletedAt) scheduleIngest(app, s.spaceId, [id], "", { origin: "处理过的副本有更新" }); }
    }).catch((e) => console.warn(`[omem] 跟上处理过的副本失败：${(e as Error).message}`)).finally(() => { running = null; if (again) { again = false; go(); } });
  };
  app.events.on("event", (e) => {
    if (e.type !== "changed" || e.entity !== "source") return;
    const known = sharesOf(app);
    if (known.ids.has(e.id) || (e.spaceId && known.spaces.has(e.spaceId) && one(app.db, "select 1 from sources where id = ? and kind = 'chat'", e.id))) go();
  });
}
