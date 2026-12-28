import { seqFilter } from "../../../core/seq.ts";
import { z } from "zod";
import { def } from "../../../kernel/tools/registry.ts";
import { getSource, sourceOutline } from "../store.ts";
import { requireReadable, sourceReadable } from "../../../kernel/identity/visibility.ts";
import { one } from "../../../core/db.ts";
import { chatCopies } from "../intake/chat-copies.ts";
import { readingPaceSchema, setReadingPace } from "../intake/reading-pace.ts";
import { retimeIngest } from "../jobs/ingest.ts";
import { beneficiaryFor, readersFor } from "../../../kernel/identity/run-subjects.ts";
import { OWNER } from "../../../core/users.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { truncate, HttpError } from "../../../core/util.ts";
import { resolveSource, visibleRefText } from "./resolve.ts";
import {
  LEVEL_LABELS, type Level, LEVELS, setNodeLevel, selectSources, setAttention, NOTE_KINDS, sourceNotes,
  removeSourceNote, addSourceNote, NOTE_LABELS, attentionRuleSchema, listAttentionRules, deleteAttentionRule,
  applyAttentionRulesToExisting, saveAttentionRule,
} from "../intake/attention.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { type TreeFilter, treeChildren, nodePath, catalog, chainOf } from "../catalog.ts";
import { inScope, space, writeSpace } from "../../../kernel/tools/scope.ts";
import { addRunEvent } from "../../../kernel/agent/run/runs.ts";
import { executionSchema } from "../../../kernel/agent/execution.ts";
import { checkProfile } from "../../../kernel/tools/turn.ts";
import { closedClassOf, closedClassRules } from "../../../kernel/modules/context-classes.ts";
import { hiddenPrivate } from "../../../kernel/identity/visibility/private.ts";

export function registerSourceOutlineTool() {
  def({
    name: "source_outline",
    write: false,
    description: "查看材料结构：Markdown 章节或代码符号（函数/类/类型）及其行号，用来决定读哪一段。",
    schema: z.object({ source: z.string(), space: z.string().optional() }),
    handler: async (ctx, a) => {
      const id = await resolveSource(ctx, a.source, a.space);
      await requireReadable(ctx.app, readersFor(ctx), id);
      const s = await getSource(ctx.app, id);
      const o = await sourceOutline(ctx.app, id);
      const lines = [`材料 ${s.id} · ${s.uri}`];
      if (o.symbols.length) lines.push(...o.symbols.map((y) => `- ${y.kind} ${y.qname}  L${y.line_start}-${y.line_end}${y.exported ? " (export)" : ""}  ${truncate(y.signature, 120)}`));
      else lines.push(...[...new Map(o.sections.map((c) => [c.path || c.title, c])).values()].map((c) => `- ${c.path || c.title}  L${c.line_start}-${c.line_end}`));
      return visibleRefText(ctx, lines.join("\n"));
    },
  });
}

const levelText = Object.entries(LEVEL_LABELS).map(([k, v]) => `${k}（${v}）`).join("、");

/**
 * A catalog listing for agents: one line per node, children indented. Sources of a subclass that is off
 * (src/kernel/modules/context-classes.ts) are left out like hidden ones, and folders holding only them with them.
 */
