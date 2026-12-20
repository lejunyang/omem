import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { iterate, one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { q, who } from "../../http/request.ts";
import { canAccessRun, runAudience } from "../../identity/permissions.ts";
import { decisionModelName, type DecisionRow } from "../decision-log.ts";
import type { DecisionQuestion } from "../decision.ts";

const instant = z.union([z.iso.date(), z.iso.datetime({ offset: true })]).transform(v => new Date(v).toISOString());
const filters = z.object({
  task: z.string().optional(), scene: z.string().optional(), model: z.string().optional(),
  from: instant.optional(), to: instant.optional(), runId: z.string().optional(),
  label: z.enum(["needed", "unneeded", "unclear", "unlabelled"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0),
});

type RecordRow = Omit<DecisionRow, "material" | "sources" | "route" | "scene"> & {
  task: string | null; scene: string; tier: number | null; shadow: number; adopted: number;
  label_why: string | null; group_id: string | null; run_id: string | null;
};
function showRecord(d: RecordRow) {
  const question = JSON.parse(d.question) as DecisionQuestion & { id?: string };
  const patrol = d.task === "heartbeat-precheck" || (d.scene === "heartbeat" && (!d.task || d.task === "heartbeat"));
  return {
    id: d.id, at: d.at, task: patrol ? "heartbeat-precheck" : d.task ?? d.scene, scene: d.scene,
    questionId: question.id ?? (patrol ? "related" : d.scene),
    question: question.instructions, model: decisionModelName(d.by),
    tier: d.tier, shadow: !!d.shadow, adopted: !!d.adopted, probabilities: JSON.parse(d.probabilities),
    choice: d.choice, taken: d.taken, threshold: d.threshold, label: d.label, labelWhy: d.label_why,
    runId: d.run_id, ref: d.ref, group_id: d.group_id,
  };
}

// 旧场景的 ref 也可能指向会议或通知。本人关闭查看成员个人空间后，只列能读到关联运行的判断。
export function registerDecisionRecordRoutes(server: FastifyInstance, app: App) {
  server.get("/api/ai/decision/records", async req => {
    const f = q(filters, req.query);
    const viewer = runAudience(app, who(req));
    const rows = iterate<RecordRow>(app.db, `with filters as (select ? task, ? scene, ? model, ? run_id, ? label, ? until_at)
      select d.id,d.at,d.task,d.scene,d.question,d."by",d.tier,d.shadow,d.adopted,
      d.probabilities,d.choice,d.taken,d.threshold,d.label,d.label_why,d.ref,d.group_id,r.id run_id
      from filters f cross join decisions d left join runs r on r.id=d.ref
      where d.at>=? and (f.until_at is null or d.at<f.until_at)
        and (f.task is null or coalesce(d.task,d.scene)=f.task
          or (f.task='heartbeat-precheck' and d.scene='heartbeat' and coalesce(d.task,d.scene)='heartbeat')
          or (f.task='heartbeat' and d.task='heartbeat-precheck' and d.scene='heartbeat'))
        and (f.scene is null or d.scene=f.scene or d.task='heartbeat-precheck' or (d.scene='heartbeat' and f.scene='related')
          or (d.task in ('triage','notify-known') and d.scene=d.task || ':' || f.scene))
        and (f.model is null or d."by"=f.model or d."by" like ? escape '!')
        and (f.run_id is null or r.id=f.run_id) and (f.label is null or coalesce(d.label,'unlabelled')=f.label)
      order by d.at desc,d.id desc`,
    f.task ?? null, f.scene ?? null, f.model ?? null, f.runId ?? null, f.label ?? null, f.to ?? null, f.from ?? "",
    f.model ? `${f.model.replace(/[!%_]/g, "!$&")}；%没答上，换了一个` : null);
    // 权限裁剪后再分页。多读一条可见记录即可确定还有下一页。
    const records = [];
    let skip = f.offset;
    for (const d of rows) {
      if (viewer && (!d.run_id || !canAccessRun(app, viewer.userId, d.run_id, "runs.view", viewer))) continue;
      const record = showRecord(d);
      if (f.scene && f.scene !== record.scene && f.scene !== record.questionId) continue;
      if (skip-- > 0) continue;
      if (records.length === f.limit) return { records, hasMore: true };
      records.push(record);
    }
    return { records, hasMore: false };
  });
  server.get<{ Params: { id: string } }>("/api/ai/decision/records/:id", async req => {
    const viewer = runAudience(app, who(req));
    const d = one<RecordRow & { material: string }>(app.db,
      "select d.*,r.id run_id from decisions d left join runs r on r.id=d.ref where d.id=?", req.params.id);
    if (!d || viewer && (!d.run_id || !canAccessRun(app, viewer.userId, d.run_id, "runs.view", viewer)))
      throw new HttpError(404, "判断记录不存在");
    return { ...showRecord(d), material: JSON.parse(d.material) };
  });
}
