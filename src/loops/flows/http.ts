import { gateSettingsForFlow, saveGateChecks, gateChecksSchema } from "./plugins/gates.ts";
import { flowSignals, stageRunners, stageGates } from "../../kernel/modules/plugins/hooks/process-hooks.ts";
import { spacesWithCapability } from "../../kernel/identity/capabilities.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { itemScope, requireItem } from "../../context/items/access.ts";
import { hasRunner, runnerApproved, flowVisibleIn, listFlows, parseFlow, parseFlowForSave, unavailableFlowReferences, summarizeStage, removeFlow, saveFlow, describeStage, describeFlow, budgetSchema } from "./definitions.ts";
import { proposeFlow, flowView, flowStageCards, followStudyNow, ownerAction, recordStage, signStageTest, startFlow, startRound, stopFlow, updateStageBudget, type OwnerAction } from "./engine.ts";
import { itemStages } from "./store.ts";
import { displayName, holdsStage, personLabel } from "./people.ts";
import { settleChange } from "./follow/index.ts";
import { all } from "../../core/db.ts";
import { gateGrants, revokeGate } from "./gates.ts";

type CurrentStage = { item_id: string; title: string; space_id: string; user_id: string; due_at: string | null; flow_id: string; flow_name: string; round: number; stage_id: string; name: string; state: string; by: string | null; waiting_on: string | null; since: string; assignee: string | null };
/** Shared selection for lists and the board: owner/blocked, doing, then the next pending/stale stage. */
function currentStages(app: App, scope: { ids?: string[]; spaceIds?: string[]; sharedSpaces?: string[]; userId?: string }) {
  return all<CurrentStage>(app.db, `
    select * from (select f.item_id, i.title, i.space_id, coalesce(i.user_id,'owner') user_id, i.due_at,
      f.flow_id, json_extract(f.definition,'$.name') flow_name, f.round,
      s.stage_id, json_extract(d.value, '$.name') name, s.state, s."by", s.waiting_on, s.since, s.assignee,
      row_number() over (partition by f.item_id order by case
        when s.state in ('gated','blocked') or s.waiting_on='owner' or s.state='doing' and s."by"='owner' or s.assignee is not null then 0
        when s.state='doing' then 1 else 2 end, cast(d.key as integer)) position
    from item_flows f join items i on i.id=f.item_id join item_stages s on s.item_id=f.item_id
    join json_each(f.definition, '$.stages') d on json_extract(d.value, '$.id')=s.stage_id
    where f.ended_at is null
      ${scope.ids ? "and f.item_id in (select value from json_each(?))" : ""}
      ${scope.userId ? "and (i.user_id = ? or i.space_id in (select value from json_each(?)))" : ""}
      ${scope.spaceIds ? "and i.space_id in (select value from json_each(?))" : ""}
      and s.state in ('gated','doing','blocked','stale','pending')
    ) where position=1 order by since,item_id`, ...(scope.ids ? [JSON.stringify(scope.ids)] : []), ...(scope.userId ? [scope.userId, JSON.stringify(scope.sharedSpaces ?? [])] : []), ...(scope.spaceIds ? [JSON.stringify(scope.spaceIds)] : []));
}
/** A stage a named person other than the item's owner holds: it waits on them (loops/flows/people.ts). */
const heldByOther = (r: CurrentStage) => !!r.assignee && r.waiting_on !== "owner";
const waitsForOwner = (r: CurrentStage) => r.state === "gated" && !heldByOther(r) || r.state === "doing" && r.by === "owner" || r.waiting_on === "owner";
/** One bounded query for the already permission-filtered item list; never loads flow bodies. */
export function itemFlowSummaries(app: App, ids: string[]) {
  const result = new Map<string, { stage: string; name: string; waiting: boolean }>();
  if (!ids.length) return result;
  for (const r of currentStages(app, { ids })) result.set(r.item_id, { stage: r.stage_id, name: r.name, waiting: waitsForOwner(r) });
  return result;
}
export function flowBoard(app: App, userId: string, only?: "mine" | "blocked") {
  const scope = itemScope(app, userId);
  const flowSpaces = spacesWithCapability(app, userId, "flows.view");
  return currentStages(app, { ...scope, spaceIds: scope.spaceIds?.filter(id => !flowSpaces || flowSpaces.includes(id)) }).filter((r) => only === "mine" ? r.user_id === userId && waitsForOwner(r) || heldByOther(r) && r.assignee === userId : only === "blocked" ? r.state === "blocked" : true).map((r) => ({
    itemId: r.item_id, title: r.title, spaceId: r.space_id, flowId: r.flow_id, flowName: r.flow_name, round: r.round,
    stage: { id: r.stage_id, name: r.name, state: r.state },
    // `person`: a named person holds it (`waitingOn` is their name); `you` when that is whoever is looking.
    // Someone else's own turn on their item reads as theirs too (“等 小林”), not as the reader's.
    waiting: waitsForOwner(r) ? r.user_id === userId ? "owner" as const : "person" as const : heldByOther(r) ? r.assignee === userId ? "you" as const : "person" as const : r.state === "blocked" ? "blocked" as const : null,
    ...(heldByOther(r) ? { waitingOn: r.waiting_on } : waitsForOwner(r) && r.user_id !== userId ? { waitingOn: displayName(app, r.user_id) } : {}),
    since: r.since, stale: Date.now() - Date.parse(r.since) > app.config.flows.staleDays * 86400000, dueAt: r.due_at,
  }));
}

