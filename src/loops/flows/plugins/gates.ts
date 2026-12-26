import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { normalizeLookupId } from "../../../kernel/base/id-query.ts";
import { HttpError, untilAbort } from "../../../core/util.ts";
import { createAsk, cancelAsk } from "../../../kernel/asks/asks.ts";
import { getItem } from "../../../context/items/store.ts";
import { findPlugin } from "../../../kernel/modules/plugins/registry.ts";
import { pluginSpaces } from "../../../kernel/modules/plugins/catalog/spaces.ts";
import { stageGates } from "../../../kernel/modules/plugins/hooks/process-hooks.ts";
import { readableSourceIds } from "../../../kernel/identity/visibility.ts";
import { aliasTargets } from "../../../context/sources/links/duplicates.ts";
import { resolveSourceUris, type SourceUriLookup } from "../../../context/sources/store.ts";
import type { FlowEvidence } from "../../../../packages/plugin-sdk/server.ts";
import { decisionMakers } from "../../../kernel/identity/decisions.ts";
import { audit, can } from "../../../kernel/identity/permissions.ts";
import { readFlow } from "../definitions.ts";
import { evidenceSchema } from "./signals.ts";
import { changeStage, getStage, itemFlow, type FlowActor, type StageRow, type StageState } from "../store.ts";
import { flowEvidenceLinks, stageCard, stageCardText } from "../stages/card.ts";

export const gateChecksSchema = z.array(z.object({
  id: z.string().regex(/^[a-z][a-z0-9]*:[a-z][a-z0-9-]{0,47}$/),
  stages: z.array(z.string()).max(20).optional(), mandatory: z.boolean().default(false),
}).strict()).max(30).refine(v => new Set(v.map(c => c.id)).size === v.length, "检查不能重复");
type Check = z.infer<typeof gateChecksSchema>[number];
type StoredCheck = Check & { scope?: { flows?: string[]; stages?: string[]; spaces: readonly string[] } };
export type CompletionPatch = Partial<Omit<StageRow, "itemId" | "id" | "state">>;
export type GateReview = { summary: string; refs: string[];
  failed: { id: string; reason: string; evidence?: z.infer<typeof evidenceSchema> }[] };
async function storedChecks(app: App, id: string): Promise<StoredCheck[]> {
  const rows = await all<{check: string; scope: string | null}>(app.db, `select c.value as "check", latest.value as scope
    from kv enabled cross join json_each(enabled.value) c
    left join kv latest on latest.key='flow-gate-scope:' || json_extract(c.value,'$.id')
    where enabled.key=?`, "flow-checks:" + id);
  return rows.map(row => {
    const check = JSON.parse(row.check) as StoredCheck;
    if (row.scope) check.scope = JSON.parse(row.scope);
    return check;
  });
}
const scopeIssue = "历史检查的适用范围待确认，请重新加载插件，或由本人在流程设置中调整检查后重新交结果";
export async function gateSettingsForFlow(app: App, id: string) {
  const stored = await storedChecks(app,id);
  return {
    unavailableChecks: stored.filter(c => !stageGates.has(c.id)).map(c => ({ id: c.id, reason: "检查已停用" })),
    checks: stored.map(({scope: _, ...check}) => check),
    pendingCheckScopes: stored.filter(c => c.mandatory && !c.scope && !stageGates.has(c.id))
      .map(c => ({ id: c.id, reason: scopeIssue })),
  };
}
export async function saveGateChecks(app: App, id: string, checks: Check[]) {
  const f = await readFlow(app, id), validated = gateChecksSchema.parse(checks);
  const previous = (await storedChecks(app, id)).map(({scope: _, ...check}) => check);
  for (const c of validated) {
    if (previous.some(old => isDeepStrictEqual(old, c))) continue;
    const entry = stageGates.get(c.id);
    if (!entry) throw new HttpError(400, "检查不可用：" + c.id);
    if (entry.def.applies?.flows && !entry.def.applies.flows.includes(id)) throw new HttpError(400, "检查不适用于这个流程");
    for (const stage of c.stages ?? []) {
      if (!f.stages.some(s => s.id === stage) || entry.def.applies?.stages && !entry.def.applies.stages.includes(stage))
        throw new HttpError(400, "检查不适用于这个阶段：" + stage);
    }
  }
  await run(app.db, "insert or replace into kv(key,value) values(?,?)", "flow-checks:" + id, JSON.stringify(validated));
  await audit(app, "owner", "flow.checks", id, { checks: validated });
  return validated;
}
const verdict = z.union([z.object({ ok: z.literal(true) }), z.object({ ok: z.literal(false), reason: z.string().trim().min(1).max(2000), evidence: evidenceSchema.optional() })]);

