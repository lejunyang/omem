import type { App } from "../../../core/app.ts";
import { saveConfig } from "../../../core/config.ts";
import { all, one } from "../../../core/db.ts";
import { findUser, updateUser } from "../../../core/users.ts";
import { HttpError, json } from "../../../core/util.ts";
import type { MaterialBatch, MaterialFilter, MaterialKind, MaterialMoment, MaterialVerdict } from "../../../../packages/plugin-sdk/material.ts";
import type { MaterialDeclaration, MaterialFilterSetting } from "../../config/materials.ts";
import { audit } from "../permissions.ts";

/**
 * Which plugins look at which material (docs/v2/context/capture-privacy.md 5.2, 5.3): the owner turns one on for
 * everything here or for what goes into some spaces (`config.materials.filters`), anyone adds one for what is their
 * own. Everything asked here is in memory: with nothing turned on, capture pays for a look at two empty objects.
 */
export type RegisteredFilter = { plugin: string; def: Omit<MaterialFilter, "check">; check(app: App, batch: MaterialBatch, signal: AbortSignal): Promise<MaterialVerdict[]> };
/** By `<plugin>:<id>`; filled when a plugin's code loads (modules/plugins/catalog/materials.ts). */
export const materialFilters = new Map<string, RegisteredFilter>();

/** `on: false`: turned off for theirs, though the owner turned it on for everyone. */
export type MaterialChoice = MaterialDeclaration & { on: boolean; before?: boolean };
declare module "../../../core/users.ts" {
  interface UserSettings { materialFilters?: Record<string, MaterialChoice> }
}
type Choices = Record<string, MaterialChoice>;
const choices = new WeakMap<App, Map<string, Choices>>();
/** Read once for everyone when the first batch comes, then kept up by `chooseFilter`, the one place that writes them. */
async function choicesOf(app: App): Promise<Map<string, Choices>> {
  let known = choices.get(app);
  if (!known) {
    const read = new Map((await all<{ id: string; settings: string }>(app.db, "select id, settings from users where settings like '%\"materialFilters\"%'"))
      .map((u) => [u.id, json<{ materialFilters?: Choices }>(u.settings, {}).materialFilters ?? {}]));
    known = choices.get(app);
    if (!known) choices.set(app, known = read);
  }
  return known;
}

/** What someone wants done with their own material by one plugin; null: as the owner has it. */
export async function chooseFilter(app: App, userId: string, key: string, choice: { on: boolean; before?: boolean } | null) {
  const found = materialFilters.get(key), set = app.config.materials.filters[key];
  if (choice && !found) throw new HttpError(404, "没有这个插件，或它还没有运行");
  if (choice && !choice.on && set?.force && set.on !== "off") throw new HttpError(403, "这个插件由实例的主人设成了必须经过，你不能关掉");
  const { [key]: _, ...rest } = (await findUser(app, userId))?.settings.materialFilters ?? {};
  const next: Choices = choice ? { ...rest, [key]: { ...declared(found!.def), on: choice.on, ...(choice.before === undefined ? {} : { before: choice.before }) } } : rest;
  await updateUser(app, userId, { settings: { materialFilters: next } });
  (await choicesOf(app)).set(userId, next);
  await audit(app, userId, "capture.filter", key, { to: choice });
}
export const choiceOf = async (app: App, userId: string, key: string): Promise<MaterialChoice | undefined> => (await choicesOf(app)).get(userId)?.[key];

export const declared = ({ kinds, moments, can }: MaterialDeclaration): MaterialDeclaration => ({ kinds, moments, can });
/** Labels alone can be put on later; anything else waits, or what should have been covered is readable meanwhile. */
export const defaultOnError = (d: MaterialDeclaration & { onError?: "hold" | "pass" }) => d.onError ?? (d.can.every((c) => c === "tags") ? "pass" : "hold");
/** Without a moment of its own for sharing, covering only makes sense before it is stored. */
const defaultBefore = (d: MaterialDeclaration) => !d.moments.includes("share");

/** Where a piece of material is and where it goes. `userId`: whose it is, null for what only a team's space has. */
export type Passage = { moment: MaterialMoment; userId: string | null; spaceId: string; team: boolean; kind: MaterialKind; from: string };
export type ActiveFilter = {
  key: string; label: string; can: MaterialDeclaration["can"]; force: boolean; onError: "hold" | "pass"; before: boolean;
  /** What this look is called for the plugin: one that only looks when material is shared also does when it goes into a team's space right away. */
  moment: MaterialMoment;
};

/** The plugins that look at this, in order. Those turned on whose code is not running now are among them. */
export async function filtersFor(app: App, at: Passage): Promise<ActiveFilter[]> {
  const { filters, order } = app.config.materials;
  const own = at.userId === null ? undefined : (await choicesOf(app)).get(at.userId);
  const keys = new Set([...Object.keys(filters), ...Object.keys(own ?? {})]);
  if (!keys.size) return [];
  const out: ActiveFilter[] = [];
  for (const key of keys) {
    const set: MaterialFilterSetting | undefined = filters[key], mine = own?.[key], found = materialFilters.get(key)?.def;
    if (app.config.plugins.disabled.includes(key.split(":")[0])) continue;
    const owner = !!set && (set.on === "all" || (set.on === "spaces" && set.spaces.includes(at.spaceId)));
    if (!(mine?.on || owner) || (mine?.on === false && !(owner && set.force))) continue;
    const d = found ?? set ?? mine!;
    if (!d.kinds.includes(at.kind)) continue;
    const moment = at.moment === "collect" && d.moments.includes("collect") ? "collect" as const : (at.moment === "share" || at.team) && d.moments.includes("share") ? "share" as const : null;
    if (!moment) continue;
    out.push({ key, label: found?.label ?? set?.label ?? key, can: d.can, force: !!set?.force && owner, onError: set?.onError ?? defaultOnError(d),
      before: mine?.before ?? set?.before ?? defaultBefore(d), moment });
  }
  const place = (key: string) => { const i = order.indexOf(key); return i < 0 ? order.length : i; };
  return out.sort((a, b) => place(a.key) - place(b.key) || a.key.localeCompare(b.key));
}

export const isTeam = async (app: App, spaceId: string) => !!await one(app.db, "select 1 from spaces where id = ? and kind <> 'personal'", spaceId);

/** Nothing here changes, leaves out or waits for anything: new material is only labelled. In memory. */
export async function nothingOn(app: App): Promise<boolean> {
  const { filters, secrets } = app.config.materials;
  for (const key in filters) if (filters[key].on !== "off") return false;
  if (secrets.rules.some((r) => r.do !== "none")) return false;
  for (const mine of (await choicesOf(app)).values()) for (const key in mine) if (mine[key].on) return false;
  return true;
}

/** The plugin is gone for good (modules/plugins/http.ts): nobody waits for it. */
export async function forgetFilters(app: App, plugin: string) {
  const own = (key: string) => key.startsWith(`${plugin}:`), without = <T>(all: Record<string, T>) => Object.fromEntries(Object.entries(all).filter(([key]) => !own(key)));
  const { materials } = app.config;
  if (Object.keys(materials.filters).some(own)) {
    const next = { ...app.config, materials: { ...materials, filters: without(materials.filters), order: materials.order.filter((key) => !own(key)) } };
    await saveConfig(next, app.home);
    Object.assign(app.config, next);
  }
  for (const [userId, mine] of await choicesOf(app)) {
    if (!Object.keys(mine).some(own)) continue;
    await updateUser(app, userId, { settings: { materialFilters: without(mine) } });
    (await choicesOf(app)).set(userId, without(mine));
  }
}
