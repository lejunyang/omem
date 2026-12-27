import { seqEvery, seqFilter, seqMap, seqSome } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, setKv, tx, dbStart } from "../../../core/db.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { HttpError, json, now, sameJson } from "../../../core/util.ts";
import { notify, notifyHost } from "../../../kernel/asks/notify.ts";
import { channelMaterialsOf, type LineCover } from "../../../kernel/channels/material-points.ts";
import { doubted, HEARD, settled, waiting, type Waiting } from "../../../kernel/identity/capture/checks.ts";
import { isTeam, nothingOn } from "../../../kernel/identity/capture/filters.ts";
import { givenUp, holdKey, judgeAnswers, LABEL, outdated } from "../../../kernel/identity/capture/judge.ts";
import { allowed, judgeOf, judges } from "../../../kernel/identity/capture/judge-model.ts";
import { LeftOut, SCOPES } from "../../../kernel/identity/capture/rules.ts";
import { answers, holdsNow, MaterialHeld, saveHolds, wentWell } from "../../../kernel/identity/capture/screen.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { hostAccount, personalSpaceOwner } from "../../../kernel/identity/space-jobs.ts";
import { changeRange } from "../../shared/range.ts";
import { chooseScope, keepPrivate } from "../intake/capture-scope.ts";
import { deleteSource, getSource, sourceText, upsertSource, type Source } from "../store.ts";
import { forgetVersions } from "../versions.ts";
import { bringIn } from "./intake.ts";
import { byRule, judgeWaiting } from "./judged.ts";
import { withoutQuote, writeLine } from "./lines.ts";
import { labelled, passage } from "./passage.ts";
import { labelsOf } from "../../../kernel/identity/capture/labels.ts";
import { catchUp, catchUpAll, copyOf, fileSource, lineId, look } from "./share.ts";

/**
 * Looking again: what came while a plugin, or the model that judges people's own sentences, did not answer, once it does
 * (docs/v2/context/capture-privacy.md 3.4, 5.3), and what is here already, when someone asks for it after changing the
 * settings; never by itself.
 */

/** What became of one source: `lost`: something of it stays covered, though nothing says so any more, since the original cannot be read again. */
type Again = "same" | "changed" | "removed" | "lost";
const LEFT_OUT = "［这条没有收下］";

/** `lines`: of a chat, only these messages. */
export async function again(app: App, id: string, messages?: ReadonlySet<string>): Promise<Again> {
  const s = await getSource(app, id);
  if (s.deletedAt) return "same";
  if (await copyOf(app, id)) { await catchUp(app, id, true); return changes(s, await getSource(app, id)).result; }
  const lost = messages ? false : await original(app, s);
  const fresh = await getSource(app, id), userId = await personalSpaceOwner(app, fresh.spaceId);
  if (fresh.kind === "chat") await lookAgain(app, fresh, userId, messages);
  else {
    const { labels: _, meant, ...meta } = fresh.meta;
    try {
      const { covered, ...rest } = meta;
      const said = rest.scopeBy ? { ...rest, captureScope: undefined, scopeBy: undefined } : rest;
      await bringIn(app, { spaceId: fresh.spaceId, kind: fresh.kind, uri: fresh.uri, title: fresh.title, mime: fresh.mime, text: await sourceText(app, id), meta: { ...said, ...(covered ? { covered } : {}) } }, { userId: userId ?? String(fresh.meta.capturedBy ?? (await hostAccount(app)).userId), again: true });
    } catch (e) {
      if (!(e instanceof LeftOut)) throw e;
      await deleteSource(app, id);
      return "removed";
    }
    if (typeof meant === "string") await asMeant(app, id, userId!, meant);
  }
  for (const c of await all<{ id: string }>(app.db, "select source_id id from source_routes where copy_of = ?", id)) await catchUp(app, c.id, true);
  const { result, forget } = changes(s, await getSource(app, id));
  if (forget) await forgetVersions(app, id);
  return lost ? "lost" : result;
}

/** A change of labels alone is reported too. Keep the old texts unless something else changed. */
function changes(before: Source, after: Source): { result: "same" | "changed"; forget: boolean } {
  const { labels: oldLabels, ...was } = before.meta;
  const { labels, ...current } = after.meta;
  const forget = before.hash !== after.hash || !sameJson(was, current);
  return { result: forget || !sameJson(oldLabels, labels) ? "changed" : "same", forget };
}

/** Kept 仅私下 because they did not want to wait: once looked at, it goes where they meant it to. */
async function asMeant(app: App, id: string, userId: string, meant: string) {
  if ((await getSource(app, id)).meta.captureScope === "private") return;
  await chooseScope(app, userId, id, null);
  await changeRange(app, userId, "source", id, "mine");
  if (meant !== personalSpaceId(userId)) await fileSource(app, id, meant, "插件看过以后，放到原来要放的空间");
}