/** Decode the path without interpreting the route query or line anchor as part of the ID. */
function sourceRoute(path: string, query?: URLSearchParams): string | SourceUriLookup | undefined {
  try {
    const decoded = decodeURIComponent(path);
    if (query) {
      if (/\/api\/sources\/resolve\/?$/.test(decoded)) return { uri: query.get("uri") ?? "", space: query.get("space") ?? undefined };
      if (/\/api\/lookup\/?$/.test(decoded)) return normalizeLookupId(query.get("id") ?? "");
      return /(?:^|\/)api\/sources\/([^/]+)(?:\/|$)/.exec(decoded)?.[1];
    }
    if (!/^\/sources\/kb\/?$/i.test(decoded)) return /^\/sources\/(.+?)\/?$/i.exec(decoded)?.[1];
  } catch {
    return ""; // A malformed reference cannot establish read access.
  }
}

function evidenceSourceIds(e: FlowEvidence) {
  const ids = Array.from(e.text.matchAll(/\bsrc:([\w-]+)/g), m => m[1]);
  const apiIds: string[] = [];
  const uris: SourceUriLookup[] = [];
  const links = Array.from(e.text.matchAll(/https?:\/\/[^\s)\]）]+|#\/[^\s)\]）]+/gi), m => m[0]);
  if (e.link) links.push(e.link);
  for (const link of links) {
    const url = URL.parse(link);
    if (url?.protocol === "src:") ids.push(url.pathname);
    const hash = link.startsWith("#/") ? link : url?.hash;
    if (hash?.startsWith("#/")) {
      const id = sourceRoute(hash.slice(1).split(/[?#]/,1)[0]);
      if (typeof id === "string") ids.push(id);
    }
    if (url?.protocol === "http:" || url?.protocol === "https:") {
      const ref = sourceRoute(url.pathname, url.searchParams);
      if (typeof ref === "string") apiIds.push(ref);
      else if (ref) uris.push(ref);
    }
  }
  return { ids, apiIds, uris };
}

async function gateEvidence(app: App, user: string, space: string, evidence: FlowEvidence[]) {
  const refs = evidence.map(evidenceSourceIds);
  const lookups = refs.flatMap(ref => ref.uris.map(uri => ({ ref, uri })));
  if (lookups.length) {
    const targets = await resolveSourceUris(app, lookups.map(q => q.uri));
    lookups.forEach(({ ref }, i) => ref.ids.push(targets[i] ?? ""));
  }
  // A reverse proxy can expose the host under another origin or path prefix. Match actual source IDs,
  // so unrelated HTTP endpoints (including the source catalog's static routes) remain ordinary links.
  const candidates = [...new Set(refs.flatMap(r => r.apiIds))];
  const ids = [...new Set([...candidates, ...refs.flatMap(r => r.ids)])];
  if (!ids.length) return evidence;
  const aliases = await aliasTargets(app, ids);
  if (candidates.length) {
    const local = new Set((await all<{id:string}>(app.db, "select id from sources where id in (select value from json_each(?))",
      JSON.stringify(candidates))).map(row => row.id));
    for (const r of refs) r.ids.push(...r.apiIds.filter(id => local.has(id) || aliases.has(id)));
  }
  const canonical = refs.map(r => r.ids.map(id => aliases.get(id) ?? id));
  const referenced = [...new Set(canonical.flat())];
  const readable = await can(app,user,"sources.view",space) ? await readableSourceIds(app,user,referenced,space) : new Set<string>();
  return evidence.filter((_, i) => canonical[i].every(id => readable.has(id)));
}

/** The owner already accepted this attempt continuing with the earlier input. */
export async function continuedUpstream(app: App, s: StageRow) {
  return !!s.enteredAt && (await one<{event:string}>(app.db,
    `select event from item_stage_log where item_id=? and stage_id=? and round=? and at>=?
     and event in ('upstream-ask','upstream-continue','upstream-stop') order by at desc,id desc limit 1`,
    s.itemId, s.id, s.round, s.enteredAt))?.event === "upstream-continue";
}

/** The host calls this only after its own completion rules and approval have passed. */
export async function finishStage(app: App, itemId: string, stageId: string, state: StageState, patch: CompletionPatch,
  by: FlowActor, note: string, refs: string[] = [], completion: "accepted" | "record" = "accepted") {
  const f = (await itemFlow(app, itemId))!, s = await getStage(app, itemId, stageId);
  if (state !== "done") {
    if (s.control.gateReview && s.askId) await cancelAsk(app, s.askId, "阶段结果已变化");
    await changeStage(app, itemId, stageId, state, { ...patch, control: { ...s.control, ...patch.control, gateReview: undefined, gateReviewResult: undefined } }, by, note, refs);
    return;
  }
  const item = await getItem(app, itemId), d = f.definition.stages.find(d => d.id === stageId)!;
  const summary = s.control.question === "done" ? s.note : note;
  const failed: GateReview["failed"] = [], budget = AbortSignal.timeout(8000);
  const evidence = patch.control?.pluginEvidence ?? s.control.pluginEvidence ?? (patch.evidence ?? s.evidence).map(text => ({ text }));
  let visibleEvidence: Promise<FlowEvidence[]> | undefined;
  for (const check of (await storedChecks(app, f.id)).filter(c => !c.stages || c.stages.includes(stageId)).sort((a,b) => a.id.localeCompare(b.id))) {
    const entry = stageGates.get(check.id);
    const applies = entry ? entry.def.applies : check.scope;
    const spaces = entry?.spaces ?? check.scope?.spaces;
    if (applies?.flows && !applies.flows.includes(f.id)) continue;
    if (applies?.stages && !applies.stages.includes(stageId) || spaces?.length && !spaces.includes(item.spaceId)) continue;
    let reason: string | undefined;
    try {
      if (!entry && !check.scope) {
        const plugin = findPlugin(check.id.split(":")[0]);
        const declared = plugin && pluginSpaces(plugin.manifest);
        if (declared?.length && !declared.some(s => s.id === item.spaceId)) continue;
        if (check.mandatory) failed.push({ id: check.id, reason: scopeIssue });
        else await changeStage(app, itemId, stageId, s.state, {}, { actor: "host" }, `${check.id}：${scopeIssue}，按非强制检查放行`);
        continue;
      }
      if (!entry) throw Error("检查插件已停用");
      const signal = (await entry.context(app, item.userId, item.spaceId, AbortSignal.any([budget, AbortSignal.timeout(2000)]))).signal;
      visibleEvidence ??= gateEvidence(app,item.userId,item.spaceId,evidence);
      const allowed = await untilAbort(signal, () => visibleEvidence!);
      const result = verdict.parse(await untilAbort(signal, () => entry.def.review({
        item: { id: item.id, title: item.title, spaceId: item.spaceId },
        stage: { id: d.id, name: d.name, since: s.enteredAt ?? s.since }, result: { summary, evidence: allowed }, by: by.actor,
      }, signal)));
      if (!result.ok) failed.push({ id: check.id, reason: result.reason, evidence: result.evidence });
    } catch (e) {
      reason = "检查问不到：" + String(e).slice(0, 500);
      if (check.mandatory) failed.push({ id: check.id, reason });
      else await changeStage(app, itemId, stageId, s.state, {}, { actor: "host" }, `${check.id}：${reason}，按非强制检查放行`);
    }
  }
  if (!failed.length) {
    await changeStage(app, itemId, stageId, state, { ...patch, control: { ...s.control, ...patch.control, gateReview: undefined, gateReviewResult: undefined } }, by, note, refs);
    return;
  }
  if (s.askId) await cancelAsk(app, s.askId, "完成结果重新检查");
  const review: GateReview = { summary, refs, failed };
  const card = stageCard(app, item, d, "blocked", { current: summary, problem: `有 ${failed.length} 项检查未通过。是否仍然通过？`,
    plan: "没有确认前不继续；可以先处理检查指出的问题。",
    evidence: [...failed.map(v => `${v.id}：${v.reason}`), flowEvidenceLinks(app, itemId, refs)].filter(Boolean).join("\n\n") });
  const decision = { action: "flow.gate-override", itemId } as const;
  const ask = (await decisionMakers(app, decision)).length ? await createAsk(app, { decision, runId: by.runId ?? null, question: stageCardText(card), allowText: false,
    options: [{ label: "仍然通过" }, { label: "等处理" }], context: { handler: "flow-plugin-gate", itemId, stageId, completion: completion === "accepted" && d.needs.length && await continuedUpstream(app,s) ? "continued" : completion,
      logId: (await one<{id:number}>(app.db, "select max(id) id from item_stage_log"))!.id, stageCard: card } }) : null;
  await changeStage(app, itemId, stageId, "blocked", { ...patch, askId: ask?.id ?? null, waitingOn: "owner", control: { ...s.control, ...patch.control, gateReview: review, gateReviewResult: undefined } }, by,
    failed.map(v => `${v.id}：${v.reason}`).join("\n"), refs);
}
export async function overrideStageGate(app: App, itemId: string, stageId: string, askId: string, userId: string) {
  const s = await getStage(app, itemId, stageId), review = s.control.gateReview;
  if (s.state !== "blocked" || s.askId !== askId || !review) throw new HttpError(409, "这次检查已经处理");
  await changeStage(app, itemId, stageId, "done", { askId: null, waitingOn: null,
    control: { ...s.control, gateReview: undefined, gateReviewResult: { review, askId } } }, { actor: "owner", userId },
    `本人仍然通过，越过检查 ${review.failed.map(v => v.id).join("、")}\n${review.summary}`, review.refs);
  await audit(app, userId, "flow.gate-override", itemId, { stage: stageId, checks: review.failed.map(v => v.id), askId });
}
