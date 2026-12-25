import type { App } from "../../../core/app.ts";
import { one, run, setKv, tx } from "../../../core/db.ts";
import { HttpError, json } from "../../../core/util.ts";
import type { MaterialBatch, MaterialSpan, MaterialVerdict } from "../../../../packages/plugin-sdk/material.ts";
import { PluginExited } from "../../modules/plugins/services/exited.ts";
import { filtersFor, materialFilters, type ActiveFilter, type Passage } from "./filters.ts";
import { noteChecks, type Check } from "./checks.ts";
import { findSecrets, secretHandling } from "./secrets.ts";
import type { CaptureScope } from "./rules.ts";

/**
 * The one check material from outside passes on its way in, and again on its way to a team's space
 * (docs/v2/context/capture-privacy.md 第 5 节): passwords and keys are labelled, then each plugin turned on for it
 * looks, in order, at what the one before left. Nothing is stored here but what was done (checks.ts); the callers are
 * context/sources/filter/intake.ts for single materials and a channel's own code for its messages.
 */
export type Piece = {
  id: string; text: string; sender?: string; at?: string;
  /** What its person (or a rule of theirs) already said of it: a plugin does not change that, unless it is made to. */
  said?: { collect?: boolean; scope?: CaptureScope | null };
  /** Only looked at for its text (what a message quotes): not put on record. */
  quiet?: true;
};
export type Material = Passage & { title: string; url?: string; /** As it is put on record. */ about: { channel: string; kind: string; target: string } };
/** `text`: what is kept instead of what came. */
export type Screened = { text?: string; hits: number; tags: string[]; keep?: "skip" | "store"; scope?: CaptureScope; why?: string; secret?: true };

/** A plugin that has to look at it first does not answer: nothing was kept, and whoever reads it comes back for it. */
export class MaterialHeld extends HttpError {
  readonly filter: string;
  readonly label: string;
  constructor(filter: string, label: string, why = `处理插件“${label}”没有响应，这一份先不收`) { super(503, why); this.filter = filter; this.label = label; }
}

const BATCH_MS = 5000, PIECES = 100, CHARS = 200_000;
export const covered = (label: string) => `［已隐去：${label}］`;
/** `spans` in order. */
export function cover(text: string, spans: readonly MaterialSpan[]): string {
  let out = "", at = 0;
  for (const s of spans) { out += text.slice(at, s.start) + covered(s.label); at = s.end; }
  return out + text.slice(at);
}
const STRICT: CaptureScope[] = ["private", "mine", "shared"];
const stricter = (...scopes: (CaptureScope | null | undefined)[]) => STRICT.find((s) => scopes.includes(s));
const SCOPE = { private: "private", mine: "mine", team: "shared" } as const;

/** Of what would be kept, only what something was found in. Waits for nothing; plugins are `screen`'s. */
export function secretsIn(app: App, m: Material, pieces: Piece[]): Map<string, Screened> {
  const out = new Map<string, Screened>();
  const { except } = app.config.materials.secrets;
  if (except.sources.some((s) => [m.about.target, m.url].some((a) => a && (a.startsWith(s) || s.startsWith(a))))) return out;
  const { do: how, before } = secretHandling(app.config, m);
  const masks = how === "mask" && (m.team || before);
  for (const p of pieces) {
    const found = findSecrets(p.text, except);
    if (!found.length) continue;
    out.set(p.id, { hits: masks ? found.length : 0, tags: [...new Set(found.map((s) => s.tag))], secret: true, ...(masks ? { text: cover(p.text, found) } : {}) });
  }
  return out;
}

export async function screen(app: App, m: Material, pieces: Piece[]): Promise<Map<string, Screened>> {
  const out = secretsIn(app, m, pieces);
  const did = new Map<string, Check[]>();
  const note = (id: string, c: Omit<Check, "moment" | "space">) => { (did.get(id) ?? did.set(id, []).get(id)!).push({ moment: m.moment, space: m.spaceId, ...c }); };
  for (const [id, s] of out) note(id, { by: "secret", label: "账号密码", result: s.text === undefined ? "tag" : "mask", tags: s.tags, ...(s.hits ? { hits: s.hits } : {}) });
  const record = async () => {
    const kept = pieces.filter((p) => did.has(p.id) && !p.quiet);
    if (kept.length) await tx(app.db, async () => { for (const p of kept) await noteChecks(app, { userId: m.userId, ...m.about, name: m.title, ...(m.kind === "chat" ? { messageId: p.id } : {}) }, did.get(p.id)!); });
  };
  for (const f of await filtersFor(app, m)) {
    const left = pieces.filter((p) => out.get(p.id)?.keep !== "skip").map((p) => ({ ...p, text: out.get(p.id)?.text ?? p.text }));
    if (!left.length) break;
    let answers: MaterialVerdict[];
    try {
      answers = await askAll(app, f, m, left);
      await wentWell(app, f.key);
    } catch (e) {
      await wentWrong(app, f, m.userId, e as Error);
      const held = f.onError === "hold";
      for (const p of pieces) note(p.id, { by: f.key, label: f.label, result: held ? "held" : "later" });
      if (!held) continue;
      await record();
      throw new MaterialHeld(f.key, f.label);
    }
    const said = new Map(left.map((p) => [p.id, p]));
    for (const v of answers) {
      const p = said.get(v.id)!, was = out.get(v.id), next: Screened = { hits: 0, tags: [], ...was };
      const mine = { by: f.key, label: f.label, ...(v.reason ? { reason: v.reason } : {}) };
      const result = applied(f, m, p, v, next);
      if (!result) continue;
      out.set(v.id, next);
      note(v.id, { ...mine, result, ...(result === "mask" ? { hits: v.redact!.length } : {}), ...(v.tags?.length ? { tags: v.tags } : {}) });
      if (result === "skip" || result === "store") next.why = v.reason ?? `插件“${f.label}”`;
    }
  }
  await record();
  return out;
}

