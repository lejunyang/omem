import { isDefinitionPath } from "../../../context/metrics/definitions.ts";
import { requirePerm } from "../../../kernel/identity/permissions.ts";
import { productInput } from "../../../context/sources/products/manifest.ts";
import { z } from "zod";
import { def } from "../../../kernel/tools/registry.ts";
import { requireItem } from "../../../context/items/access.ts";
import { writeSpace, inScope } from "../../../kernel/tools/scope.ts";
import { HttpError, now } from "../../../core/util.ts";
import { matterSpace } from "../../../context/sources/intake/homing.ts";
import { checkWorkBase, moveWorkFile, processByDefault, requireOpenWork, workRevision, workUri, writeWorkFile } from "../../../context/sources/work.ts";
import { tx } from "../../../core/db.ts";
import { findSourceByUri } from "../../../context/sources/store.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { sourceRoute } from "../../../context/sources/intake/archive.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import { materialReadScope, ownTurn, turnLine } from "../../../kernel/tools/turn.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";

export function registerWriteFileTool() {
  def({
    name: "write_file",
    description:
      "写工作文件（材料，可用 src:<id> 引用）：长任务的当前成果（扫过哪些、找到什么、下一步从哪接着做），或定时任务逐天累积的周报/季报素材。process 说它是哪一种：false 成果（报告、计划、目录、口径条目这类别人会来查的结论），照常进检索；true 过程记录（一次查数的明细、扫过的清单、导出、逐日采集、排查中间稿），只留存、能按 id 和路径打开、能被引用，不进普通检索，默认最后一次写入 30 天后过期（被页面、记忆、口径条目或开着的事项引用的不过期）。不传时按路径判断：数据/查数/、数据/采集/ 和按日期命名的大文件算过程记录，其余算成果。mode=append 在末尾追加，replace 整体替换（口径条目和数据源目录只能整份替换）。新建不传 base。替换前用 read_source 读原文，把修订传给 base，冲突就重读、合并后再写。expires 设过期（30d、12h、2w、日期，never=永久；不传时成果永久、旧文件不变），过期后删除只留墓碑。item / rule 把文件挂到事项或规则上：事项详情里能看到，规则下次触发时会把它列给处理的 Agent（规则触发的运行里默认挂到那条规则）。文件放在哪个空间：给了 space 就放那里；挂到事项时放在事项所在的空间；在个人空间里为某个业务空间的事项、会话、绑定的群或规则工作时，放在那个业务空间（结果里会说明）；一般文件要放个人空间就明确写 space。数据/口径/ 下的条目归已启用「收录数据口径」的空间 Wiki，本空间没开时按业务和依据查找目标团队。",
    write: true,
    // 过程记录没有人读，不查。
    writes: { output: "work-file", kind: "document", label: "工作文件", text: a => a.process ?? processByDefault(a.path, a.content.length) ? "" : a.content, target: a => a.path },
    schema: z.object({
      path: z.string().describe("文件路径，如 oncall/一年内的群、weekly/2026-W43、reports/2026-Q4"),
      content: z.string().describe("Markdown"),
      mode: z.enum(["replace", "append"]).optional().describe("默认 replace"),
      base: z.string().min(1).max(100).optional().describe("整份更新时填 read_source 给出的工作文件修订"),
      title: z.string().optional(),
      expires: z.string().optional(),
      process: z.boolean().optional().describe("true：过程记录（明细、清单、导出、逐日采集），不进普通检索；false：成果；不传按路径判断"),
      product: productInput.optional().describe("可复用报告的预期批次和留存文件。start 记全量，continue 补未完成批次，correct 明确更正。重算另存，previous 指原结果。"),
      item: z.string().optional().describe("挂到这个事项"),
      rule: z.string().optional().describe("挂到这条规则"),
      space: z.string().optional(),
    }),
    handler: async (ctx, a) => {
      const uri = workUri(a.path);
      const runRule = ctx.runId ? ((await getRun(ctx.app, ctx.runId)).input as { rule?: { id: string } }).rule?.id : undefined;
      const rule = a.rule ?? runRule;
      if (a.rule) await (await import("../store.ts")).getRule(ctx.app, a.rule);
      let followed = "";
      const r = await tx(ctx.app.db, async () => {
        const item = a.item ? await requireItem(ctx.app, a.item, ctx.userId, "write") : null;
        await requireOpenWork(ctx.app, uri, { item: a.item });
        let spaceId = await writeSpace(ctx, a.space ?? item?.spaceId, "sources.edit");
        if (item) {
          await inScope(ctx, item.spaceId, "事项", "items.edit");
          if (item.userId !== ctx.userId) throw new HttpError(403, "不能给他人的事项挂文件");
        }
        const at = async (space: string) => {
          const s = await findSourceByUri(ctx.app, space, uri);
          if (s && !s.deletedAt && await sourceVisible(ctx.app, ctx.userId, s.id) !== true)
            throw new HttpError(403, "无法在此路径写入，请核对目标空间和读取权限");
          return s;
        };
        let base = a.base;
        const here = await at(spaceId);
        // A previous file can follow its matter. Check the revision before moving, then bind it to the new path.
        if (!a.space && !a.item && ctx.runId) {
          const m = await matterSpace(ctx.app, ctx.runId, spaceId).catch(() => null);
          const pinned = here && !here.deletedAt && (await sourceRoute(ctx.app, here.id))?.mode === "manual";
          const target = m && !pinned ? await writeSpace(ctx, m.space, "sources.edit").catch(() => null) : null;
          if (target && m && target !== spaceId) {
            const there = await at(target);
            if (here && !here.deletedAt && !there) {
              checkWorkBase(here, a.mode, base);
              const moved = await moveWorkFile(ctx.app, here.id, target, `跟着${m.why}`, "follow", undefined,
                { readers: readersFor(ctx), evidenceSpaces: materialReadScope(ctx) });
              if (base) base = workRevision(moved);
            }
            spaceId = target;
            followed = `，跟着${m.why}放在空间 ${m.space}`;
          }
        }
        if (isDefinitionPath(uri)) await requirePerm(ctx.app, ctx.userId, "wiki.write", spaceId);
        return writeWorkFile(ctx.app, { readers: readersFor(ctx), evidenceSpaces: materialReadScope(ctx), spaceId, path: a.path, title: a.title, text: a.content, mode: a.mode, base,
          expires: a.expires, product: a.product, links: { item: a.item, rule }, runId: ctx.runId, process: a.process });
      });
      const eventItem = r.created ? a.item ?? (await ownTurn(ctx) && !closedClassOf("items", { kind: "line" }) ? (await turnLine(ctx, "items.operate"))?.id : undefined) : undefined;
      const objectLabel = r.coverage ? "Wiki 数据口径" : "工作文件";
      if (eventItem) await (await import("../../../context/items/store.ts")).addItemEvent(ctx.app, eventItem, "note", `${objectLabel} ${r.uri}`, ctx.actor, [`src:${r.id}`], ctx.runId ?? undefined);
      if (ctx.runId) await ctx.app.emit({ type: "run-event", runId: ctx.runId, seq: -1, event: { type: "change", data: { entity: "source", id: r.id }, at: now() } });
      let hint = "";
      if (r.coverage) {
        const { checks } = await import("../../../context/metrics/definition/quality.ts");
        const gaps = r.coverage.gaps.map(i => checks[i]);
        hint = gaps.length ? "\n口径写法建议（已保存）" + gaps.join("。") + "。只补有依据的部分。" : "\n已检查写法，业务含义需另行核实。";
      }
      return `${r.created ? "已新建" : r.productChanged ? "已更新批次清单和" : r.status === "unchanged" ? "内容没变" : a.mode === "append" ? "已追加到" : "已更新"}${objectLabel} src:${r.id}（${r.uri}，${r.lines} 行${r.process ? "，过程记录：不进普通检索" : ""}${r.expiresAt ? `，${r.expiresAt.slice(0, 10)} 过期${r.process ? "（被引用就不过期）" : ""}` : "，永久"}${a.item ? `，挂在事项 ${a.item}` : ""}${rule ? `，挂在规则 ${rule}` : ""}${followed}）\n${objectLabel}修订 ${r.revision}${hint}`;
    },
  });
}