/** The engine's question kind is needed to distinguish an entry gate from completion approval. */
function view(app: App, id: string, userId: string, payload = flowView(app, id)) {
  const rows = itemStages(app, id);
  const cards = flowStageCards(app, id, userId);
  return { ...payload, stages: payload.stages.map((s) => ({ ...s, question: rows.find((r) => r.id === s.id)?.control.question ?? null, card: cards.get(s.id) })) };
}

function body<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input);
  if (!r.success) throw new HttpError(400, `参数不对：${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`);
  return r.data;
}
export function registerFlowRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const itemId = (req: FastifyRequest, write: boolean) =>
    requireItem(app, (req.params as { id: string }).id, who(req), write ? "flow" : "read").id;
  // drafts: definitions the assistant wrote up (save_flow) still waiting for the owner's 启用 / 不用.
  server.get("/api/flows", async (req) => {
    const userId = who(req);
    const scope = spacesWithCapability(app, userId, "flows.view");
    const allowed = scope && new Set(scope);
    const flows = listFlows(app).filter(f => flowVisibleIn(f.definition, allowed));
    const drafts = all<{ id: string; context: string; created_at: string; conversation_id: string | null }>(
      app.db, "select id, context, created_at, conversation_id from asks where status = 'pending' and user_id = ? and json_extract(context, '$.handler') = 'flow-save' order by created_at desc limit 20", userId,
    ).flatMap((a) => {
      try {
        const raw = String((JSON.parse(a.context) as { raw?: unknown }).raw ?? "");
        const f = parseFlow(raw, false);
        if (!flowVisibleIn(f, allowed)) return [];
        return [{ askId: a.id, conversationId: a.conversation_id, createdAt: a.created_at, id: f.id, name: f.name, description: f.description ?? "", stages: f.stages.length, replaces: flows.some((x) => x.id === f.id) }];
      } catch {
        return [];
      }
    });
    const available = (entries: typeof flowSignals | typeof stageRunners) => Array.from(entries as ReadonlyMap<string, { spaces: readonly string[]; def: { name: string; describe: string; params?: Record<string, unknown> } }>).filter(([, e]) => !scope || !e.spaces.length || e.spaces.some(s => scope.includes(s))).map(([id, { def }]) => ({ id, name: def.name, describe: def.describe, params: def.params }));
    return { signals: available(flowSignals), runners: available(stageRunners), gates: [...stageGates].filter(([, e]) => !scope || !e.spaces.length || e.spaces.some(s => scope.includes(s))).map(([id,{def}]) => ({id,name:def.name,describe:def.describe,applies:def.applies})), flows: flows.map((f) => ({ ...f, stageSummaries: f.definition?.stages.map(s => summarizeStage(s, f.definition!.stages)) ?? [], ...gateSettingsForFlow(app, f.id), grants: gateGrants(app, f.id, userId) })), drafts };
  });
  server.get("/api/flows/board", async (req) => {
    const { only } = body(z.object({ only: z.enum(["mine", "blocked"]).optional() }), req.query);
    return flowBoard(app, who(req), only);
  });
  server.put("/api/flows/:id/checks", async req => {
    const id = (req.params as { id: string }).id;
    return saveGateChecks(app, id, body(gateChecksSchema, req.body));
  });
  server.delete("/api/flows/:id/gates/:stage", async (req) => {
    const { id, stage } = req.params as { id: string; stage: string };
    revokeGate(app, id, stage, who(req));
    return { ok: true };
  });
  server.post("/api/flows/validate", async (req) => {
    const raw = body(z.object({ yaml: z.string().max(60000) }), req.body).yaml;
    try {
      const f = parseFlowForSave(app, raw);
      return { ok: true, unavailableReferences: unavailableFlowReferences(f), unavailableChecks: gateSettingsForFlow(app, f.id).unavailableChecks, id: f.id, name: f.name, description: f.description, repeat: f.repeat ?? null, repeatDescription: describeFlow(f), stages: f.stages.map((s) => ({ id: s.id, name: s.name, ...describeStage(s, personLabel(app, true)), needs: s.needs })) };
    } catch (e) { return { ok: false, problem: (e as Error).message }; }
  });
  server.put("/api/flows/:id", async (req) => {
    const raw = typeof req.body === "string" ? req.body : body(z.object({ yaml: z.string().max(60000) }), req.body).yaml;
    const f = parseFlowForSave(app, raw);
    if (f.id !== (req.params as { id: string }).id) throw new HttpError(400, "路径 id 必须与流程定义 id 相同");
    if (hasRunner(f) && !runnerApproved(app, f)) return { askId: proposeFlow(app, raw, { actor: "owner", userId: who(req) }).id };
    return saveFlow(app, raw, "owner");
  });
  server.delete("/api/flows/:id", async (req) => { removeFlow(app, (req.params as { id: string }).id, "owner"); return { ok: true }; });
  server.get("/api/items/:id/flow", async (req) => view(app, itemId(req, false), who(req)));
  server.post("/api/items/:id/flow", async (req) => { const id = itemId(req, true); return view(app, id, who(req), await startFlow(app, id, body(z.object({ flow: z.string() }), req.body).flow, { actor: "owner", userId: who(req) })); });
  server.delete("/api/items/:id/flow", async (req) => { const id = itemId(req, true); return view(app, id, who(req), await stopFlow(app, id, who(req))); });
  server.post("/api/items/:id/flow/round", async (req) => {
    const id = itemId(req, true);
    const note = body(z.object({ note: z.string().max(4000).optional() }), req.body ?? {}).note ?? "";
    return view(app, id, who(req), await startRound(app, id, { actor: "owner", userId: who(req) }, new Date(), note));
  });
  // The owner hands a running study to a long-task follow-up (docs/v2/loops/supervisor.md).
  server.post("/api/items/:id/flow/follow", async (req) => { const id = itemId(req, true); return view(app, id, who(req), await followStudyNow(app, id, who(req))); });
  // The owner settles one change the follow-up found: fold it in, make it its own item, or leave it.
  server.post("/api/items/:id/flow/changes/:change", async (req) => {
    const id = itemId(req, true), b = body(z.object({ choice: z.enum(["merge", "split", "dismiss"]) }), req.body);
    await settleChange(app, id, (req.params as { change: string }).change, b.choice, who(req));
    return view(app, id, who(req));
  });
  server.post("/api/items/:id/flow/stages/:stage/budget", async (req) => {
    const id = itemId(req, true), { stage } = req.params as { stage: string };
    const ai = z.union([z.string().trim().min(1).max(200), z.object({ profile: z.string().trim().min(1).max(200), model: z.string().trim().min(1).max(200).optional(), effort: z.string().trim().min(1).max(100).optional() }).strict()]);
    const patch = body(z.object({ budget: budgetSchema.optional(), escalate: z.object({ max: z.number().int().min(0).max(100) }).strict().optional(), ai: ai.nullable().optional() }).strict(), req.body);
    return view(app, id, who(req), await updateStageBudget(app, id, stage, patch, who(req)));
  });
  // The person a stage is handed to may answer it with only read access to the item; the engine checks what is theirs.
  const stageItem = (req: FastifyRequest, record = false) => {
    const { id, stage } = req.params as { id: string; stage: string };
    return { id: itemId(req, !holdsStage(app, id, stage, who(req), record)), stage };
  };
  server.post("/api/items/:id/flow/stages/:stage/record", async (req) => {
    const { id, stage } = stageItem(req, true);
    const b = body(z.object({ note: z.string().trim().min(1).max(4000), refs: z.array(z.string()).max(100).optional() }), req.body);
    return view(app, id, who(req), await recordStage(app, id, stage, b.note, b.refs, who(req)));
  });
  server.post("/api/items/:id/flow/stages/:stage/tests/:test", async (req) => {
    const id = itemId(req, true), { stage, test } = req.params as { stage: string; test: string };
    const b = body(z.object({ verdict: z.enum(["ok", "wrong"]).nullable(), note: z.string().max(4000).optional() }), req.body);
    return view(app, id, who(req), await signStageTest(app, id, stage, test, b.verdict, b.note, who(req)));
  });
  for (const action of ["confirm", "hold", "skip", "done", "reopen"] as OwnerAction[]) server.post(`/api/items/:id/flow/stages/:stage/${action}`, async (req) => {
    const { id, stage } = ["confirm", "hold", "done"].includes(action) ? stageItem(req) : { id: itemId(req, true), stage: (req.params as { stage: string }).stage };
    const b = body(z.object({ note: z.string().max(4000).optional() }), req.body ?? {});
    return view(app, id, who(req), await ownerAction(app, id, stage, action, b.note, who(req)));
  });
}
