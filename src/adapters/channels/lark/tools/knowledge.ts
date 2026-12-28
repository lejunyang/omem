import "../knowledge/assignment.ts";
import { taskTool } from "../../../../kernel/tools/turn.ts";
import { requirePerm } from "../../../../kernel/identity/permissions.ts";
import { z } from "zod";
import { moduleDef } from "../../../../kernel/tools/registry.ts";
import { HttpError, slugify } from "../../../../core/util.ts";
import { writeSpace, inScope } from "../../../../kernel/tools/scope.ts";
import { getRun } from "../../../../kernel/agent/run/runs.ts";
import { beneficiaryFor } from "../../../../kernel/identity/run-subjects.ts";
import { findSpace } from "../../../../core/spaces.ts";

const def = moduleDef("lark");

export function registerLarkKnowledgeTools() {
  def({
    name: "lark_wiki_crawl",
    description:
      "按目录树读取飞书知识库：从一个知识库页面开始，读它和往下 depth 层的子页面（只读文档，表格等留链接），存为材料并交给整理。读的进度存在库里，重启后继续。action=start 开始（max_docs 总量上限，batch 每批篇数：给了 batch 就每读完一批暂停，等下次 continue，适合定时规则或 wake 一点点读完庞大的知识库；不给就在后台一直读完）；continue 继续暂停的爬取；stop 停止；status 列出全部爬取和进度。只在本人要读整个知识库或大目录时用；单篇文档和少量链接用 import_url。",
    write: true,
    schema: z.object({
      action: z.enum(["start", "continue", "stop", "status"]),
      url: z.string().optional().describe("start：知识库页面链接（/wiki/…）"),
      id: z.string().optional().describe("continue / stop：爬取 id（wc_…）"),
      space: z.string().optional(),
      depth: z.number().int().min(0).max(50).optional().describe("往下读几层子页面，默认按设置（通常 2）"),
      max_docs: z.number().int().min(1).max(100_000).optional(),
      batch: z.number().int().min(1).max(1000).optional(),
    }),
    handler: async (ctx, a) => {
      const w = await import("../docs/lark-wiki.ts");
      const show = (c: ReturnType<typeof w.crawlSummary>) =>
        `${c.id}《${c.rootTitle ?? c.root}》${{ running: "进行中", paused: "已暂停", done: "已完成", stopped: "已停止" }[c.status]}：读了 ${c.read} 篇，待读 ${c.queued}，失败 ${c.failed}，没读 ${c.skipped}（层数 ${c.depth}，上限 ${c.maxDocs}${c.batch ? `，每批 ${c.batch}` : ""}，空间 ${c.spaceId}）${c.errors.length ? `\n  最近的错误：${c.errors.join("；")}` : ""}`;
      if (a.action === "status") {
        const list = (await w.listCrawls(ctx.app)).filter((c) => !ctx.spaces || ctx.spaces.includes(c.spaceId));
        return list.length ? list.map(show).join("\n") : "还没有知识库爬取";
      }
      if (a.action === "start") {
        if (!a.url) throw new HttpError(400, "start 需要 url");
        return `已开始：${show(await w.startCrawl(ctx.app, { spaceId: await writeSpace(ctx, a.space), url: a.url, depth: a.depth, maxDocs: a.max_docs, batch: a.batch ?? null, by: ctx.spec ?? ctx.role }))}`;
      }
      if (!a.id) throw new HttpError(400, `${a.action} 需要 id`);
      await inScope(ctx, (await w.getCrawl(ctx.app, a.id)).spaceId, "知识库爬取");
      if (a.action === "stop") return `已停止：${show(await w.stopCrawl(ctx.app, a.id))}`;
      return `已继续：${show(await w.continueCrawl(ctx.app, a.id, { batch: a.batch, maxDocs: a.max_docs }))}`;
    },
  });

  def({
    name: "propose_knowledge_mapping", available: taskTool("kb-scout", "kb-scout"), readsOwnerData: true,
    description:
      "给一个飞书知识库提归属建议（只在给知识库分类的任务里用，kb 填任务里列出的 id）：map 归入已有空间（space）；create 新建空间（new_space：id、name、kind、description，几个知识库同一个领域就用同一个新空间）；ignore 不读；later 先放着（方向变了再看）。priority 决定每晚读的份额（high / normal / low），level 是读进来以后的初始关注程度（focus / normal / reference）。成员接下的任务只提交建议，等待目录管理人确认。全库任务按自动应用设置处理。",
    write: true,
    schema: z.object({
      kb: z.string().min(1).max(80),
      action: z.enum(["map", "create", "ignore", "later"]),
      space: z.string().optional().describe("map：已有空间的 id"),
      new_space: z
        .object({
          id: z.string().describe("小写字母、数字和连字符"),
          name: z.string(),
          kind: z.enum(["project", "topic", "learning"]).optional(),
          description: z.string().describe("一句话：这个空间放什么"),
        })
        .optional(),
      priority: z.enum(["high", "normal", "low"]).default("normal"),
      level: z.enum(["focus", "normal", "reference"]).default("normal"),
      reason: z.string().trim().min(1).max(500),
    }),
    handler: async (ctx, a) => {
      if (ctx.role !== "kb-scout" || !ctx.runId) throw new HttpError(403, "仅给知识库分类的角色可使用");
      const job = await getRun(ctx.app, ctx.runId);
      if (job.kind !== "kb-scout") throw new HttpError(403, "只有知识库归属任务可以提交建议");
      const ids = (job.input.kbIds as string[] | undefined) ?? [];
      if (!ids.includes(a.kb)) throw new HttpError(403, `知识库 ${a.kb} 不在本次任务里`);
      const k = await import("../docs/lark-knowledge.ts");
      const account = await k.scoutAccount(ctx.app, ctx.runId);
      if (account.userId !== beneficiaryFor(ctx) || account.userId !== ctx.userId)
        throw new HttpError(403, "知识库归属任务的账号不一致");
      let action = a.action;
      let target: string | undefined;
      let fresh: import("../docs/lark-knowledge.ts").NewSpace | undefined;
      if (action === "map") {
        if (!a.space) throw new HttpError(400, "map 要填 space（已有空间的 id）");
        target = await writeSpace(ctx, a.space, "sources.edit");
        const kind = (await findSpace(ctx.app, target))!.kind;
        if (kind === "repo") throw new HttpError(400, `空间 ${target} 是代码仓库，知识库不放进去；选别的空间或新建`);
      } else if (action === "create") {
        if (!a.new_space) throw new HttpError(400, "create 要填 new_space（id、name、kind、description）");
        if (!account.assigned && ctx.spaces !== null) throw new HttpError(403, "本次任务不能新建空间");
        await requirePerm(ctx.app, ctx.userId, "spaces.create");
        const parsed = k.newSpaceSchema.safeParse(a.new_space);
        if (!parsed.success) throw new HttpError(400, `new_space：${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`);
        fresh = parsed.data;
        const have = await findSpace(ctx.app, slugify(fresh.id));
        if (have && account.assigned && have.id !== account.spaceId) throw new HttpError(403, "请换一个新空间编号");
        if (have && have.name !== fresh.name) throw new HttpError(409, `空间 id ${have.id} 已经是「${have.name}」：要放进它就用 map，否则换一个 id`);
        if (have) {
          action = "map";
          target = await writeSpace(ctx, have.id, "sources.edit");
          fresh = undefined;
        }
      }
      if (account.assigned && target && target !== account.spaceId) throw new HttpError(403, "只能提议归入分配的空间");
      const r = await k.proposeMapping(ctx.app, a.kb, { action, space: target, newSpace: fresh, priority: a.priority, level: a.level, reason: a.reason }, { by: "kb-scout", runId: ctx.runId, assigned: account.assigned });
      const name = r.kb.name || a.kb;
      if (!r.applied) return !account.assigned && action === "later" ? `已记下：《${name}》先放着。` : `已记下对《${name}》的建议，等本人确认。`;
      return `已应用（本人开了自动应用）：《${name}》${r.kb.status === "mapped" ? `归入空间 ${r.kb.targetSpace}` : r.kb.status === "ignored" ? "不读" : "先放着"}${"error" in r && r.error ? `；目录暂时没读到（${r.error}），夜里会再试` : ""}。`;
    },
  });
}
