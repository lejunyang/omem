// Instance usage is a deliberately small projection, not the detailed insights report with a different viewer.
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import { capabilityAccess } from "../../kernel/identity/capabilities.ts";
import { modelDisplayName } from "../../kernel/agent/ai/ai-keys.ts";
import { can, listRoles } from "../../kernel/identity/permissions.ts";
import { summarizeParticipation } from "./usage-participation.ts";
import { findSpace } from "../../core/spaces.ts";
import { sceneOf } from "./scenes.ts";
import { dayAdd, localDay, median, modelKey, normalizeFilters } from "./counting.ts";
import { insightFilters } from "./filters.ts";
import { LAST_SPLIT_USAGE } from "./tokens.ts";

export const usageQuery = insightFilters.pick({ from: true, to: true }).extend({
  scope: z.enum(["self", "all"]).default("self"),
  space: z.string().trim().min(1).max(200).optional().describe("按运行记录的主空间 ID 筛选"),
  role: z.string().trim().min(1).max(100).optional().describe("限全员模式：按成员当前的全局角色名称或 ID 筛选"),
}).strict();
type Totals = { runs: number; reportedRuns: number; inputTokens: number | null; outputTokens: number | null; totalTokens: number | null };
const fresh = (): Totals => ({ runs: 0, reportedRuns: 0, inputTokens: null, outputTokens: null, totalTokens: null });
type Row = { at: string; direct: number; initiator: string | null; kind: string; status: string; via: string | null; spec: string | null; roles: string | null; quiet: number; manual: number;
  started_at: string | null; finished_at: string | null; model: string | null; person: string | null; name: string | null; input: number | string | null; output: number | string | null };

function accumulate(t: Totals, r: Row) {
  t.runs++;
  if (r.input == null || r.output == null) return;
  t.reportedRuns++;
  t.inputTokens = (t.inputTokens ?? 0) + Number(r.input);
  t.outputTokens = (t.outputTokens ?? 0) + Number(r.output);
  t.totalTokens = t.inputTokens + t.outputTokens;
}

