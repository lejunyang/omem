import { seqFilter } from "../../../core/seq.ts";
import { z } from "zod";
import { def } from "../../../kernel/tools/registry.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun, setRunOutput } from "../../../kernel/agent/run/runs.ts";
import { getSource, sourceText } from "../store.ts";
import { writeSpace } from "../../../kernel/tools/scope.ts";
import { findSpace } from "../../../core/spaces.ts";
import { userName, scopeFor } from "../../../core/users.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { staysPut, sourceRoute, prepareArchive, moveSource, ARCHIVE_FIELDS, archiveRuleSchema } from "../intake/archive.ts";
import { fileSource } from "../filter/share.ts";
import { run } from "../../../core/db.ts";
import { archiveEvidence } from "../intake/homing.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";

export function registerArchiveTools() {
  def({
    name: "classify_source",
    description:
      "给待判断归属的材料确定空间，保留 ID、引用和迁移记录。只处理本次任务列出的材料：归档任务的材料，或整理任务里“归属待判断”的。留在个人空间时 space 填 personal，verdict 说明是确实个人的（personal）还是判断不了（unsure，candidates 写可能的空间，交给本人定）。整理时判到别的空间的，这次不再为它写，宿主交给那个空间的整理并带上 reason。",
    write: true,
    schema: z.object({
      source_id: z.string(),
      hash: z.string(),
      space: z.string(),
      reason: z.string().trim().min(1).max(500),
      verdict: z.enum(["business", "personal", "unsure"]).optional().describe("business：归到业务空间；personal：确实是个人的；unsure：判断不了"),
      candidates: z.array(z.string()).max(5).optional().describe("unsure 时可能的空间"),
    }),
    handler: async (ctx, a) => {
      // The archivist's runs, and a 整理 run judging the material it reads (sources/ingest-homing.ts).
      const reading = ctx.role === "ingest";
      if ((ctx.role !== "archivist" && !reading) || !ctx.runId) throw new HttpError(403, "仅归档角色和整理可使用");
      const input = (await getRun(ctx.app, ctx.runId)).input;
      const ids = (reading ? input.judge : input.sourceIds) as string[] | undefined;
      if (!ids?.includes(a.source_id)) throw new HttpError(403, reading ? "材料不在这次“归属待判断”的清单里：它的归属已经定了，照常整理" : "材料不在本次归档任务中");
      const s = await getSource(ctx.app, a.source_id);
      // The role text says “留下，space 填 stay”: the word itself comes as often as the space the task names under it.
      if (a.space.trim() === "stay") a = { ...a, space: s.spaceId };
      await writeSpace(ctx, s.spaceId, "sources.edit");
      // A member's document (sources/member-homing.ts): “personal” means where it is, and it only goes where that member may capture into.
      const homing = await import("../intake/member-homing.ts");
      const member = await homing.memberOfSpace(ctx.app, s.spaceId);
      // 整理 writes only in its own space: where it files to is checked against what the person it works for may do.
      let target = member && (await findSpace(ctx.app, a.space))?.kind === "personal" ? s.spaceId : reading ? await fileInto(ctx, a.space) : await writeSpace(ctx, a.space, "sources.edit");
      if (member) {
        if ((await findSpace(ctx.app, target))?.kind === "personal") target = s.spaceId;
        if (target !== s.spaceId) {
          if (!await homing.judgedForTeam(ctx.app, member, s)) throw new HttpError(400, `这是${await userName(ctx.app, member)}个人空间里的材料，现在不自动归到团队空间：space 填它现在的空间 ${s.spaceId}，verdict 填 personal`);
          if (!await can(ctx.app, member, "capture.route", target)) throw new HttpError(403, `${await userName(ctx.app, member)}不能往空间 ${target} 采集，这篇文档不能归过去：space 填任务里 allowed 列出的空间，或它现在的空间 ${s.spaceId}`);
        }
      }
      if (s.hash !== a.hash) throw new HttpError(409, `材料已更新（现在的 hash 是 ${s.hash}），读新增的部分后用新的 hash 再判断`);
      if (await staysPut(ctx.app, s) && target !== s.spaceId) throw new HttpError(400, "这是一对一私聊：不自动归到别的空间，只由本人手动移动。space 填它现在的空间，verdict 填 personal");
      if (!(await sourceRoute(ctx.app, s.id))?.pending) throw new HttpError(409, "归属已由设置或其他任务确定");
      const p = await prepareArchive(ctx.app, { ...s, text: await sourceText(ctx.app, s.id), archive: true });
      if (p && p.mode !== "fallback") throw new HttpError(409, "已有设置或规则确定归属，不能覆盖");
      const kept = target === s.spaceId || (await findSpace(ctx.app, target))?.kind === "personal";
      const candidates = await seqFilter(a.candidates ?? [], async (id) => await findSpace(ctx.app, id) && id !== s.spaceId);
      // Which run judged it: a 整理 reading it, or the 归属判断 run (sources/homing.ts homingOverview; a restarted 整理 knows what it filed).
      const unsure = a.verdict === "unsure" || (candidates.length > 0 && a.verdict !== "personal");
      const by = { judgedIn: reading ? "ingest" : "archive", run: ctx.runId,
        ...(member && s.kind === "doc" && kept && unsure ? { allowed: await homing.teamSpacesFor(ctx.app, member) } : {}) };
      const then = reading ? "接着照常整理它。" : "";
      // A member's document goes only once it is ready to (intake/doc-homing.ts); a chat they said may be shared is never “finished”.
      const gate = member && !kept && s.kind === "doc" ? await (await import("../intake/doc-homing.ts")).holdMemberDoc(ctx.app, s.id, member, target, a.hash, ctx.runId, by) : null;
      if (gate && gate.held !== null) return `${gate.held}${then}`;
      const unjudged = gate && !gate.judged ? "（没做成稿判断）" : "";
      const askFirst = !!member && !kept && !!(await homing.homingPrefs(ctx.app, member)).teamHomingAsk;
      // With automatic moves off, or a member who asked to be asked, a judgement for a business space waits (intake/homing.ts, member-moves.ts).
      if (!kept && (!ctx.app.config.archive.autoMove || askFirst)) {
        await run(ctx.app.db, "update source_routes set pending=0, decision_hash=?, mode='fallback', reason=?, verdict='proposed', suggested=? where source_id=?", a.hash, a.reason + unjudged, JSON.stringify([target]), s.id);
        const who = askFirst ? `${await userName(ctx.app, member!)}设了先问再归，等本人在账号页确认` : "自动移动已关闭，等本人在归档规则页“从个人空间归位”里确认";
        return `已记下建议归到 ${target}；${who}。${reading ? "在那之前它留在这里，照常整理。" : ""}`;
      }
      // Filed, a member's document is the team's to read; one whose member asked for it keeps Feishu's own permission as its property.
      const byAccess = !kept && !!member && await homing.memberHomingByAccess(ctx.app, member);
      const detail = kept ? by : { ...(await archiveEvidence(ctx.app, s.id, { userId: ctx.userId, scope: ctx.spaces }) as Record<string, unknown>), ...(member ? { member } : {}), ...(byAccess ? { byAccess: true } : {}), ...by };
      // What is there now: the source, or a processed copy of it (sources/filter/share.ts).
      const filed = kept ? await moveSource(ctx.app, s.id, target, a.reason, "fallback", undefined, a.hash, detail) : await fileSource(ctx.app, s.id, target, a.reason, "ai", undefined, a.hash, detail);
      if (!kept && member) await homing.markFiled(ctx.app, filed.id, member, byAccess);
      if (unjudged) await run(ctx.app.db, "update source_routes set reason = ? where source_id = ?", a.reason + unjudged, filed.id);
      if (kept) {
        const verdict = unsure ? "unsure" : "personal";
        await run(ctx.app.db, "update source_routes set verdict=?, suggested=? where source_id=?", verdict, JSON.stringify(candidates), s.id);
        return verdict === "unsure" ? `留在 ${s.spaceId}，记为“判断不了”，本人会在归档规则页看到${candidates.length ? `（可能的空间：${candidates.join("、")}）` : ""}。${then}` : `留在 ${s.spaceId}；有新旁证时会再判断。${then}`;
      }
      if (reading) await (await import("../intake/ingest-homing.ts")).judgedAway(ctx.app, ctx.runId, s.id, s.spaceId, a.reason, filed.id);
      return `已归档到 ${target}；${filed.id === s.id ? `材料 ID ${s.id} 保持不变` : `那边是处理过的副本 ${filed.id}，原文留在 ${s.spaceId}`}。${byAccess ? "按这位成员的设置，只有在飞书里能看这篇的人读得到全文。" : ""}${reading ? `这次不再为它写记忆、事项、整理结果、画像或页面：${target} 的整理会读它，你写的依据会带过去。` : ""}`;
    },
  });

  def({
    name: "propose_archive_rule",
    description: `提交归档规则草稿供本人核对，不保存或启用。条件字段：${JSON.stringify(ARCHIVE_FIELDS)}。`,
    write: true,
    schema: archiveRuleSchema,
    handler: async (ctx, a) => {
      if (ctx.role !== "archive-rule-writer" || !ctx.runId) throw new HttpError(403, "仅归档规则编写角色可使用");
      await writeSpace(ctx, a.target);
      await setRunOutput(ctx.app, ctx.runId, { ...(await getRun(ctx.app, ctx.runId)).output, rule: { ...a, enabled: false } });
      return "草稿已生成，等待本人在归档规则页面核对保存。";
    },
  });
}

/** A space a 整理 run files material into: one the person it works for may reach and add material to. */
async function fileInto(ctx: ToolContext, requested: string) {
  const sp = await findSpace(ctx.app, requested);
  if (!sp) throw new HttpError(400, `没有空间 ${requested}；用 list_spaces 查看`);
  if (sp.kind === "worktree") throw new HttpError(400, "不能归档到临时工作区");
  const user = ctx.userId;
  const reach = await scopeFor(ctx.app, user, null);
  if ((reach && !reach.includes(sp.id)) || !await can(ctx.app, user, "sources.edit", sp.id)) throw new HttpError(403, `不能把材料放进空间 ${sp.id}`);
  return sp.id;
}