export async function catalogListing(ctx: ToolContext, spaceId: string, under: string, depth: number, given: TreeFilter, limit: number) {
  let f = given;
  if (closedClassRules("sources").length) {
    const hidden = new Set(given.hiddenSources);
    for (const r of (await catalog(ctx.app, spaceId)).rows.values()) if (closedClassOf("sources", r)) hidden.add(r.id);
    f = { ...given, hiddenSources: hidden };
  }
  // A readable child can keep a hidden parent in the tree. The parent's key or title may itself
  // identify the source, e.g. “from:<id>” for a document reached through a link in another one.
  const hiddenNodes = new Set<string>(), hiddenNames = new Set<string>();
  if (f.hiddenSources?.size && readersFor(ctx).length > 1) {
    const cat = await catalog(ctx.app, spaceId);
    for (const id of f.hiddenSources) {
      hiddenNodes.add(`from:${id}`);
      for (const key of chainOf(cat, id)) {
        const node = cat.nodes.get(key);
        if (node?.sourceId === id) hiddenNodes.add(key);
        if (node?.unnamed || node?.kind === "chat") hiddenNames.add(key);
      }
    }
  }
  const title = (node: { key: string; title: string }) => hiddenNames.has(node.key) ? node.key : node.title;
  const out: string[] = [];
  let head = `${spaceId} 顶层目录`;
  const walk = async (key: string, level: number) => {
    const r = await treeChildren(ctx.app, spaceId, key, f);
    if (key && key === under) {
      if (!r.path.length || hiddenNodes.has(key)) throw new HttpError(404, `目录里没有节点 ${key}（不带 under 先看顶层）`);
      head = `${spaceId} / ${r.path.filter(n => !hiddenNodes.has(n.key)).map(title).join(" / ")}`;
    }
    for (const n of r.nodes) {
      if (out.length >= limit) return;
      if (hiddenNodes.has(n.key)) {
        if (n.hasChildren) await walk(n.key, level);
        continue;
      }
      const lv = Object.entries(n.levels).filter(([k, v]) => v && k !== "normal").map(([k, v]) => `${LEVEL_LABELS[k as Level]} ${v}`).join("，");
      const set = n.level ? `〔${LEVEL_LABELS[n.level.level]}${n.level.by === "owner" ? "，本人定" : n.level.inherited ? "，随上级" : ""}${n.level.status === "rejected" ? "，本人否定过" : ""}〕` : "";
      const what = n.sourceId ? `材料 ${n.sourceId}${n.sourceKind ? ` ${n.sourceKind}` : ""}` : `${n.count} 份${lv ? `（${lv}）` : ""}`;
      out.push(`${"  ".repeat(level)}- ${n.key}「${title(n)}」${what}${n.sourceId && n.hasChildren ? `，下面 ${n.count - 1} 份` : ""}${n.notes ? `，标注 ${n.notes}` : ""}${n.uncaptured ? "（未采集）" : ""}${set}`);
      if (n.hasChildren && level + 1 < depth) await walk(n.key, level + 1);
    }
  };
  await walk(under, 0);
  return `${head}${out.length >= limit ? `（只列出前 ${limit} 个节点，用 under 往下看）` : ""}
${out.join("\n") || "（没有）"}`;
}

/** 精读只在本批读聊天时拿到调档工具。归档或权限筛掉的材料已从 readingTiers 剔除。 */
async function ingestChats(app: ToolContext["app"], runId: string | null) {
  const row = await one<{ input: string }>(app.db, "select input from runs where id=? and kind='ingest'", runId);
  if (!row) return [];
  const { sourceIds, readingTiers } = JSON.parse(row.input) as { sourceIds?: string[]; readingTiers?: Record<string, unknown> };
  return seqFilter(sourceIds ?? [], async id => (!readingTiers || Object.hasOwn(readingTiers, id))
    && await one(app.db, "select 1 from sources where id=? and kind='chat'", id));
}

/** 按会话找材料时，沿用共读的副本次序。精读只选本轮真正分到的那份。 */
async function paceSource(ctx: ToolContext, ref: string) {
  const { app, userId, runId } = ctx;
  const batch = ctx.role === "ingest" ? await ingestChats(app, runId) : undefined;
  const scope = ctx.writable ?? ctx.spaces;
  const direct = await one<{ id: string; spaceId: string }>(app.db,
    'select id, space_id as "spaceId" from sources where id=? and deleted_at is null', ref.replace(/^src:/, ""));
  let candidates = direct ? [direct] : await chatCopies(app, ref);
  if (!candidates.length) candidates = (await selectSources(app, { kind: "chat", chat_id: ref }, scope)).map(row => ({ id: row.id, spaceId: row.space_id }));
  for (const { id, spaceId } of candidates) {
    if ((batch && !batch.includes(id)) || (scope && !scope.includes(spaceId))) continue;
    if (await sourceReadable(app, userId, id)) return getSource(app, id);
  }
  if (batch) throw new HttpError(403, "精读只能调整这一轮正在读的材料");
  throw new HttpError(404, "找不到可读的聊天材料");
}