/** What is covered here without an original of it anywhere: read again from its platform, to be covered anew or not at all. True when some of it is gone. */
async function original(app: App, s: Source): Promise<boolean> {
  const channel = channelMaterialsOf(s.uri) ?? (s.meta.documentId ? channelMaterialsOf("lark:") : undefined), userId = await personalSpaceOwner(app, s.spaceId) ?? (typeof s.meta.capturedBy === "string" ? s.meta.capturedBy : null);
  if (s.kind === "chat") {
    const ids = await channel?.covered(app, s.id) ?? [];
    if (!ids.length || !channel) return false;
    const { gone } = await channel.reread(app, { userId: await personalSpaceOwner(app, s.spaceId), spaceId: s.spaceId, kind: "chat", target: s.uri.replace(/^[a-z]+:|[@/].*$/g, ""), messages: ids, unheard: false, asThem: true });
    return gone.length > 0;
  }
  if (!s.meta.covered) return false;
  if (!channel) return true;
  return (await channel.reread(app, { userId, spaceId: s.spaceId, kind: s.kind, target: s.uri, messages: [], unheard: false, asThem: false })).gone.length > 0;
}

/** A chat, line by line, as its messages would come in now. */
async function lookAgain(app: App, s: Source, userId: string | null, messages?: ReadonlySet<string>) {
  const at = passage(app, s, { moment: "collect", userId, spaceId: s.spaceId, team: await isTeam(app, s.spaceId) })!;
  const { found, lines } = await look(app, s, at, messages && ((_, line) => messages.has(/\(([\w-]+)\)$/.exec(line)?.[1] ?? "")));
  const text = await sourceText(app, s.id), all_ = text.split("\n"), covers: LineCover[] = [];
  for (const [i, l] of lines!) {
    const f = found.get(lineId(i, l)), body = f?.keep === "skip" || (at.team && f?.scope && f.scope !== "shared") ? LEFT_OUT : f?.text ?? l.body;
    if (body === l.body) continue;
    all_[i] = writeLine(l, body, "");
    covers.push({ line: i + 1, text: withoutQuote(body) });
  }
  const scopes = [...found.values()].flatMap((f) => f.scope ?? []), scope = userId && !at.team && (!s.meta.captureScope || s.meta.scopeBy) ? SCOPES.find((x) => scopes.includes(x)) : undefined;
  const { captureScope, scopeBy, ...rest } = s.meta, own = scope ? { captureScope: scope, scopeBy: "plugin" } : messages || !scopeBy ? { ...(captureScope ? { captureScope } : {}), ...(scopeBy ? { scopeBy } : {}) } : {};
  const meta = labelled({ ...rest, ...own }, found.values(), messages ? labelsOf(s.meta) : []);
  await tx(app.db, async () => {
    const r = await upsertSource(app, { spaceId: s.spaceId, kind: "chat", uri: s.uri, title: s.title, mime: s.mime, text: all_.join("\n"), previousText: text, meta });
    if (r.status === "unchanged") await run(app.db, "update sources set meta = ? where id = ?", JSON.stringify(meta), s.id);
    if (covers.length) await channelMaterialsOf(s.uri)?.mirror(app, s.id, s.id, covers, covers.map((c) => c.line));
  });
  if (scope === "private") await keepPrivate(app, userId!, s.id);
}

// ---- asked for ------------------------------------------------------------------------

/** `waits`: the plugin that does not answer; it goes on when that is back. */
export type Redo = { by: string; space: string | null; source: string | null; total: number; done: number; changed: number; removed: number; failed: number; lost: { id: string; title: string }[]; waits?: string; after: string; startedAt: string; finishedAt?: string };
const REDO = "material_redo";
export const redoState = async (app: App): Promise<Redo | null> => json<Redo | null>((await one<{ value: string }>(app.db, "select value from kv where key = ?", REDO))?.value, null);
const running = new WeakSet<App>();
/** What is looked at again, after this one: everything from outside in a space, or one source with, for a chat, all its months. */
async function next(app: App, r: Redo): Promise<{ id: string; title: string } | undefined> {
  const [id, address] = await which(app, r);
  return one<{ id: string; title: string }>(app.db, `select id, title from sources where kind in ('chat', 'doc', 'web', 'note', 'image', 'event', 'meeting') and deleted_at is null and meta not like '%"directoryRoot":"%'
    and space_id = ? and (? = '' or id = ? or uri = ? or uri like ?) and id > ? order by id limit 1`, r.space!, id, id, address, `${address}@%`, r.after);
}
async function count(app: App, r: Redo): Promise<number> {
  const [id, address] = await which(app, r);
  return (await one<{ n: number }>(app.db, `select count(*) n from sources where kind in ('chat', 'doc', 'web', 'note', 'image', 'event', 'meeting') and deleted_at is null and meta not like '%"directoryRoot":"%'
    and space_id = ? and (? = '' or id = ? or uri = ? or uri like ?)`, r.space!, id, id, address, `${address}@%`))!.n;
}
async function which(app: App, r: Redo): Promise<[string, string]> {
  if (!r.source) return ["", ""];
  const s = await getSource(app, r.source);
  return [s.id, s.kind === "chat" ? s.uri.replace(/@.*$/, "") : s.uri];
}

