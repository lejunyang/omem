import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { q, who } from "../../../kernel/http/request.ts";
import { planKinds, planLines } from "../plan/change.ts";
import type { PlanPlace } from "../plan/layers.ts";
import { ownPlace, type PlanCaller, planEdit, planSave, planTarget, readSearchPlan, revertSearchPlan, writeSearchPlan } from "../plan/manage.ts";
import { DEFAULT_ROUTES, type Route, ROUTES } from "../plan/plan.ts";
import { DEPTH, startTrial, type Trial, trialOf } from "../plan/trial.ts";

/** 检索方式：设置里改全局的，空间设置里改这个空间的。能定这一处的人才进得来（`ownPlace`）。 */
export function registerSearchPlanRoutes(server: FastifyInstance, app: App) {
  const path = "/api/search/plan";
  const caller = (userId: string): PlanCaller => ({ app, userId, spaces: null });
  async function view(place: PlanPlace) {
    const plan = await readSearchPlan(app, place);
    const ids = [...new Set(plan.history.flatMap(v => v.state === "reverted" && v.reverted_by ? [v.by_user, v.reverted_by] : [v.by_user]))];
    const people = ids.length ? await all<{ id: string; name: string }>(app.db, `select id, name from users where id in (${ids.map(() => "?").join(",")})`, ...ids) : [];
    return {
      ...plan, lines: planLines(plan.patch), people: Object.fromEntries(people.map(p => [p.id, p.name])), kinds: planKinds(),
      routes: (Object.keys(ROUTES) as Route[]).map(name => ({ name, label: ROUTES[name], usual: DEFAULT_ROUTES[name] })),
      /** 都没写时重排读几条，null 是重排没打开。 */
      rerank: app.config.rerank.enabled ? app.config.rerank.top : null,
    };
  }
  const progress = ({ place: _, patch: _patch, ...t }: Trial) => ({ ...t, depth: DEPTH });
  server.get(path, async req => view(await ownPlace(caller(who(req)), q(planTarget, req.query).space)));
  server.put(path, async req => {
    const me = who(req), { space, reason = "", ...change } = q(planSave, req.body), place = await ownPlace(caller(me), space);
    await writeSearchPlan(app, place, change, reason, "user", me);
    return view(place);
  });
  server.post(path + "/revert", async req => {
    const me = who(req), { space, reason = "" } = q(planSave.pick({ space: true, reason: true }), req.body), place = await ownPlace(caller(me), space);
    await revertSearchPlan(app, place, reason, me);
    return view(place);
  });
  server.post(path + "/try", async req => {
    const me = who(req), { space, ...change } = q(planEdit, req.body);
    return progress(await startTrial(caller(me), await ownPlace(caller(me), space), change));
  });
  server.get(path + "/try/:id", async req => progress(trialOf(app, who(req), q(z.object({ id: z.string() }), req.params).id).trial));
}
