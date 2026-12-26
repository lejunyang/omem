import { seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { saveConfig } from "../../../core/config.ts";
import { findSpace } from "../../../core/spaces.ts";
import { findUser } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { materialFilterPatch, materialFilterSetting, materialWords } from "../../../kernel/config/materials.ts";
import { q, who } from "../../../kernel/http/request.ts";
import { checkCounts, checksOf } from "../../../kernel/identity/capture/checks.ts";
import { choiceOf, chooseFilter, declared, defaultOnError, materialFilters } from "../../../kernel/identity/capture/filters.ts";
import { filterTimes, holdsNow } from "../../../kernel/identity/capture/screen.ts";
import { judges } from "../../../kernel/identity/capture/judge-model.ts";
import { audit, requirePerm } from "../../../kernel/identity/permissions.ts";
import { personalSpaceOwner } from "../../../kernel/identity/space-jobs.ts";
import { listPlugins } from "../../../kernel/modules/plugins/registry.ts";
import { GUARD_CHECKS, guardCheck } from "../../../kernel/config/guard.ts";
import { scoreText } from "../guard.ts";
import { getSource } from "../store.ts";
import { redoState, startRedo } from "./redo.ts";

/** Which plugins look at material: the owner's settings, everyone's own, and looking again (docs/v2/context/capture-privacy.md 第 5 节). */
export function registerMaterialFilterRoutes(server: FastifyInstance, app: App) {
  const keyOf = (req: { params: unknown }) => (req.params as { key: string }).key;
  const pluginName = (key: string) => listPlugins().find((p) => p.manifest.id === key.split(":")[0])?.manifest.name ?? key.split(":")[0];
  /** Those running, and those turned on that are not. */
  const every = () => [...new Set([...materialFilters.keys(), ...Object.keys(app.config.materials.filters)])].sort((a, b) => place(a) - place(b) || a.localeCompare(b));
  const place = (key: string) => { const i = app.config.materials.order.indexOf(key); return i < 0 ? 9999 : i; };

  // What people's own sentences can be judged by, and where that sends their material; the choice is `materials.judge`.
  server.get("/api/materials/judges", async () => ({ judges: (await judges(app)).map(({ pick, ...j }) => ({ ...j, ...(pick ? { provider: pick.provider, model: pick.model } : {}) })) }));
  // 访客和外来内容检查（guard.ts）：能用哪些模型、本机的装没装，和拿一段话试一试。
  server.get("/api/guard", async () => ({ judges: (await judges(app, "injection-guard")).map(({ pick, ...j }) => ({ ...j, ...(pick ? { provider: pick.provider, model: pick.model } : {}) })), installed: !!app.config.guard.modelDir, defaults: GUARD_CHECKS }));
  server.post("/api/guard/try", async (req) => {
    const b = q(z.object({ of: z.enum(["guest", "material"]), text: z.string().trim().min(1).max(20_000), checks: z.array(guardCheck).min(1).max(8) }), req.body);
    try {
      return { scores: await scoreText(app, b.of, b.text, b.checks) };
    } catch (e) {
      throw new HttpError(502, (e as Error).message);
    }
  });
  server.get("/api/materials/filters", async () => {
    const counts = await checkCounts(app), holds = await holdsNow(app);
    return { secrets: counts.secret ?? 0, filters: every().map((key) => {
      const found = materialFilters.get(key)?.def, set = app.config.materials.filters[key], d = found ?? set!, t = filterTimes.get(key), hold = holds.get(key);
      return {
        key, plugin: pluginName(key), label: found?.label ?? set?.label ?? key, says: materialWords(d), running: !!found, redacts: d.can.includes("redact") || d.can.includes("text"),
        setting: { on: set?.on ?? "off", spaces: set?.spaces ?? [], force: set?.force ?? false, onError: set?.onError ?? defaultOnError(d), before: set?.before ?? !d.moments.includes("share") },
        // How much it found something in, never in whose or what.
        count: counts[key] ?? 0, ...(t ? { averageMs: Math.round(t.ms / t.batches) } : {}),
        ...(hold ? { hold: { since: hold.since, error: hold.error, waits: hold.waits } } : {}),
      };
    }) };
  });
  async function saveMaterials(materials: App["config"]["materials"]) {
    const next = { ...app.config, materials };
    await saveConfig(next, app.home);
    Object.assign(app.config, next);
  }
  server.put("/api/materials/filters/:key", async (req) => {
    const b = q(materialFilterPatch, req.body);
    for (const space of b.spaces ?? []) if (!await findSpace(app, space)) throw new HttpError(400, `没有空间 ${space}`);
    // Another request may have changed this filter while we checked the spaces.
    const key = keyOf(req), found = materialFilters.get(key), old = app.config.materials.filters[key];
    if (!found && !old) throw new HttpError(404, "没有这个插件，或它还没有运行");
    if (!found && b.on && b.on !== "off") throw new HttpError(409, "插件没有在运行，先在插件页看看它是不是要重新信任");
    // What it declares now is kept with it: what the owner saw when he turned it on, and what waits when it cannot be loaded.
    const next = materialFilterSetting.parse({ ...old, ...(found ? { ...declared(found.def), label: found.def.label } : {}), ...b });
    await saveMaterials({ ...app.config.materials, filters: { ...app.config.materials.filters, [key]: next } });
    await audit(app, who(req), "materials.filter", key, { from: old ?? null, to: next });
    return { ok: true };
  });
  server.put("/api/materials/order", async (req) => {
    const { keys } = q(z.object({ keys: z.array(z.string()).max(200) }), req.body);
    await saveMaterials({ ...app.config.materials, order: keys });
    return { ok: true };
  });

  // Everyone their own: what looks at their material and who turned that on, theirs to add to and, unless forced, to turn off.
  server.get("/api/my/material-filters", async (req) => {
    const user = who(req);
    return { filters: await seqFlatMap(every(), async (key) => {
      const found = materialFilters.get(key)?.def, set = app.config.materials.filters[key], mine = await choiceOf(app, user, key), d = found ?? set!;
      const owner = set && set.on !== "off" ? { spaces: set.on === "spaces" ? await seqMap(set.spaces, async (id) => (await findSpace(app, id))?.name ?? id) : null, force: set.force } : null;
      if (!found && !owner && !mine) return [];
      return [{ key, plugin: pluginName(key), label: found?.label ?? set?.label ?? key, says: materialWords(d), running: !!found, redacts: d.can.includes("redact") || d.can.includes("text"),
        owner, mine: mine ? { on: mine.on, before: mine.before ?? false } : null, on: mine?.on === false && !owner?.force ? false : !!(mine?.on || owner) }];
    }) };
  });
  server.put("/api/my/material-filters/:key", async (req) => {
    await chooseFilter(app, who(req), keyOf(req), q(z.object({ on: z.boolean(), before: z.boolean().optional() }).nullable(), req.body));
    return { ok: true };
  });
  server.get("/api/my/material-checks", async (req) => {
    const o = q(z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.string().max(40).optional() }), req.query);
    return { rows: await checksOf(app, who(req), o) };
  });

  // What is here already, looked at with the settings as they are now. One at a time; everyone sees their own or one of a space they manage.
  const mayRedo = async (user: string, space: string) => { if (await personalSpaceOwner(app, space) !== user) await requirePerm(app, user, "space.manage", space); };
  server.post("/api/materials/redo", async (req) => {
    const b = q(z.object({ space: z.string().optional(), source: z.string().optional() }).refine((v) => !!v.space !== !!v.source, "给 space 或 source 其中一个"), req.body), user = who(req);
    const space = b.source ? (await getSource(app, b.source)).spaceId : b.space!;
    if (!await findSpace(app, space)) throw new HttpError(404, `没有空间 ${space}`);
    await mayRedo(user, space);
    return startRedo(app, user, b);
  });
  server.get("/api/materials/redo", async (req) => {
    const state = await redoState(app), user = who(req);
    if (!state) return { redo: null };
    try { await mayRedo(user, state.space!); } catch { return { redo: null, busy: !state.finishedAt }; }
    return { redo: { ...state, byName: (await findUser(app, state.by))?.name ?? "", spaceName: (await findSpace(app, state.space!))?.name ?? state.space } };
  });
}
