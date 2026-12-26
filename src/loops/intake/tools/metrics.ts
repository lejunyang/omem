import { z } from "zod";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { metricViewSchema } from "../../../context/metrics/metrics.ts";
import { metricScriptSchema } from "../../../context/metrics/script-take.ts";
import { requireItem } from "../../../context/items/access.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { OWNER } from "../../../core/users.ts";
import { inScope, writeSpace, space } from "../../../kernel/tools/scope.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { ownTurn, turnLine } from "../../../kernel/tools/turn.ts";

function registerMetricTools() {
  const def = moduleDef("metrics");
  const dimsSchema = z.record(z.string(), z.string()).optional().describe("维度，例如 {平台: \"新\", 端: \"PC\"}；同一指标不同维度是不同的线");
  def({
    name: "metric_define",
    description:
      "定义或修改一个指标：本人工作上要看的数据（某个功能的埋点事件量、上线后的报错数和使用量、旧平台和新平台的对比……）。写清它回答本人的什么问题（why）、来自观测计划的哪一节（plan_ref）、在哪个系统、用哪个技能或命令怎么查（query，后台按它取数），关联到事项（item）或关注（context），采集频率（schedule），什么变化要告诉本人（threshold 相对变化、direction 哪个方向是好），网页上怎么画（view）。同名的指标会被更新。只读系统的查法，不写会改动线上的操作。" +
      "不是本人这一轮亲口要的（后台、观测计划的运行）新建的指标是提议：照样按时取数，变化不通知，放在数据页，不会去问本人；本人不要过的不能再提。提议的门槛：必须是会反复出现在业务汇报里的业务或产品数字，有持续更新的数据来源（所以要写 schedule；观测计划里等上线后才有数的可以先不写，但要带 plan_ref），和所属事项或工作线的目标直接相关。单件事的完成进度计数（还剩几条没做）、一次性试验或验收里量出来的值不是指标，记到事项的进展或工作文件里。不合门槛的宿主会拒掉或事后收掉。本人在对话里说留下某个提议传 status=active，说不要传 dropped。",
    write: true,
    schema: z.object({
      id: z.string().optional().describe("要改的指标 id（m…）；新建不传"),
      name: z.string().trim().min(2).max(120),
      why: z.string().trim().max(300).optional().describe("一句话：这个数回答本人的什么问题（“部分发货改造上线后退款接口有没有变得更容易出错”）。新建必填，本人凭它决定要不要"),
      plan_ref: z.string().max(200).optional().describe("来自观测计划的哪一节：src:<材料id>#L起-L止"),
      description: z.string().max(2000).optional().describe("口径和注意的地方"),
      unit: z.string().max(20).optional(),
      source: z.string().max(200).optional().describe("哪个系统（按数据源目录的叫法）"),
      providerId: z.string().min(1).nullable().optional().describe("插件数据源全名；传 null 改回 Agent 按 query 取数"),
      providerQuery: z.unknown().optional().describe("按数据源查询结构填写的参数"),
      query: z.string().max(4000).optional().describe("怎么查：技能名、命令或查询语句、参数和时间范围，另一个 Agent 照着能取到同样的数"),
      script: metricScriptSchema.nullable().optional().describe("用预查库里的脚本取数，不花 AI；传 null 改回按 query 取。脚本从事件的 args 读 from、to（含两头的日期，hourly 是 ISO 时间）和自己的参数，输出 JSON 数组 [{at: \"2026-01-05\", value: 12, dims: {端: \"PC\"}}]，没有数的日子不列，不要写 0。绑定时先跑一次，和已有的数对不上不会保存"),
      accept_diff: z.boolean().optional().describe("和已有的数对不上，查清是脚本的口径才对时传 true：已有的数换成脚本的。换单位时：只是写法改了，数还是那些"),
      basis_changed: z.boolean().optional().describe("口径变了时传 true（换了单位，或者脚本按另一种算法，以前的数也没算错）：以前的数留着、不再和它们比，从现在起重新攒基准"),
      item: z.string().optional().describe("关联的事项 id"),
      context: z.string().optional().describe("关联的关注 id"),
      space: z.string().optional(),
      schedule: z.enum(["none", "hourly", "daily", "weekly"]).optional().describe("后台多久取一次；none 只在有人要时取"),
      baseline: z.number().optional().describe("固定的参照值；不传就和前几次的中位数比"),
      threshold: z.number().optional().describe("相对变化超过多少要告诉本人，0.3 表示 30%，默认 0.3"),
      direction: z.enum(["up-good", "down-good", "neutral"]).optional(),
      view: metricViewSchema.optional().describe("网页上怎么画：分维度的（新 / 旧）用 compare + compareBy，看构成用 pie，只要一个数用 number；不传是走势线"),
      status: z.enum(["active", "paused", "dropped"]).optional().describe("本人亲口说留下 active / 暂停 paused / 不要 dropped；后台运行不用传"),
    }),
    handler: async (ctx, a) => {
      const { getMetric, metricLessons } = await import("../../../context/metrics/metrics.ts");
      const { saveMetric } = await import("../../../context/metrics/script-take.ts");
      const { thresholdTrialText, trialThreshold } = await import("../../../context/metrics/trial.ts");
      if (a.item) {
        const item = await requireItem(ctx.app, a.item, ctx.userId, "write");
        await inScope(ctx, item.spaceId, "指标关联的事项", "items.edit");
      }
      if (a.context) {
        if (ctx.userId !== OWNER) throw new HttpError(403, "只有本人的指标能关联关注");
        await (await import("../listen.ts")).requireContext(ctx.app, a.context);
      }
      // The owner's own turn (or their tools, the web) defines it; anything else proposes it.
      const by = await ownTurn(ctx) ? ("owner" as const) : ("agent" as const);
      const prev = await getMetric(ctx.app, a.id ?? a.name);
      if (prev) await inScope(ctx, prev.spaceId, "指标", "metrics.edit");
      const spaceId = await writeSpace(ctx, a.space ?? prev?.spaceId, "metrics.edit");
      // A new proposal is held against the bar before it is made (data/metrics.ts METRIC_BAR).
      if (!prev && by === "agent" && ((a.schedule && a.schedule !== "none") || a.plan_ref)) {
        const { judgeMetricProposal, METRIC_BAR } = await import("../../../context/metrics/metrics.ts");
        const v = await judgeMetricProposal(ctx.app, { name: a.name, why: a.why ?? "", unit: a.unit ?? "", query: a.query ?? (a.script ? `预查库的脚本「${a.script.name}」` : ""), schedule: a.schedule ?? "none（观测计划里的，等上线后再定）", itemId: a.item ?? null });
        if (await getMetric(ctx.app, a.id ?? a.name)) throw new HttpError(409, "这个指标刚刚有了变化，请重新读取后再决定");
        await writeSpace(ctx, spaceId, "metrics.edit");
        if (a.item) await requireItem(ctx.app, a.item, ctx.userId, "write");
        if (v && !v.ok) throw new HttpError(409, `没有建这个指标（${v.why}）。${METRIC_BAR}这个数值得留的话记到事项的进展或工作文件里；本人让你做数据、报表时再按他要的定义。`);
      }
      const by30 = prev && !a.basis_changed && ((a.threshold !== undefined && a.threshold !== prev.threshold) || (a.baseline !== undefined && a.baseline !== prev.baseline))
        ? thresholdTrialText(prev, await trialThreshold(ctx.app, prev, { threshold: a.threshold ?? prev.threshold, baseline: a.baseline ?? prev.baseline })) : "";
      const { metric: m, note } = await saveMetric(ctx.app, {
        id: a.id, name: a.name, why: a.why, planRef: a.plan_ref, description: a.description, unit: a.unit, source: a.source, query: a.query,
        providerId: a.providerId, providerQuery: a.providerQuery, script: a.script, acceptDiff: a.accept_diff, basisChanged: a.basis_changed,
        itemId: a.item, contextId: a.context, spaceId,
        schedule: a.schedule, baseline: a.baseline, threshold: a.threshold, direction: a.direction, view: a.view, status: a.status,
      }, { by, runId: ctx.runId, userId: ctx.userId });
      const taking = by30 + (note || `采集：${m.schedule}${m.schedule === "none" ? "" : m.script ? "，后台到时间跑脚本取数" : "，后台到时间按查法取数"}。${m.script ? "" : "现在就有数的用 metric_record 记下。"}`);
      if (m.status !== "proposed") return `已${a.id ? "更新" : "保存"}指标「${m.name}」（${m.id}）：${m.status === "active" ? "在看" : m.status === "paused" ? "暂停" : "本人不要了，不再取数"}。${m.status === "dropped" ? "" : taking}`;
      const lessons = await can(ctx.app, ctx.userId, "metrics.view", m.spaceId) ? await metricLessons(ctx.app, { spaces: [m.spaceId] }) : "";
      return `已${a.id ? "更新" : "提议"}指标「${m.name}」（${m.id}）：放在数据页，本人想看时留下、改或不要，不会去问他；照样取数，变化不通知本人。${taking}${lessons ? `\n\n${lessons}` : ""}`;
    },
  });

  def({
    name: "metric_record",
    description: "记下指标的值（取数后调用）：每个点一个值，带时间（不传就是现在）和维度。和基线比变化超过门槛时，宿主会告诉本人（有规则处理了就不再提醒）、写进关联的关注和事项。",
    write: true,
    schema: z.object({
      metric: z.string().describe("指标 id 或名字"),
      points: z.array(z.object({ value: z.number(), at: z.string().optional().describe("数据所属的时间（ISO），例如昨天的日数据写昨天"), dims: dimsSchema, note: z.string().max(300).optional() })).min(1).max(200),
    }),
    handler: async (ctx, a) => {
      const { recordPoints, requireMetric, describeChange, dimsText } = await import("../../../context/metrics/metrics.ts");
      const m = await requireMetric(ctx.app, a.metric);
      await writeSpace(ctx, m.spaceId, "metrics.edit");
      const changes = await recordPoints(ctx.app, m.id, a.points, ctx.runId, { defaultItemId: !m.itemId && await ownTurn(ctx) ? (await turnLine(ctx, "items.operate"))?.id : undefined });
      const told = (c: typeof changes[number]) => m.status === "active" ? c.ruled ? "（超过门槛，已由本人的规则处理，没有另外提醒）" : c.fresh ? "（超过门槛，已告诉本人）" : "（还在门槛以外，越过那次已经告诉过本人）" : m.status === "proposed" ? "（超过门槛；指标还待本人确认，没有通知）" : "（超过门槛；指标暂停中，没有通知）";
      const lines = changes.map((c) => `${dimsText(c.dims)}${describeChange(m, c.change)}${c.change.flagged ? told(c) : ""}`);
      return `已记 ${a.points.length} 个点。${lines.length ? `\n${lines.join("\n")}` : ""}`;
    },
  });

  def({
    name: "metric_read",
    write: false,
    description: "读指标：不传 metric 列出能看的指标（可按 item / context 过滤）；传了给出定义、最近的点、和基线比的变化，chart=true 时附一段报表里能直接放的图（```chart 代码块，网页上画成图）。写数据报表、回答“这个功能上线后怎么样”时用。",
    schema: z.object({
      metric: z.string().optional(),
      item: z.string().optional(),
      context: z.string().optional(),
      days: z.number().int().min(1).max(365).optional().describe("看最近几天，默认 30"),
      dims: dimsSchema,
      chart: z.boolean().optional(),
    }),
    handler: async (ctx, a) => {
      const M = await import("../../../context/metrics/metrics.ts");
      if (a.metric) {
        const m = await M.requireMetric(ctx.app, a.metric);
        await space(ctx, m.spaceId);
        return M.metricText(ctx.app, m.id, { days: a.days, dims: a.dims, chart: a.chart });
      }
      const list = await M.listMetrics(ctx.app, { itemId: a.item, contextId: a.context, spaces: ctx.spaces });
      const lessons = await M.metricLessons(ctx.app, { spaces: ctx.spaces });
      if (!list.length) return `还没有指标。要看的数据先用 metric_define 定义（why 和查法写清），参考数据源目录和技能 observation-plan。${lessons ? `\n\n${lessons}` : ""}`;
      const state = (m: (typeof list)[number]) => (m.status === "paused" ? " · 暂停" : m.status === "proposed" ? " · 待本人确认" : "");
      return list.map((m) => `- ${m.id}「${m.name}」${m.unit ? `（${m.unit}）` : ""} · ${m.source || "来源没写"} · ${m.schedule}${m.itemId ? ` · 事项 ${m.itemId}` : ""}${state(m)}${m.why ? `\n  回答：${truncate(m.why, 120)}` : ""}`).join("\n") + `\n\n${await M.metricsSummary(ctx.app, list.slice(0, 30))}${lessons ? `\n\n${lessons}` : ""}`;
    },
  });
}

registerMetricTools();
