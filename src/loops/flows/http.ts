import { maybe, seqFilter, seqFlatMap, seqMap } from "../../core/seq.ts";
import { gateSettingsForFlow, saveGateChecks, gateChecksSchema } from "./plugins/gates.ts";
import { flowSignals, stageRunners, stageGates } from "../../kernel/modules/plugins/hooks/process-hooks.ts";
import { spacesWithCapability } from "../../kernel/identity/capabilities.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { itemScope, requireItem } from "../../context/items/access.ts";
import { flowVisibleIn, flowSpaces, listFlows, parseFlow, parseFlowForSave, readFlow, unavailableFlowReferences, summarizeStage, removeFlow, describeStage, describeFlow, budgetSchema, type FlowDefinition } from "./definitions.ts";
import { flowView, flowStageCards, followStudyNow, ownerAction, recordStage, signStageTest, startFlow, startRound, stopFlow, updateStageBudget, type OwnerAction } from "./engine.ts";
import { itemFlow, itemStages } from "./store.ts";
import { getItem } from "../../context/items/store.ts";
import { isOwner } from "../../kernel/identity/permissions.ts";
import { flowEditor, flowRefused, requireFlowEdit, requireFlowKeeper } from "./team/access.ts";
import { agreements, takeBack } from "./team/consent.ts";
import { copyFlow, flowSource, submitFlow } from "./team/copy.ts";
import { stageTimes } from "./team/habits.ts";
import { teamHints, teamTiers } from "./team/hints.ts";
import { stepSchema } from "./team/step-schema.ts";
import { carriers, changeStep, stepRefused, stepRights } from "./team/steps.ts";
import { displayName, holdsStage, personLabel } from "./people.ts";
import { settleChange } from "./follow/index.ts";
import { all } from "../../core/db.ts";
import { gateGrants, revokeGate } from "./gates.ts";