export async function usageStats(app: App, viewer: string, input: z.input<typeof usageQuery>) {
  const opts = usageQuery.parse(input);
  const access = await capabilityAccess(app, viewer, null);
  if (!access.active || access.kind !== "person") throw new HttpError(403, "只有已启用的成员可以查看运行用量");
  // Per-member rows need the full grant; the team grant sees the same totals without them.
  const canViewMembers = !!access.source("insights.all.view");
  const canViewAll = canViewMembers || !!access.source("insights.team.view");
  if (opts.scope === "all" && !canViewAll) throw new HttpError(403, "没有“看每个成员的用量”或“看团队总用量”，可以请主人在 设置 → 成员 里打开");
  const { from, to, days, start, end } = normalizeFilters(app, opts);
  const allMembers = opts.scope === "all";
  if (opts.space && (!await can(app, viewer, "space.read", opts.space) || !await findSpace(app, opts.space))) throw new HttpError(403, "没有这个空间的阅读权限");
  let role: Awaited<ReturnType<typeof listRoles>>[number] | undefined;
  if (opts.role) {
    if (!allMembers) throw new HttpError(400, "仅全员统计可以按成员当前角色筛选");
    if (!canViewMembers) throw new HttpError(403, "按角色筛选要有“看每个成员的用量”");
    const matches = (await listRoles(app, "global")).filter(r => r.id === opts.role || r.name === opts.role);
    if (matches.length !== 1) throw new HttpError(400, "请指定唯一的现有全局角色名称或 ID");
    role = matches[0];
  }
  // Count each run for its recorded beneficiary once, not for every speaker, space or paying account.
  const rows = await all<Row>(app.db, `select r.created_at at, r.kind, r.status, r.started_at, r.finished_at, r.quiet, r.roles,
      case when r.parent_id is null and json_extract(r.trigger,'$.followUp') is null then 1 else 0 end direct,
      r.trigger_by initiator, json_extract(r.input,'$.spec') spec, json_extract(r.trigger,'$.via') via, json_extract(r.ai,'$.model') model,
      case when r.kind='ask' and r.parent_id is null and json_extract(r.trigger,'$.followUp') is null
        and json_extract(r.trigger,'$.via') in ('chat','member') and r.trigger_by='user:' || u.id then 1 else 0 end manual,
      u.id person, u.name name,
      json_extract(e.data,'$.input') input, json_extract(e.data,'$.output') output
    from runs r left join users u on u.id=coalesce(r.beneficiary_id,r.user_id) and u.kind='person'
    left join run_events e on e.run_id=r.id and e.seq=(${LAST_SPLIT_USAGE})
    where r.created_at>=? and r.created_at<? ${allMembers ? "" : "and u.id=?"} ${role ? "and u.role=?" : ""} ${opts.space ? "and r.space_id=?" : ""}`,
    start, end, ...(allMembers ? [] : [viewer]), ...(role ? [role.id] : []), ...(opts.space ? [opts.space] : []));
  const totals = fresh();
  const daily = new Map(Array.from({ length: days }, (_, i) => [dayAdd(from, i), fresh()] as const));
  const models = new Map<string, Totals>();
  const members = new Map<string | null, { name: string; manualRootAsks: number; days: Set<string> } & Totals>();
  const scenes = new Map<string, Totals>();
  const elapsed: number[] = [], manualElapsed: number[] = [];
  let completedRuns = 0, failedRuns = 0, manualRootAsks = 0;
  const labels = new Map<string, string>();
  for (const r of rows) {
    accumulate(totals, r);
    const day = localDay(r.at, app.config.timezone);
    accumulate(daily.get(day)!, r);
    const scene = sceneOf(r);
    if (!scenes.has(scene)) scenes.set(scene, fresh());
    accumulate(scenes.get(scene)!, r);
    if (r.status === "done") {
      completedRuns++;
      const ms = r.started_at && r.finished_at ? Date.parse(r.finished_at) - Date.parse(r.started_at) : NaN;
      if (Number.isFinite(ms) && ms >= 0) {
        elapsed.push(ms / 60000);
        if (Number(r.manual) === 1) manualElapsed.push(ms / 60000);
      }
    }
    if (r.status === "failed") failedRuns++;
    const raw = typeof r.model === "string" ? r.model : "";
    if (!labels.has(raw)) {
      const label = raw && await modelDisplayName(raw);
      labels.set(raw, !label || /^(\d{6,}|ep-[\w-]+)$/i.test(label) ? "未知模型" : modelKey(label)!);
    }
    const model = labels.get(raw)!;
    if (!models.has(model)) models.set(model, fresh());
    accumulate(models.get(model)!, r);
    if (!members.has(r.person)) members.set(r.person, { name: r.name || "未归属到现有成员", ...fresh(), manualRootAsks: 0, days: new Set() });
    const member = members.get(r.person)!;
    accumulate(member, r);
    if (Number(r.manual) === 1) {
      manualRootAsks++;
      member.manualRootAsks++;
      member.days.add(day);
    }
  }
  const activity = { membersWithRuns: members.size - Number(members.has(null)),
    activeMembers: [...members.values()].filter(m => m.manualRootAsks).length,
    manualRootAsks, completedRuns, failedRuns, timedCompletedRuns: elapsed.length, medianAgentMinutes: median(elapsed),
    timedManualAsks: manualElapsed.length, medianManualAskMinutes: median(manualElapsed) };
  const participation = await summarizeParticipation(app, rows);
  return { activity, participation, ...(opts.space ? { space: opts.space } : {}), ...(role ? { role: role.name } : {}), scope: opts.scope, from, to, timezone: app.config.timezone, canViewAll, canViewMembers, totals,
    daily: [...daily].map(([day, t]) => ({ day, ...t })),
    scenes: [...scenes].map(([scene, t]) => ({ scene, ...t })).sort((a, b) => b.runs - a.runs),
    models: [...models].map(([model, t]) => ({ model, ...t })).sort((a, b) => b.runs - a.runs || a.model.localeCompare(b.model)),
    ...(allMembers && canViewMembers ? { members: [...members.values()].map(({ days, ...m }) => ({ ...m, activeDays: days.size })).sort((a,b) => b.runs-a.runs || a.name.localeCompare(b.name)) } : {}),
  };
}
