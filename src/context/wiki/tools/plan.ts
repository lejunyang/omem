import { seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import { requirePersonalTask } from "../../../kernel/runs/member-maintenance.ts";
import { isToolOwner } from "../../../kernel/identity/tools.ts";
import { taskTool } from "../../../kernel/tools/turn.ts";
import { def as coreDef, moduleDef } from "../../../kernel/tools/registry.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun, setRunOutput } from "../../../kernel/agent/run/runs.ts";
import { knownKind } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { LEVELS } from "../../sources/intake/attention.ts";
import { inScope } from "../../../kernel/tools/scope.ts";
import { checkPlan } from "../outline/planning.ts";
import { checkDomains, domainSchema } from "../planning/domains.ts";
import { skippedSchema } from "../outline/schema.ts";
import { checkSlug } from "../pages/storage.ts";
import { matchesShelved } from "../pages/near.ts";
import { listShelved } from "../pages/shelved.ts";
import { isWikiKnowledgePage } from "../pages/kind.ts";
import { FACT_KINDS } from "../verify.ts";

// The wiki module's hand-in tools (src/context/wiki/module.ts).
const def = moduleDef("wiki");

export function registerWikiPlanTools() {
  def({
    name: "submit_plan",
    description: "提交 Wiki 目录计划（只在规划任务中使用）。每页写清用户问题和调查入口，宿主随后按计划逐页安排写作。",
    write: true,
    schema: z.object({
      pages: z
        .array(
          z.object({
            slug: z.string(),
            title: z.string(),
            kind: z.string().min(1).describe("和 write_page 的 kind 相同；目录说明页用 index，解决过的问题用 case"),
            asks: z.array(z.string()).optional().describe("这页的 3–6 条用户问法，交给写作者核对后写入"),
            question: z.string().describe("这页要回答的用户问题"),
            outline: z.string().describe("计划的讲解路线：用哪个真实例子、按什么顺序讲"),
            entry_points: z.array(z.string()).describe("调查入口：文件路径、符号或文档"),
            section: z.string().optional().describe("目录中的分组名；空间有目录提纲时写栏目 id，必填"),
            who: z.string().max(300).optional().describe("谁会带着什么问题来找这一页，一句话；空间有目录提纲时必填"),
            domain: z.string().trim().min(1).max(90).optional().describe("归哪项业务，填本次 domains 中的 name"),
            overlap: z
              .object({
                pages: z.array(z.string()).min(1).describe("相关空间里同主题的页面，写成 空间:路径"),
                decision: z.literal("write-here").describe("仍在本空间写这一页（链接过去的主题不放进 pages，写进 reuse）"),
                reason: z.string().describe("为什么本空间还要一页：讲的是本空间特有的哪一部分，和那边怎么分工"),
              })
              .optional()
              .describe("相关空间已有同主题页面时必填"),
          }),
        )
        .describe("要新写或重写的页面；现有页面已经够用、这次只移动或不用动时传空数组"),
      domains: z.array(domainSchema).max(100).optional().describe("整库调查得出的业务、别名、范围、归属、原始目录和还要查什么"),
      reuse: z
        .array(z.object({ topic: z.string(), page: z.string().describe("相关空间的页面，空间:路径"), reason: z.string() }))
        .optional()
        .describe("相关空间已经写过、本空间不再写而是链接过去的主题；index 里用 [[空间:路径|标题]] 链接"),
      skipped: skippedSchema.optional().describe("看过、决定不单独写成页面的主题，每个写去向和理由"),
    }),
    handler: async (ctx, a) => {
      if (!ctx.runId) throw new HttpError(400, "只能在规划运行中提交");
      // The same topic already written in a related space: the plan says whether to link there or why to write here (wiki/checks.ts).
      const { sameTopicElsewhere } = await import("../checks.ts");
      const run = await getRun(ctx.app, ctx.runId);
      const target = run.spaceId ?? ctx.spaceId;
      if (new Set(a.pages.map(p => p.slug)).size !== a.pages.length) throw new HttpError(400, "同一页面在计划中只能出现一次");
      if (run.kind === "wiki-plan") {
        const scopes = Array.isArray(run.input.readSpaces) ? run.input.readSpaces as string[] : [target];
        await checkDomains(ctx.app, ctx.userId, target, scopes.filter(s => !ctx.spaces || ctx.spaces.includes(s)), a.domains ?? [], a.pages);
      }
      for (const page of a.pages) {
        checkSlug(page.slug);
        if (!knownKind(target, page.kind)) throw new HttpError(400, "未注册的页面类型：" + page.kind);
      }
      const notes: string[] = [];
      if (run.kind === "wiki-plan") {
        const shelved = await listShelved(ctx.app, ctx.userId, target);
        const named = !!run.input.focus && !run.input.auto && !(run.input.sourceIds as string[] | undefined)?.length;
        a.pages = a.pages.filter(p => {
          if (!isWikiKnowledgePage(target, p.slug, p.kind) || !matchesShelved(shelved, p.slug, p.title)) return true;
          notes.push(`${p.slug}：${named ? "有一页收起了，恢复它可能更快" : "这页已经收起"}`);
          return named;
        });
      }
      checkPlan(ctx.app, target, a.pages);
      const unexplained = (await seqMap(a.pages
        .filter((p) => !p.overlap && p.kind !== "index"), async (p) => ({ p, same: await sameTopicElsewhere(ctx.app, target, p.title, ctx.spaces) })))
        .filter((x) => x.same.length);
      if (unexplained.length)
        throw new HttpError(
          400,
          `计划没有收下：这些页面在相关空间已有同主题的页面，先读那边的页面再决定——同一件事就从 pages 里去掉、写进 reuse 链接过去；本空间确实要另写（讲本空间特有的部分）就在这一页的 overlap 里写明理由：\n${unexplained.map((x) => `- ${x.p.slug}「${x.p.title}」：${x.same.map((s) => `${s.space}:${s.slug}「${s.title}」`).join("、")}`).join("\n")}`,
        );
      await setRunOutput(ctx.app, ctx.runId, { plan: a.pages, reuse: a.reuse?.length ? a.reuse : undefined,
        skipped: a.skipped?.length ? a.skipped : undefined, domains: a.domains?.length ? a.domains : undefined });
      const receipt = `${a.pages.length ? `已收到 ${a.pages.length} 页的计划` : "已收到：这次没有要写的页面"}${a.reuse?.length ? `；${a.reuse.length} 个主题链接到相关空间` : ""}${a.skipped?.length ? `；${a.skipped.length} 个主题不单独写` : ""}`;
      return [receipt, ...notes].join("\n");
    },
  });

  def({
    name: "submit_page_check",
    description:
      "交核对结论（只在核对 Wiki 页面草稿时用）：逐条列出草稿里站不住的地方，每条写原句、问题、依据。没有问题就传空的 findings。再调用会整份替换。",
    write: true,
    schema: z.object({
      findings: z
        .array(
          z.object({
            quote: z.string().describe("草稿里有问题的那一句（原文摘录，够定位即可）"),
            kind: z
              .enum(["cite", "code", "negative", "duplicate", "conflict", "wording", "hedge", "unsure", "log", "length", "offtopic", "other"])
              .describe("cite 论断和它贴的引用对不上；code 流程、步骤、字段和代码不符；negative “没有/未取得/找不到”这类说法不属实；duplicate 相关空间已有同主题页面，应链接过去；conflict 和本空间或相关空间已有页面说法冲突；wording 写了整理过程或写给审稿人的话；hedge 结论上堆“可能”“以实际为准”“建议进一步确认”这类退路；unsure 没查清、拿不准的内容写进了页面（含“待确认”小节），应从页面拿掉、变成问本人的问题；log 某天谁说了什么、沟通流水、临时安排、个人待办这类记录，应提炼成结论或移出 Wiki；length 太长或一页不止回答一个问题，要拆；offtopic 这段对回答这页的问题没有用，应删掉或挪到别的页；other"),
            impact: z.enum(["wrong", "ref", "gap"]).optional().describe("kind 是 cite / code / negative / conflict 时必填。wrong 说法本身错了，照着做或照着答会出错；ref 说法对，只是引用的行、版本或出处没对准；gap 说法对，少写了条件或例外"),
            problem: z.string().describe("一句话：哪里不对"),
            basis: z.string().describe("依据：材料行（src:<id>#L起-L止）、代码位置、页面路径（空间:路径），或你查过的地方"),
            fix: z.string().optional().describe("怎么改（wording / hedge 给出改后的句子）"),
            question: z.string().max(500).optional().describe("kind=unsure 时：要问本人的那个问题，一句话，本人答了就能补进页面"),
          }),
        )
        .describe("没有问题传 []"),
      summary: z.string().optional().describe("一两句总评"),
    }),
    handler: async (ctx, a) => {
      const me = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      // A page being written (wiki/verify.ts), or a published one the nightly audit picked (quality/audit.ts).
      if (!me || !["wiki-write", "quality-audit", "wiki-sweep"].includes(me.kind) || me.status !== "running") throw new HttpError(400, "submit_page_check 只在核对 Wiki 页面时用");
      const vague = a.findings.flatMap((f, i) => (FACT_KINDS.has(f.kind) && !f.impact ? [i + 1] : []));
      if (vague.length) throw new HttpError(400, `第 ${vague.join("、")} 条没写 impact：说法本身错了填 wrong，说法对、只是引用没对准填 ref，说法对、少写了条件填 gap。补上再整份提交。`);
      await setRunOutput(ctx.app, me.id, { pageCheck: { findings: a.findings, summary: a.summary } });
      return a.findings.length ? `已交 ${a.findings.length} 个问题，会交回写作者修改。` : "已记下：这一版没有问题。";
    },
  });
}

// The core quality-audit uses the shared checker even when Wiki is disabled.
export function registerLevelCheckTool() {
  coreDef({
    name: "submit_level_check",
    available: taskTool("wiki-checker", "quality-audit"),
    description: "定级抽检交结论：对 / 不对（给出建议级别和理由）/ 看不出来。只记录，不改级别。",
    write: true,
    schema: z.object({
      verdict: z.enum(["ok", "wrong", "unchecked"]),
      suggestedLevel: z.enum(LEVELS).optional(),
      reason: z.string().trim().min(1).max(2000),
    }),
    handler: async (ctx, a) => {
      const me = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      const target = me?.output.levelTarget as { spaceId: string; target: string } | null;
      if (!me || me.kind !== "quality-audit" || me.status !== "running" || ctx.role !== "wiki-checker" || !target)
        throw new HttpError(400, "只能在定级核对步骤中提交");
      if (!isToolOwner(ctx.userId)) {
        const task = await requirePersonalTask(ctx.app, me.id, "quality-audit");
        if (task.spaceId !== target.spaceId) throw new HttpError(403, "只能核对个人任务指定的材料");
      }
      await inScope(ctx, target.spaceId, "定级抽检");
      if (a.verdict === "wrong" && !a.suggestedLevel) throw new HttpError(400, "不对时要给出建议级别");
      await setRunOutput(ctx.app, me.id, { levelCheck: a });
      return "已记录定级核对结论；建议由本人复核。";
    },
  });
}