export function registerAttentionTools() {
  def({
    name: "set_reading_pace",
    available: async (app, _user, turn) => turn?.role !== "ingest" || (await ingestChats(app, turn.runId)).length > 0,
    description: "本人或成员要让一个会话这几天读快一点，或只盯某类动静时用。source 填材料 id 或聊天会话 id。tier 选 follow（跟）、normal（常规）、digest（汇总），reason 写一句理由。默认 24 小时，最长 168 小时。写了 condition 就只在新内容符合条件时立即精读，平时沿用原档位。手动固定优先。取消时只传 source 和 clear=true。",
    write: true,
    schema: readingPaceSchema.partial({ tier: true, reason: true }).extend({
      source: z.string().trim().min(1),
      clear: z.boolean().optional(),
    }),
    handler: async (ctx, a) => {
      const source = await paceSource(ctx, a.source);
      let pace = null;
      if (!a.clear) {
        if (!a.tier || !a.reason) throw new HttpError(400, "请指定临时档位 tier 和理由 reason");
        pace = { tier: a.tier, reason: a.reason, hours: a.hours, condition: a.condition };
      }
      const until = await setReadingPace(ctx.app, source, ctx.userId, ctx.runId, pace);
      await retimeIngest(ctx.app, source);
      return until ? `材料 ${source.id} 已设临时精读档位 ${a.tier}，${until} 到期。` : `已取消材料 ${source.id} 的临时精读设置。`;
    },
  });
  def({
    name: "set_source_attention",
    description:
      `给材料定关注程度：${levelText}。focus：本人工作依据、要重点看的材料，检索排在前面，整理时先读；normal：一般；reference：历史资料、背景，只要能检索到，排序靠后，不整理；ignore：没有信息量的（闲聊、通知刷屏、空模板）或这个空间不收的（和空间的范围、本人关心的事都对不上，如别人的转让帖、接龙、个人记录），不进检索、不整理。先按目录定：under 给目录节点 key（list_sources 看），整个子树连同以后进来的都按这一档，单份材料自己定过的档不变；再对例外的单份用 ids、会话（chat_id，含它所有月份的归档）或条件设。本人定过的、本人否定过的不会被你改。reason 写一句依据。`,
    write: true,
    schema: z.object({
      level: z.enum(LEVELS),
      reason: z.string().describe("一句话依据，如“空模板”“2024 年的旧方案，已被 v2 取代”"),
      ids: z.array(z.string()).max(500).optional(),
      chat_id: z.string().optional(),
      space: z.string().optional(),
      title_contains: z.string().optional(),
      wiki_path_contains: z.string().optional().describe("飞书知识库名或目录路径包含"),
      under: z.string().optional().describe("目录节点 key：给整个目录定级（含以后进来的），和 space 一起用"),
    }),
    handler: async (ctx, a) => {
      const by = ctx.actor === "user" ? "owner" : "agent";
      if (ctx.userId !== OWNER) {
        if (a.ids?.length !== 1 || a.under || a.chat_id || a.title_contains || a.wiki_path_contains) throw new HttpError(403, "成员只能按材料 ID 调整一份材料的关注程度");
        await requireReadable(ctx.app, ctx.userId, a.ids[0]);
        await inScope(ctx, (await getSource(ctx.app, a.ids[0])).spaceId, "材料", "sources.edit");
      }
      if (a.under) {
        const sp = await space(ctx, a.space);
        await inScope(ctx, sp, "目录定级", "sources.edit");
        const r = await setNodeLevel(ctx.app, sp, a.under, a.level, by, { reason: a.reason, runId: ctx.runId });
        const path = nodePath(await catalog(ctx.app, sp), a.under);
        if (ctx.runId && r.changed) await addRunEvent(ctx.app, ctx.runId, "status", { text: `目录「${path}」→ ${LEVEL_LABELS[a.level]}（${a.reason}）` });
        if (r.kept) return `目录「${path}」${"rejected" in r && r.rejected ? "的这一档本人否定过" : "是本人定的档"}，没改。`;
        return `目录「${path}」→ ${LEVEL_LABELS[a.level]}，下面 ${r.sources} 份材料的档随之更新（自己定过档的单份不变）。`;
      }
      const filter = { ids: a.ids, chat_id: a.chat_id, title_contains: a.title_contains, wiki_path_contains: a.wiki_path_contains, space: a.space ? await space(ctx, a.space) : undefined };
      if (!a.ids?.length && !a.chat_id && !a.title_contains && !a.wiki_path_contains) throw new HttpError(400, "给出 under、ids、chat_id、title_contains 或 wiki_path_contains 之一");
      // Not the sources of a subclass that is off (src/kernel/modules/context-classes.ts).
      const picked = await selectSources(ctx.app, filter, ctx.writable ?? ctx.spaces ?? null), hidden = await hiddenPrivate(ctx.app, ctx.userId, "source", picked.map((r) => r.id));
      const rows = picked.filter((r) => !closedClassOf("sources", r) && !hidden.has(r.id));
      if (!rows.length) return "没有符合条件的材料（或不在本次能改的空间里）。";
      const r = await setAttention(ctx.app, rows.map((x) => x.id), a.level, by, { reason: a.reason, runId: ctx.runId });
      if (ctx.runId) await addRunEvent(ctx.app, ctx.runId, "status", { text: `${LEVEL_LABELS[a.level]}：${rows.length} 份（${a.reason}）` });
      return `${rows.length} 份材料 → ${LEVEL_LABELS[a.level]}：改了 ${r.changed} 份${r.kept ? `，${r.kept} 份是本人定的，没动` : ""}。`;
    },
  });

  def({
    name: "annotate_source",
    description:
      "在材料上做标注，让以后读到、检索到它的人知道哪部分还能用：outdated（已过时：方案、数字、流程后来变了）、wrong（有误）、key（关键结论）、note（备注）、exclude（不检索：测试数据、粘贴的日志、与本空间无关的段落）。位置用 quote（照抄被标段落的开头，最稳，文档改版后也能找回）或 from/to 行号，都不填表示整份。过时和有误的写清以什么为准（ref：src:<材料id>#L起-L止、mem:<id> 或 [[页面]]），检索命中时会附上那几行。你的标注先按一半强度影响排序，本人确认后才完全生效；本人否定过的同一条不能再加。同一范围同一类重复标注会替换旧的。",
    write: true,
    schema: z.object({
      source: z.string(),
      kind: z.enum(NOTE_KINDS),
      from: z.number().int().min(1).optional(),
      to: z.number().int().min(1).optional(),
      quote: z.string().max(400).optional().describe("被标段落的原文（照抄开头即可），代替或校对 from/to"),
      note: z.string().max(500).describe("一句话：哪里过时、现在是什么，或为什么关键"),
      ref: z.string().optional().describe("以哪份材料为准"),
      remove: z.number().int().optional().describe("删除这条标注（标注 id，read_source 里能看到）"),
    }),
    handler: async (ctx, a) => {
      const id = await resolveSource(ctx, a.source);
      await requireReadable(ctx.app, ctx.userId, id);
      const s = await getSource(ctx.app, id);
      await inScope(ctx, s.spaceId, "材料标注", "sources.edit");
      const by = ctx.actor === "user" ? "owner" : "agent";
      if (a.remove) {
        if (!(await sourceNotes(ctx.app, id)).some(note => note.id === a.remove)) throw new HttpError(404, "材料上没有这条标注");
        await removeSourceNote(ctx.app, a.remove, by);
        return `已删除标注 #${a.remove}`;
      }
      const r = await addSourceNote(ctx.app, { sourceId: id, lineStart: a.from ?? null, lineEnd: a.to ?? a.from ?? null, quote: a.quote ?? null, kind: a.kind, note: a.note, ref: a.ref ?? null, by, runId: ctx.runId });
      if (r.kept) return "rejected" in r && r.rejected ? `本人否定过这段的同类标注（#${r.id}），不再加。` : `这段本人已经标过同类标注（#${r.id}），没改。`;
      return `已标注 #${r.id}：${s.title}${r.lineStart ? ` L${r.lineStart}${r.lineEnd && r.lineEnd !== r.lineStart ? `-${r.lineEnd}` : ""}` : "（整份）"} ${NOTE_LABELS[a.kind]}${by === "agent" ? "（待本人确认，先按一半强度生效）" : ""}`;
    },
  });

  def({
    name: "attention_rules",
    readsOwnerData: true,
    description:
      "关注程度的规则：新进来的材料按第一条命中的规则定级（本人或 Agent 手动定过的不受影响）。本人说“某个知识库 / 目录 / 群名下的都是历史资料”“周报模板都忽略”这类长期做法时用它，而不是只改这一次。action=list 看现有；save 新建或修改（id 不填为新建），conditions 和归档规则的条件写法相同（字段 title、uri、kind、channel、meta.wikiSpaceName、meta.wikiPath…）；delete 删除；apply 把规则用到已入库的材料上。",
    write: true,
    schema: z.object({
      action: z.enum(["list", "save", "delete", "apply"]),
      id: z.string().optional(),
      rule: attentionRuleSchema.omit({ spaceId: true }).partial({ description: true, enabled: true }).optional(),
      space: z.string().min(1).optional().describe("规则所属空间。没有全局权限时默认当前空间。"),
    }),
    handler: async (ctx, a) => {
      const global = await can(ctx.app, ctx.userId, "sources.levels.manage");
      const target = a.space ?? (global ? undefined : ctx.spaceId);
      if (target) await writeSpace(ctx, target, "sources.levels.edit");
      const rules = (await listAttentionRules(ctx.app)).filter(r => r.spaceId === target);
      if (a.action === "list") {
        return rules.length ? rules.map((r) => `- ${r.id} ${r.enabled ? "" : "（停用）"}${r.name} → ${LEVEL_LABELS[r.level]}：${JSON.stringify(r.conditions)}`).join("\n") : "还没有关注程度规则。";
      }
      if (a.id && !rules.some(r => r.id === a.id)) throw new HttpError(404, "这个范围内没有该分级规则");
      if (a.action === "delete") {
        if (!a.id) throw new HttpError(400, "缺 id");
        await deleteAttentionRule(ctx.app, a.id);
        return `已删除规则 ${a.id}`;
      }
      if (a.action === "apply") {
        const ids = target ? [target] : ctx.writable ?? ctx.spaces;
        if (ids) for (const id of ids) await inScope(ctx, id, "材料", "sources.edit");
        const r = await applyAttentionRulesToExisting(ctx.app, ids);
        return `查看了 ${r.checked} 份没人手动定过的材料，改了 ${r.changed} 份。`;
      }
      if (!a.rule) throw new HttpError(400, "缺 rule");
      const saved = await saveAttentionRule(ctx.app, { ...a.rule, spaceId: target }, a.id);
      return `已保存规则 ${saved.id}「${saved.name}」→ ${LEVEL_LABELS[saved.level]}。要用到已入库的材料上，再调用 action=apply。`;
    },
  });

  def({
    name: "digest_sources",
    description:
      "整理已经入库的存量材料（回溯的群、整批导入的知识库）：开一个后台整理任务，一批一批地做，不占这一轮。mode=triage：按标题和开头给材料分级（快，适合先过一遍几百上千份）；mode=digest：精读重点和一般材料，提炼成知识页、案例页，标出过时和关键段落，写必要的记忆（agent 填档案名时经验写成该档案的专属记忆，如值班排查的经验写给值班 Agent）。goal 写本人想得到什么。action=status 看进度，pause / resume / stop 控制，pace 改速度（parallel 同时几批、batch 每批几份、chars 每批附多少字正文）。材料多、本人嫌慢时调大 parallel：各批会分到这个角色配置过的不同模型上，满了的模型自动排队。只在本人要求整理一批材料时开。",
    write: true,
    schema: z.object({
      action: z.enum(["start", "status", "pause", "resume", "stop", "pace"]).default("start"),
      job_id: z.string().optional(),
      mode: z.enum(["triage", "digest"]).optional(),
      space: z.string().optional().describe("要整理的空间 ID。整理整个项目时只用空间限定范围"),
      title: z.string().max(80).optional().describe("一句话说清整理什么，显示在进度和通知里"),
      goal: z.string().optional().describe("本人想从这批材料里得到什么：要哪类知识、关心哪些问题、哪些可以不管"),
      agent: z.string().optional().describe("经验写给哪个 Agent 档案（必须存在）"),
      chat_id: z.string().optional(),
      title_contains: z.string().optional().describe("仅在用户要筛选材料标题时填写。标题必须包含这里的文字"),
      wiki_path_contains: z.string().optional(),
      kind: z.string().optional().describe("doc / chat / …"),
      level: z.enum(LEVELS).optional(),
      execution: executionSchema.optional().describe("这批整理用哪个 AI（本人指定，或按任务选型）；不给时按角色设置，满了自动换到角色的其他模型"),
      parallel: z.number().int().min(1).max(16).optional().describe("同时跑几批（默认 1）"),
      batch: z.number().int().min(1).max(300).optional().describe("每批最多几份（分级默认 150，整理默认 40）"),
      chars: z.number().int().min(10_000).max(600_000).optional().describe("整理时每批附上的正文字数（默认 15 万）"),
      after: z.string().optional().describe("等这个整理任务做完再开始（如先分级、再精读同一批材料）"),
    }),
    handler: async (ctx, a) => {
      const d = await import("../../memory/digest.ts");
      const userId = beneficiaryFor(ctx);
      const caller = { ...ctx, userId };
      const own = (id: string) => d.digestFor(ctx.app, userId, id, ctx.spaces);
      if (a.action === "status") return d.digestStatusText(ctx.app, a.job_id ? [await own(a.job_id)] : await d.digestsFor(ctx.app, userId, { spaces: ctx.spaces }));
      if (a.after) await own(a.after);
      if (a.action !== "start") {
        if (!a.job_id) throw new HttpError(400, "缺 job_id");
        await inScope(caller, (await own(a.job_id)).spaceId, "整理任务");
        if (a.action === "pace") return d.digestStatusText(ctx.app, [await d.updateDigestJob(ctx.app, userId, a.job_id, { parallel: a.parallel, batch: a.batch, chars: a.chars, after: a.after })]);
        const j = await d.setDigestStatus(ctx.app, userId, a.job_id, a.action === "resume" ? "active" : a.action === "pause" ? "paused" : "stopped");
        return d.digestStatusText(ctx.app, [j]);
      }
      if (!a.mode) throw new HttpError(400, "缺 mode（triage 或 digest）");
      const sp = await writeSpace(caller, a.space);
      if (a.agent) checkProfile(caller, a.agent);
      const job = await d.createDigestJob(ctx.app, userId, {
        mode: a.mode, space: sp, title: a.title, goal: a.goal ?? "", agent: a.agent, execution: a.execution, parallel: a.parallel, batch: a.batch, chars: a.chars, after: a.after,
        filter: { chat_id: a.chat_id, title_contains: a.title_contains, wiki_path_contains: a.wiki_path_contains, kind: a.kind, level: a.level },
      });
      return `已开整理任务 ${job.id}：${job.total} 份材料，已做过 ${job.done} 份。${job.status === "done" ? "没有要做的。" : `已排队 ${job.body.parallel ?? 1} 批，进度用 action=status 看。`}`;
    },
  });

  def({
    name: "digest_results",
    description: "整理存量材料时，给这一批里的每份材料交一个结果：wrote 记下了东西（写了页面、提名、标注、记忆或调了关注程度）；nothing 看过，没什么可记；unread 没读完，留到下一批。可以分几次交，交了的不会再读第二遍；没交的按没读完算。",
    write: true,
    schema: z.object({ results: z.array(z.object({ source_id: z.string(), result: z.enum(["wrote", "nothing", "unread"]) })).min(1).max(300) }),
    handler: async (ctx, a) => {
      if (ctx.role !== "distiller" || !ctx.runId) throw new HttpError(403, "只有整理存量材料的批次能交逐份结果");
      return (await import("../../memory/digest.ts")).recordDigestResults(ctx.app, ctx.runId, a.results);
    },
  });
}