/** A chat is all its months. */
export async function startRedo(app: App, by: string, scope: { space?: string; source?: string }): Promise<Redo> {
  const last = await redoState(app);
  if (last && !last.finishedAt) throw new HttpError(409, "上一次重新处理还没做完");
  const s = scope.source ? await getSource(app, scope.source) : null, space = s?.spaceId ?? scope.space!;
  const state: Redo = { by, space, source: s?.id ?? null, total: 0, done: 0, changed: 0, removed: 0, failed: 0, lost: [], after: "", startedAt: now() };
  state.total = await count(app, state);
  await setKv(app.db, REDO, JSON.stringify(state));
  await audit(app, by, "capture.redo", s ? `src:${s.id}` : `space:${space}`, { total: state.total });
  await dbStart(() => goOn(app));
  return state;
}
/** From where it got to, a source at a time, with room between them; also after a restart. */
export async function goOn(app: App) {
  if (running.has(app)) return;
  running.add(app);
  try {
    for (;;) {
      const r = await redoState(app);
      if (!r || r.finishedAt) return;
      const s = await next(app, r);
      if (!s) { delete r.waits; r.finishedAt = now(); await setKv(app.db, REDO, JSON.stringify(r)); return; }
      try {
        const what = await again(app, s.id);
        if (what === "changed") r.changed++;
        else if (what === "removed") r.removed++;
        else if (what === "lost" && r.lost.length < 200) r.lost.push(s);
      } catch (e) {
        if (e instanceof MaterialHeld) { r.waits = e.label; await setKv(app.db, REDO, JSON.stringify(r)); return; }
        r.failed++;
        console.warn(`[omem] 重新处理材料 ${s.id} 失败：${(e as Error).message}`);
      }
      delete r.waits;
      r.done++;
      r.after = s.id;
      await setKv(app.db, REDO, JSON.stringify(r));
      await new Promise((ok) => setImmediate(ok));
    }
  } finally { running.delete(app); }
}

// ---- once it answers ------------------------------------------------------------------

const TELL_AFTER_MS = 30 * 60_000;
/** Every ten minutes (kernel/runs/scheduler.ts): what waited is looked at, or whoever waits is told. */
export async function recover(app: App, at = Date.now()) {
  // What a model could not tell is asked of another one, or by another sentence, once there is one.
  const rows = [...await waiting(app), ...await seqFilter(await doubted(app), async (r) => byRule(r) && await seqSome(r.checks, (c) => outdated(app, r.userId!, c)))];
  if (await nothingOn(app) && !rows.length && !(await holdsNow(app)).size) return;
  const back = new Map<string, boolean>(), needs = new Map(await seqMap(rows, async (r) => [r, await waitsFor(app, r)]));
  for (const key of new Set([...(await holdsNow(app)).keys(), ...[...needs.values()].flat()])) back.set(key, await answersNow(app, key));
  // A message the bot heard is taken after an hour as if the sentence were not there: read again, that is what comes of it.
  const ready = await seqFilter(rows, (r) => seqEvery(needs.get(r)!, async (key) => back.get(key) || (r.kind === HEARD && isJudge(key) && await givenUp(app, key, at))));
  for (const group of together(ready)) {
    try { await takeUp(app, group); }
    catch (e) { if (!(e instanceof MaterialHeld)) console.warn(`[omem] 插件恢复后补处理失败：${(e as Error).message}`); }
  }
  await catchUpAll(app, true);
  await goOn(app);
  await tellHolds(app, at);
}
const isJudge = (key: string) => key.startsWith("judge:");
/** Which plugins, and which model: the one that judges for its person now, whoever did not answer then. */
const waitsFor = async (app: App, r: Waiting) => [...new Set(await seqMap([...r.checks.filter((c) => !c.rule && (c.result === "held" || c.result === "later")).map((c) => c.by), ...(byRule(r) ? ["judge:"] : [])], async (by) => (isJudge(by) && r.userId ? holdKey(await judgeOf(app, r.userId)) : by)))];
async function answersNow(app: App, key: string): Promise<boolean> {
  if (!isJudge(key)) return answers(app, key);
  const j = [...await judges(app), ...await allowed(app)].find((x) => holdKey(x) === key);
  // No longer to be chosen: nobody asks it any more.
  return j ? judgeAnswers(app, j) : (await wentWell(app, key), true);
}
/** The messages of one chat at once. */
function together(rows: Waiting[]): Waiting[][] {
  const out = new Map<string, Waiting[]>();
  for (const r of rows) { const key = JSON.stringify([r.userId, r.channel, r.kind, r.target, r.result, byRule(r)]); (out.get(key) ?? out.set(key, []).get(key)!).push(r); }
  return [...out.values()];
}