type CurrentStage = { item_id: string; title: string; space_id: string; user_id: string; due_at: string | null; flow_id: string; flow_name: string; round: number; stage_id: string; name: string; state: string; by: string | null; waiting_on: string | null; since: string; assignee: string | null };
/** Shared selection for lists and the board: owner/blocked, doing, then the next pending/stale stage. */
async function currentStages(app: App, scope: { ids?: string[]; spaceIds?: string[]; sharedSpaces?: string[]; userId?: string }) {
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
export async function itemFlowSummaries(app: App, ids: string[]) {
  const result = new Map<string, { stage: string; name: string; waiting: boolean }>();
  if (!ids.length) return result;
  for (const r of await currentStages(app, { ids })) result.set(r.item_id, { stage: r.stage_id, name: r.name, waiting: waitsForOwner(r) });
  return result;
}
export async function flowBoard(app: App, userId: string, only?: "mine" | "blocked") {
  const scope = await itemScope(app, userId);
  const flowSpaces = await spacesWithCapability(app, userId, "flows.view");
  return seqMap((await currentStages(app, { ...scope, spaceIds: scope.spaceIds?.filter(id => !flowSpaces || flowSpaces.includes(id)) })).filter((r) => only === "mine" ? r.user_id === userId && waitsForOwner(r) || heldByOther(r) && r.assignee === userId : only === "blocked" ? r.state === "blocked" : true), async (r) => ({
    itemId: r.item_id, title: r.title, spaceId: r.space_id, flowId: r.flow_id, flowName: r.flow_name, round: r.round,
    stage: { id: r.stage_id, name: r.name, state: r.state },
    // `person`: a named person holds it (`waitingOn` is their name); `you` when that is whoever is looking.
    // Someone else's own turn on their item reads as theirs too (“等 小林”), not as the reader's.
    waiting: waitsForOwner(r) ? r.user_id === userId ? "owner" as const : "person" as const : heldByOther(r) ? r.assignee === userId ? "you" as const : "person" as const : r.state === "blocked" ? "blocked" as const : null,
    ...(heldByOther(r) ? { waitingOn: r.waiting_on } : waitsForOwner(r) && r.user_id !== userId ? { waitingOn: await displayName(app, r.user_id) } : {}),
    since: r.since, stale: Date.now() - Date.parse(r.since) > app.config.flows.staleDays * 86400000, dueAt: r.due_at,
  }));
}

/** The engine's question kind is needed to distinguish an entry gate from completion approval. */
async function view(app: App, id: string, userId: string, payloadGiven?: Awaited<ReturnType<typeof flowView>>) {
  const payload = payloadGiven === undefined ? await flowView(app, id) : payloadGiven;
  const rows = await itemStages(app, id);
  const item = await getItem(app, id), cards = await flowStageCards(app, id, userId), flow = await itemFlow(app, id), rights = await stepRights(app, item, userId);
  // “你” in it is the item's owner: anyone else reads the name.
  const owner = item.userId === userId ? null : await displayName(app, item.userId);
  // Which of the steps this reader may change now: the same rule the change itself goes by (team/steps.ts).
  const may = (op: "remove" | "by" | "gate", stage: string) => !!flow && !flow.endedAt && !payload.flow?.study
    && !stepRefused(rights, op, flow.definition.stages.find((d) => d.id === stage), rows.find((r) => r.id === stage));
  const reviewCard = (stage: string) => {
    const row = rows.find(r => r.id === stage);
    const review = row?.control.acceptance;
    if (!review || !row?.askId || flow?.endedAt) return;
    if (review.status === "assign" && item.userId === userId || review.status === "review" && review.reviewer === userId) return row.askId;
  };
  return { ...payload, owner, addStep: !!flow && !flow.endedAt && !payload.flow?.study && !stepRefused(rights, "add"),
    stages: payload.stages.map((s) => ({ ...s, reviewCard: reviewCard(s.id), ...(owner && s.carrier.kind === "owner" ? { carrier: { ...s.carrier, label: owner } } : {}), question: rows.find((r) => r.id === s.id)?.control.question ?? null, card: cards.get(s.id), may: { remove: may("remove", s.id), by: may("by", s.id), gate: may("gate", s.id) } })) };
}

function body<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input);
  if (!r.success) throw new HttpError(400, `参数不对：${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`);
  return r.data;
}
export function registerFlowRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  const itemId = async (req: FastifyRequest, write: boolean) =>
    (await requireItem(app, (req.params as { id: string }).id, who(req), write ? "flow" : "read")).id;
  // drafts: definitions the assistant wrote up (save_flow) still waiting for the owner's 启用 / 不用.
  const visibleTo = async (userId: string) => { const scope = await spacesWithCapability(app, userId, "flows.view"); return scope && new Set(scope); };
  server.get("/api/flows", async (req) => {
    const userId = who(req);
    const { item } = body(z.object({ item: z.string().optional() }), req.query);
    const allowed = await visibleTo(userId), scope = allowed && [...allowed], mayEdit = await flowEditor(app, userId);
    // `item`: the ones that can be started on it. A flow of another space cannot, whoever asks.
    const at = item && (await requireItem(app, item, who(req), "read")).spaceId;
    const flows = await seqFilter(listFlows(app), async f => await flowVisibleIn(app, f.definition, allowed) && (!at || !f.definition?.space || (await flowSpaces(app, f.definition))!.has(at)));
    // Theirs to answer, and the ones they submitted that wait for the owner (a plugin's job in them).
    const drafts = await seqFlatMap(await all<{ id: string; context: string; created_at: string; conversation_id: string | null; user_id: string }>(
      app.db, "select id, context, created_at, conversation_id, user_id from asks where status = 'pending' and (user_id = ? or json_extract(context, '$.by') = ?) and json_extract(context, '$.handler') = 'flow-save' order by created_at desc limit 20", userId, userId,
    ), async (a) => {
      try {
        const raw = String((JSON.parse(a.context) as { raw?: unknown }).raw ?? "");
        const f = parseFlow(raw, false);
        if (!await flowVisibleIn(app, f, allowed)) return [];
        return [{ askId: a.id, yours: a.user_id === userId, conversationId: a.conversation_id, createdAt: a.created_at, id: f.id, name: f.name, description: f.description ?? "", stages: f.stages.length, replaces: flows.some((x) => x.id === f.id) }];
      } catch {
        return [];
      }
    });
    const available = (entries: typeof flowSignals | typeof stageRunners) => Array.from(entries as ReadonlyMap<string, { spaces: readonly string[]; def: { name: string; describe: string; params?: Record<string, unknown> } }>).filter(([, e]) => !scope || !e.spaces.length || e.spaces.some(s => scope.includes(s))).map(([id, { def }]) => ({ id, name: def.name, describe: def.describe, params: def.params }));
    return { signals: available(flowSignals), runners: available(stageRunners), gates: [...stageGates].filter(([, e]) => !scope || !e.spaces.length || e.spaces.some(s => scope.includes(s))).map(([id,{def}]) => ({id,name:def.name,describe:def.describe,applies:def.applies})), flows: await seqMap(flows, async (f) => ({ ...f, canEdit: mayEdit(f.definition), hints: f.definition ? await teamHints(app, f.definition) : [], stageSummaries: await maybe(f.definition?.stages, (xs) => seqMap(xs, s => summarizeStage(s, f.definition!.stages))) ?? [], ...await gateSettingsForFlow(app, f.id), grants: await gateGrants(app, f.id, userId) })), drafts };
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
    await revokeGate(app, id, stage, who(req));
    return { ok: true };
  });
  /** A definition in words, for the definitions page. In a team's flow the item's owner is whoever's item it is, not the reader. */
  const reading = async (f: FlowDefinition, userId: string) => {
    const tiers = await teamTiers(app, f), label = personLabel(app, await isOwner(app, userId), f.space);
    return { ok: true, unavailableReferences: unavailableFlowReferences(f), unavailableChecks: (await gateSettingsForFlow(app, f.id)).unavailableChecks, id: f.id, name: f.name, description: f.description, repeat: f.repeat ?? null, repeatDescription: describeFlow(f), space: f.space ?? null, section: f.section ?? null, hints: await teamHints(app, f), levels: [...tiers].map(([id, label]) => ({ id, label })),
      stages: await seqMap(f.stages, async (s) => ({ id: s.id, name: s.name, ...await describeStage(s, label, f.space ? "事项主人" : undefined), needs: s.needs, ...(s.tiers ? { tiers: s.tiers.map((t) => tiers.get(t) ?? t) } : {}) })) };
  };
  // Read by whoever sees the flow, also when they may not change any.
  server.get("/api/flows/:id/reading", async (req) => reading(await readFlow(app, (req.params as { id: string }).id, await visibleTo(who(req))), who(req)));
  server.post("/api/flows/validate", async (req) => {
    await requireFlowKeeper(app, who(req));
    const raw = body(z.object({ yaml: z.string().max(60000) }), req.body).yaml, userId = who(req);
    try {
      const f = await parseFlowForSave(app, raw, userId);
      // `refused`: it reads well, but is not theirs to save.
      return { ...await reading(f, userId), refused: await flowRefused(app, userId, f.id, f) };
    } catch (e) { return { ok: false, problem: (e as Error).message }; }
  });
  server.put("/api/flows/:id", async (req) => {
    const raw = typeof req.body === "string" ? req.body : body(z.object({ yaml: z.string().max(60000) }), req.body).yaml;
    await requireFlowKeeper(app, who(req));
    return submitFlow(app, (req.params as { id: string }).id, raw, who(req));
  });
  server.delete("/api/flows/:id", async (req) => {
    const { id } = req.params as { id: string };
    await requireFlowEdit(app, who(req), id);
    await removeFlow(app, id, who(req));
    return { ok: true };
  });
  server.post("/api/flows/:id/copy", async (req) => {
    await requireFlowKeeper(app, who(req));
    const to = body(z.object({ space: z.string().min(1), id: z.string().min(1), name: z.string().trim().min(1).max(200) }).strict(), req.body);
    return copyFlow(app, (req.params as { id: string }).id, to, who(req), await visibleTo(who(req)));
  });
  server.get("/api/flows/:id/source", async (req) => ({ source: await flowSource(app, (req.params as { id: string }).id, await visibleTo(who(req))) }));
  // How long each stage has really taken, and where it got stuck: counted from the reviews kept when flows end.
  server.get("/api/flows/:id/times", async (req) => stageTimes(app, await readFlow(app, (req.params as { id: string }).id, await visibleTo(who(req)))));
  server.get("/api/flows/agreed", async (req) => agreements(app, who(req)));
  server.delete("/api/flows/agreed/:flow", async (req) => { await takeBack(app, who(req), (req.params as { flow: string }).flow); return agreements(app, who(req)); });
  server.get("/api/items/:id/flow/receipt", async req => {
    const { receiptPlan, receiptQuery } = await import("./requests/receipts.ts");
    return receiptPlan(app, who(req), await itemId(req, false), body(receiptQuery, req.query).stage);
  });
  server.put("/api/items/:id/flow/receipt", async req => {
    const { chooseReceipt, receiptChoice } = await import("./requests/receipts.ts");
    return chooseReceipt(app, who(req), await itemId(req, false), body(receiptChoice, req.body));
  });
  server.get("/api/items/:id/flow/reviewers", async req => {
    const { reviewers, reviewerQuery } = await import("./requests/reviewers.ts");
    const q = body(reviewerQuery.pick({ stage: true }).extend({ history: z.literal("1").optional() }), req.query);
    return reviewers({ app, readers: [who(req)], spaces: null }, { item: await itemId(req, false), stage: q.stage, history: !!q.history });
  });
  server.get("/api/items/:id/flow", async (req) => view(app, await itemId(req, false), who(req)));
  server.post("/api/items/:id/flow", async (req) => { const id = await itemId(req, true); return view(app, id, who(req), await startFlow(app, id, body(z.object({ flow: z.string() }), req.body).flow, { actor: "owner", userId: who(req) })); });
  server.delete("/api/items/:id/flow", async (req) => { const id = await itemId(req, true); return view(app, id, who(req), await stopFlow(app, id, who(req))); });
  server.post("/api/items/:id/flow/round", async (req) => {
    const id = await itemId(req, true);
    const note = body(z.object({ note: z.string().max(4000).optional() }), req.body ?? {}).note ?? "";
    return view(app, id, who(req), await startRound(app, id, { actor: "owner", userId: who(req) }, new Date(), note));
  });
  // The owner hands a running study to a long-task follow-up (docs/v2/loops/supervisor.md).
  server.post("/api/items/:id/flow/follow", async (req) => { const id = await itemId(req, true); return view(app, id, who(req), await followStudyNow(app, id, who(req))); });
  // The owner settles one change the follow-up found: fold it in, make it its own item, or leave it.
  server.post("/api/items/:id/flow/changes/:change", async (req) => {
    const id = await itemId(req, true), b = body(z.object({ choice: z.enum(["merge", "split", "dismiss"]) }), req.body);
    await settleChange(app, id, (req.params as { change: string }).change, b.choice, who(req));
    return view(app, id, who(req));
  });
  server.post("/api/items/:id/flow/stages/:stage/budget", async (req) => {
    const id = await itemId(req, true), { stage } = req.params as { stage: string };
    const ai = z.union([z.string().trim().min(1).max(200), z.object({ profile: z.string().trim().min(1).max(200), model: z.string().trim().min(1).max(200).optional(), effort: z.string().trim().min(1).max(100).optional() }).strict()]);
    const patch = body(z.object({ budget: budgetSchema.optional(), escalate: z.object({ max: z.number().int().min(0).max(100) }).strict().optional(), ai: ai.nullable().optional() }).strict(), req.body);
    return view(app, id, who(req), await updateStageBudget(app, id, stage, patch, who(req)));
  });
  // One step of this item's own copy: its owner's, or a `fixed` one its space's managers may take out (team/steps.ts).
  server.get("/api/items/:id/flow/carriers", async (req) => carriers(app, await getItem(app, await itemId(req, false)), who(req)));
  server.post("/api/items/:id/flow/steps", async (req) => {
    const id = await itemId(req, false);
    return view(app, id, who(req), await changeStep(app, id, body(stepSchema, req.body), who(req)));
  });
  // The person a stage is handed to may answer it with only read access to the item; the engine checks what is theirs.
  const stageItem = async (req: FastifyRequest, record = false) => {
    const { id, stage } = req.params as { id: string; stage: string };
    return { id: await itemId(req, !await holdsStage(app, id, stage, who(req), record)), stage };
  };
  server.post("/api/items/:id/flow/stages/:stage/record", async (req) => {
    const { id, stage } = await stageItem(req, true);
    const b = body(z.object({ note: z.string().trim().min(1).max(4000), refs: z.array(z.string()).max(100).optional() }), req.body);
    return view(app, id, who(req), await recordStage(app, id, stage, b.note, b.refs, who(req)));
  });
  server.post("/api/items/:id/flow/stages/:stage/tests/:test", async (req) => {
    const id = await itemId(req, true), { stage, test } = req.params as { stage: string; test: string };
    const b = body(z.object({ verdict: z.enum(["ok", "wrong"]).nullable(), note: z.string().max(4000).optional() }), req.body);
    return view(app, id, who(req), await signStageTest(app, id, stage, test, b.verdict, b.note, who(req)));
  });
  for (const action of ["confirm", "hold", "skip", "done", "reopen"] as OwnerAction[]) server.post(`/api/items/:id/flow/stages/:stage/${action}`, async (req) => {
    const { id, stage } = ["confirm", "hold", "done"].includes(action) ? await stageItem(req) : { id: await itemId(req, true), stage: (req.params as { stage: string }).stage };
    const b = body(z.object({ note: z.string().max(4000).optional() }), req.body ?? {});
    return view(app, id, who(req), await ownerAction(app, id, stage, action, b.note, who(req)));
  });
}