/** What one plugin's answer comes to, put into `next`: the result that says most, null when it changed nothing. */
function applied(f: ActiveFilter, m: Passage, p: Piece, v: MaterialVerdict, next: Screened): Check["result"] | null {
  let result: Check["result"] | null = null;
  if (v.tags?.some((t) => !next.tags.includes(t))) { next.tags = [...new Set([...next.tags, ...v.tags])]; result = "tag"; }
  if (v.keep && (f.force || !p.said?.collect) && next.keep !== "skip") result = next.keep = v.keep;
  if (result === "skip") return result;
  // Their own copy keeps the original, unless whoever turned it on wants none kept.
  if (m.team || f.before) {
    if (v.redact?.length) { next.text = cover(p.text, v.redact); next.hits += v.redact.length; result = "mask"; }
    if (v.text !== undefined && v.text !== p.text) { next.text = v.text; result = "rewrite"; }
  }
  const scope = v.scope && SCOPE[v.scope];
  const to = !scope ? undefined : f.force ? stricter(scope, next.scope, p.said?.scope) : p.said?.scope ? undefined : next.scope ?? scope;
  if (to && to !== next.scope) result = next.scope = to;
  return result;
}

/** In batches; a plugin whose process is gone gets one new start. */
async function askAll(app: App, f: ActiveFilter, m: Material, pieces: Piece[]): Promise<MaterialVerdict[]> {
  const out: MaterialVerdict[] = [];
  for (let i = 0; i < pieces.length;) {
    const items: MaterialBatch["items"] = [];
    for (let chars = 0; i < pieces.length && items.length < PIECES && (!items.length || chars + pieces[i].text.length <= CHARS); i++) {
      const { id, text, sender, at } = pieces[i];
      items.push({ id, text, ...(sender ? { sender } : {}), ...(at ? { at } : {}) });
      chars += text.length;
    }
    const batch: MaterialBatch = { moment: f.moment, kind: m.kind, from: m.from, team: m.team, title: m.title, ...(m.url ? { url: m.url } : {}), items };
    const began = Date.now();
    out.push(...await askOnce(app, f.key, batch));
    took(f.key, Date.now() - began);
  }
  return out;
}
async function askOnce(app: App, key: string, batch: MaterialBatch): Promise<MaterialVerdict[]> {
  for (let again = false; ; again = true) {
    const found = materialFilters.get(key);
    try {
      if (!found) throw new Error("插件没有在运行：没有加载成功，或代码变了还没重新信任");
      return await found.check(app, batch, AbortSignal.timeout(BATCH_MS));
    } catch (e) {
      if (again || !(e instanceof PluginExited)) throw e;
      await (await import("../../modules/plugins/services/restart.ts")).restartPlugin(app, found!.plugin);
    }
  }
}
/** Whether it answers again, asked with nothing to look at. */
export async function answers(app: App, key: string): Promise<boolean> {
  try { await askOnce(app, key, { moment: "collect", kind: "note", from: "text", team: false, title: "", items: [] }); }
  catch { return false; }
  await wentWell(app, key);
  return true;
}

// ---- how they are doing --------------------------------------------------------------

/** Since the last start: how many batches and how long they took, for the settings page. */
export const filterTimes = new Map<string, { batches: number; ms: number }>();
function took(key: string, ms: number) {
  const t = filterTimes.get(key) ?? { batches: 0, ms: 0 };
  filterTimes.set(key, { batches: t.batches + 1, ms: t.ms + ms });
}

/** One that does not answer, since when, and who waits for it: over a restart too, for telling them after a while (`told`). */
export type Hold = { since: string; label: string; error: string; waits: boolean; users: string[]; told?: boolean };
const HOLDS = "material_holds";
const holds = new WeakMap<App, Map<string, Hold>>();
export async function holdsNow(app: App): Promise<Map<string, Hold>> {
  if (holds.has(app)) return holds.get(app)!;
  const read = new Map(Object.entries(json<Record<string, Hold>>((await one<{ value: string }>(app.db, "select value from kv where key = ?", HOLDS))?.value, {})));
  if (!holds.has(app)) holds.set(app, read);
  return holds.get(app)!;
}
export async function saveHolds(app: App) {
  const now = await holdsNow(app);
  if (now.size) await setKv(app.db, HOLDS, JSON.stringify(Object.fromEntries(now)));
  else await run(app.db, "delete from kv where key = ?", HOLDS);
}
export async function wentWell(app: App, key: string) { if ((await holdsNow(app)).delete(key)) await saveHolds(app); }
export async function wentWrong(app: App, f: Pick<ActiveFilter, "key" | "label" | "onError">, userId: string | null, e: Error) {
  const now = await holdsNow(app), last = now.get(f.key), users = [...new Set([...(last?.users ?? []), ...(userId ? [userId] : [])])];
  const error = e.name === "TimeoutError" ? `${BATCH_MS / 1000} 秒内没有结果` : e.message.slice(0, 300);
  if (last && last.error === error && last.users.length === users.length) return;
  now.set(f.key, { since: new Date().toISOString(), ...last, label: f.label, error, waits: f.onError === "hold", users });
  await saveHolds(app);
  console.warn(`[omem] ${f.key} 没有结果，要它看的内容${f.onError === "hold" ? "先不收" : "先收下"}：${error}`);
}