async function takeUp(app: App, rows: Waiting[]) {
  const [r] = rows, spaceId = r.checks.find((c) => c.space)?.space ?? (r.userId ? personalSpaceId(r.userId) : "");
  const channel = channelMaterialsOf(`${r.channel}:`);
  const lost = async (n: number, why: string) => { if (n) await (r.userId ? notify : notifyHost)(app, { title: `「${r.name}」有 ${r.kind === "chat" || r.kind === HEARD ? `${n} 条消息` : "一份内容"}没有采集`, body: `${why}，恢复后去飞书重读，已经读不到了。`, urgency: "silent", userId: r.userId ?? (await hostAccount(app)).userId }); };
  if (byRule(r)) await lost(await judgeWaiting(app, rows), `${LABEL}没有响应的时候先没采集的`);
  if (byRule(r) && (r.result !== "later" || !r.checks.some((c) => !c.rule && c.result === "later"))) return;
  if (r.result === "held") {
    // What a poll reads is read again by the poll, whose cursor stayed; what someone brought in by hand was theirs to try again.
    const again_ = r.kind === HEARD || (r.channel === "lark" && (r.kind === "doc" || r.kind === "meeting"));
    const gone = again_ && channel ? (await channel.reread(app, { userId: r.userId, spaceId, kind: r.kind === HEARD ? "chat" : r.kind, target: r.target, messages: r.kind === HEARD ? rows.map((x) => x.messageId!) : [], unheard: r.kind === HEARD, asThem: false })).gone : [];
    for (const x of rows) await settled(app, x);
    if (r.kind === HEARD) await lost(gone.length, `${r.checks.some((c) => isJudge(c.by)) ? LABEL : "处理插件"}没有响应的时候收到的`);
    return;
  }
  const uri = r.kind === "chat" ? `${r.channel}:${r.target}` : r.target;
  const ids = r.kind === "chat" ? new Set(rows.map((x) => x.messageId!)) : undefined;
  for (const s of await all<{ id: string }>(app.db, `select s.id from sources s join spaces p on p.id = s.space_id where s.deleted_at is null and (s.uri = ? or (? = 1 and s.uri like ?)) and (p.owner_id = ? or (? = '' and s.space_id = ?) or s.space_id = ?)
    and not exists (select 1 from source_routes c where c.source_id = s.id and c.copy_of is not null)`, uri, Number(r.kind === "chat"), `${uri}@%`, r.userId ?? "", r.userId ?? "", spaceId, spaceId)) await again(app, s.id, ids);
  for (const x of rows) await settled(app, x);
}

async function tellHolds(app: App, at: number) {
  let told = false;
  for (const [key, h] of await holdsNow(app)) {
    if (h.told || !h.waits || at - Date.parse(h.since) < TELL_AFTER_MS) continue;
    h.told = told = true;
    const since = new Date(h.since).toLocaleString("zh-CN", { timeZone: app.config.timezone, hour12: false });
    const text = isJudge(key) ? { title: `${LABEL}没有响应，有内容停着没采集`, body: `从 ${since} 起：${h.error}。\n要它判断的内容先不采集，也不往前读。满一小时还没好，就当没有这条规则先保存，标上“还没判过”，不给团队看；恢复后补判，按规则不该采集的会删掉。`, urgency: "normal" as const }
      : { title: `处理插件“${h.label}”没有响应，有内容停着没采集`, body: `从 ${since} 起：${h.error}。\n要经它处理的内容先不采集，也不往前读，它恢复后自动补上。`, urgency: "normal" as const };
    const host = (await hostAccount(app)).userId;
    await notifyHost(app, { ...text, link: isJudge(key) ? "#/account?section=mine" : "#/settings?tab=plugins" });
    for (const userId of h.users) if (userId !== host) await notify(app, { ...text, link: "#/account?section=mine", userId });
  }
  if (told) await saveHolds(app);
}
