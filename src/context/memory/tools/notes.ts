import { seqFilter, seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import { def as coreDef, moduleDef } from "../../../kernel/tools/registry.ts";
import { refs } from "../../../kernel/tools/refs.ts";
import { writeSpace, canRead, inScope, space } from "../../../kernel/tools/scope.ts";
import { logRejection, formatProblems, similarMemories, checkMemory, markReviewed } from "../quality.ts";
import { HttpError, truncate, now } from "../../../core/util.ts";
import { normalizeFolder, folderProblems, ensureFolder, moveMemories, moveMemoriesInTransaction, folderTreeText, relocateFolder, removeFolder } from "../folders.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { isHiddenPrivate, requireOwnSpace } from "../../../kernel/identity/visibility/private.ts";
import { getRun } from "../../../kernel/agent/runs/read.ts";
import { beneficiaryFor, readersFor, runUser } from "../../../kernel/identity/run-subjects.ts";
import { remember, getMemory, rememberInTransaction, supersedeInTransaction, retract } from "../store.ts";
import { relatedIds } from "../../../core/spaces.ts";
import { memoryProblems, provenance } from "./validation.ts";
import { ownProfile, checkProfile } from "../../../kernel/tools/turn.ts";
import { one, run, tx } from "../../../core/db.ts";
import { refreshAnchors } from "../../sources/links/cite-anchors.ts";
import { noteVersion } from "../../sources/intake/attention.ts";
import { record } from "../../shared/batch-results.ts";

/** A memory this call may read or change by its id; one kept from it (仅私下) is as missing as an unknown id. */
async function memoryFor(ctx: ToolContext, id: string) {
  const m = await getMemory(ctx.app, id);
  await inScope(ctx, m.spaceId, "记忆");
  if (await isHiddenPrivate(ctx.app, ctx.userId, "memory", id)) throw new HttpError(404, `记忆不存在：${id}`);
  return m;
}

export function registerMemoryTools() {
  const def = moduleDef("memory");
  def({
    name: "remember",
    description:
      "保存一条新记忆：一句可复用的结论（事实、约定、偏好、做法、人物信息、决定），写清主语、对象、时间和数字。不记事件经过、材料摘要、你这次做了什么，也不记“无法确认/不能证明”式的不确定内容（那是事项）。写入前会自动检查：太长、免责式、无来源、与已有记忆重复的会被拒绝并说明原因。已有同主题记忆要更正时用 supersede。",
    write: true,
    schema: z.object({
      content: z.string(),
      asks: z.array(z.string()).optional().describe("用户会怎样问这条记忆；每条 4–80 字，最多 5 条，自动修剪；经验和知识建议 0–3 条"),
      kind: z.enum(["fact", "agreement", "preference", "experience", "person", "decision"]),
      subject: z.string().optional().describe("主题/对象，如“项目A 预算”“张三”"),
      source_refs: refs,
      valid_from: z.string().optional().describe("ISO 时间，事实开始生效的时间（不填为现在）"),
      tags: z.array(z.string()).optional().describe("可选标签：只给跨目录的人、项目、时期用；领域归属用 folder"),
      folder: z.string().optional().describe("放进哪个记忆目录，如“工作/项目A/发布”：这条属于哪个领域。先 list_memory_folders 看已有目录，选最具体的那个；拿不准就不填，之后整理时归档"),
      folder_description: z.string().optional().describe("folder 是新目录时必填：一句话说明这里放哪一类记忆"),
      scope: z.enum(["shared", "agent"]).optional().describe("agent：这条经验/偏好只属于当前正在运行的 Agent 档案自己（不能用来指定别的档案；档案内写 experience/preference 默认即 agent）；shared：所有档案共享"),
      /** A specific spec to teach, used by the main assistant which has no spec of its own. */
      agent: z.string().optional().describe("主助手教某个指定档案或内置角色（如 reviewer）时填它的名字（必须存在）；正在档案或角色内运行时不要填，scope=agent 即指自己"),
      space: z.string().optional(),
      distinct_from: z.array(z.string()).optional().describe("上一次调用列出的相近记忆里，你核对后确认说的是另一件事的那些 id（全部列出才会写入）"),
    }),
    handler: async (ctx, a) => {
      const spaceId = await writeSpace(ctx, a.space);
      await requireOwnSpace(ctx.app, spaceId, a.source_refs ?? []);
      const problems = await memoryProblems(ctx, { spaceId, kind: a.kind, content: a.content, subject: a.subject, sourceRefs: a.source_refs });
      if (problems.length) {
        await logRejection(ctx.app, spaceId, { tool: "remember", kind: a.kind, content: a.content }, problems, provenance(ctx));
        throw new HttpError(422, formatProblems(problems));
      }
      const folder = normalizeFolder(a.folder);
      const misfiled = ctx.actor === "agent" ? await folderProblems(ctx.app, spaceId, folder, a.folder_description) : [];
      if (misfiled.length) throw new HttpError(422, `还没写入：目录有问题——\n${misfiled.map((p) => `- ${p}`).join("\n")}\n不确定放哪就不填 folder。`);
      // Whose procedural memory this is: the running spec or role, or a named profile the main
      // assistant is teaching. experience/preference written inside a spec default to it (a
      // built-in role only with scope=agent: ingest records the owner's preferences, shared);
      // everything else is shared unless scope=agent (or agent=…) is given.
      const procedural = a.kind === "experience" || a.kind === "preference";
      let agentForMemory: string | null = null;
      if (a.scope === "agent" || a.agent || (a.scope === undefined && procedural && ctx.spec)) {
        const wanted = a.agent ?? ownProfile(ctx);
        if (wanted) agentForMemory = checkProfile(ctx, wanted);
      }
      // Near neighbours first: the writer decides whether this restates, corrects or differs from
      // what is already there. Only agents are stopped; the owner writes as they like.
      if (ctx.actor === "agent" && await can(ctx.app, ctx.userId, "memories.view", spaceId)) {
        const { memoriesNearWrite } = await import("../passive.ts");
        const near = (await memoriesNearWrite(ctx.app, { viewer: ctx.userId, spaceId, content: a.content, subject: a.subject, agent: agentForMemory })).filter((x) => !a.distinct_from?.includes(x.id));
        if (near.length) {
          const subjects = [...new Set(near.map((x) => x.subject).filter(Boolean))];
          const tags = [...new Set(near.flatMap((x) => x.tags ?? []))];
          throw new HttpError(
            409,
            `还没写入：同一空间里有相近的记忆，先逐条核对——\n${near.map((x) => `- ${x.id} [${x.kind}${x.folder ? `，目录 ${x.folder}` : ""}] ${x.subject ? x.subject + "：" : ""}${x.content}（${x.validFrom?.slice(0, 10) ?? "?"} 起）`).join("\n")}\n\n` +
              "- 说的是同一件事、但有变化（改期、换人、改数字）：supersede(memory_id=…) 更正那一条，不要另写。\n" +
              "- 已有的已经说清楚了：不用写。\n" +
              `- 确实是另一件事：再调用 remember，distinct_from 填 ${JSON.stringify(near.map((x) => x.id))}。` +
              (subjects.length || tags.length ? `\n写的时候沿用已有的叫法${subjects.length ? `（主题：${subjects.join("、")}` : "（"}${tags.length ? `${subjects.length ? "；" : ""}标签：${tags.join("、")}` : ""}），同一个人、项目不要换名字。` : ""),
          );
        }
      }
      const m = await remember(ctx.app, {
        spaceId,
        kind: a.kind,
        subject: a.subject,
        content: a.content,
        sourceRefs: a.source_refs,
        validFrom: a.valid_from,
        createdBy: ctx.actor,
        ...provenance(ctx),
        tags: a.tags,
        asks: a.asks,
        folder,
        agent: agentForMemory,
        // Preferences belong to the person who stated them; facts are shared knowledge of the space.
        userId: a.kind === "preference" ? ctx.userId : null,
      });
      if (folder) await ensureFolder(ctx.app, spaceId, folder, a.folder_description ?? "", ctx.actor === "user" ? "user" : "agent");
      const others = await seqFilter(await relatedIds(ctx.app, spaceId), async id => await canRead(ctx, id) && await can(ctx.app, ctx.userId, "memories.view", id));
      const alike = await similarMemories(ctx.app, others, a.content, a.subject, 3, ctx.userId);
      const hint = alike.length
        ? `\n相关空间里有相近的记忆：${alike.map((x) => `${x.id}（${x.space_id}）「${truncate(x.content, 60)}」`).join("；")}。如果说的是同一件事且两边结论不同，以有材料依据的为准，在当前空间更正；两边都需要的约定，可以只留一处并在页面里链接。`
        : "";
      return `已记住 ${m.id}${m.agent ? `（仅 ${m.agent} 使用）` : ""}${folder ? `，放在「${folder}」` : "（未放目录，整理时归档）"}${hint}`;
    },
  });

  def({
    name: "supersede",
    description: "用新内容更正一条现有记忆：旧记忆保留并标记为已被替代，新记忆生效。适用于纠正、改期、改预算、换负责人等。新内容同样要通过写入检查。",
    write: true,
    schema: z.object({
      memory_id: z.string(),
      content: z.string(),
      asks: z.array(z.string()).optional().describe("不填沿用旧版本问法；填了则替换，[] 清空；最多 5 条，每条 4–80 字"),
      reason: z.string().optional(),
      source_refs: refs,
      valid_from: z.string().optional(),
      folder: z.string().optional().describe("不填沿用旧记忆的目录；要换目录时填已有目录"),
    }),
    handler: async (ctx, a) => {
      const old = await memoryFor(ctx, a.memory_id);
      await requireOwnSpace(ctx.app, old.spaceId, a.source_refs ?? []);
      const folder = a.folder === undefined ? undefined : normalizeFolder(a.folder);
      const misfiled = folder !== undefined && ctx.actor === "agent" ? await folderProblems(ctx.app, old.spaceId, folder) : [];
      if (misfiled.length) throw new HttpError(422, `还没更正：目录有问题——\n${misfiled.map((p) => `- ${p}`).join("\n")}\n新目录先用 organize_memories 建好并写说明，或不填 folder 沿用原目录。`);
      const problems = await memoryProblems(ctx, { spaceId: old.spaceId, kind: old.kind, content: a.content, subject: old.subject, sourceRefs: a.source_refs, replacing: old.id });
      if (problems.length) {
        await logRejection(ctx.app, old.spaceId, { tool: "supersede", kind: old.kind, content: a.content }, problems, provenance(ctx));
        throw new HttpError(422, formatProblems(problems));
      }
      const m = await tx(ctx.app.db, async () => {
        const next = await supersedeInTransaction(ctx.app, old.id, { content: a.content, asks: a.asks, sourceRefs: a.source_refs, validFrom: a.valid_from, createdBy: ctx.actor, reason: a.reason, ...provenance(ctx) });
        if (folder !== undefined && folder !== next.folder) await moveMemoriesInTransaction(ctx.app, next.spaceId, [next.id], folder, ctx);
        return next;
      });
      await ctx.app.emit({ type: "changed", entity: "memory", id: m.id, spaceId: m.spaceId });
      return `已更正：${a.memory_id} → ${m.id}`;
    },
  });

  def({
    name: "review_memories",
    description:
      "记忆复核：对任务里列出的每条记忆给出结论。keep：可复用、有来源支撑；rewrite：有价值但写法不对，给出改好的一句话（会作为新版本替代旧的）；split：一条里塞了几条互相独立的结论，在 contents 里分别写好（第一条替代原记忆，其余新建，来源沿用）；retract：不是记忆（事件流水、摘要、免责式、无来源推测、重复），撤回；unsure：读了来源仍判断不了，原样留着。每条都要写简短理由。可以分几次交，交了的马上生效；这次没交的留到下一批。",
    write: true,
    schema: z.object({
      verdicts: z.array(
        z.object({
          memory_id: z.string().describe("记忆 id（m_…）或对比运行提案 id（sw_…）"),
          verdict: z.enum(["keep", "rewrite", "split", "retract", "unsure"]),
          reason: z.string(),
          content: z.string().optional().describe("rewrite 时的新内容"),
          contents: z.array(z.string()).optional().describe("split 时拆出的各条，每条一句"),
        }),
      ),
    }),
    handler: async (ctx, a) => {
      const out: string[] = [];
      if (ctx.role !== "memory-reviewer" || !ctx.runId) throw new HttpError(403, "只有记忆复核任务能提交结论");
      const batch = await getRun(ctx.app, ctx.runId);
      if (batch.kind !== "memory-review" || batch.status !== "running" || !batch.spaceId || await runUser(ctx.app, batch.id) !== ctx.userId)
        throw new HttpError(403, "本次运行不能提交记忆复核结论");
      await inScope(ctx, batch.spaceId, "记忆");
      // Rewrites following erasure have their own explicit list, never a general review batch.
      const rewriting = Array.isArray(batch.input.erased) ? new Set(batch.input.erased) : null;
      const reviewer = provenance(ctx);
      const { erasedVerdict } = await import("../../erasure/memories.ts");
      for (const v of a.verdicts) {
        try {
          const pending = rewriting ? rewriting.has(v.memory_id) : await one(ctx.app.db,
            "select 1 from batch_results where task='memory-review' and target=? and run_id=? and space_id=? and result='reading'",
            v.memory_id, batch.id, batch.spaceId);
          if (!pending) {
            out.push(`${v.memory_id} 不在本批待复核清单中，跳过`);
            continue;
          }
          if (v.memory_id.startsWith("sw")) {
            const verdict = v.verdict === "split" ? "rewrite" : v.verdict === "unsure" ? "unclear" : v.verdict;
            const result = await run(ctx.app.db, "update shadow_writes set verdict = ?, verdict_note = ? where id = ? and space_id = ? and verdict is null and tool in ('remember','supersede')", verdict, v.reason, v.memory_id, batch.spaceId);
            if (!result.changes) { out.push(`${v.memory_id} 已不是待复核的提案，跳过`); continue; }
            await record(ctx.app, ctx.runId, v.memory_id, ({ keep: "fine", rewrite: "changed", split: "changed", retract: "withdrawn", unsure: "unsure" } as const)[v.verdict]);
            out.push(`${v.memory_id} ${v.verdict}`);
            continue;
          }
          const m = await memoryFor(ctx, v.memory_id);
          if (m.spaceId !== batch.spaceId || m.status !== "active" || (!rewriting && m.createdBy === "user")) {
            out.push(`${m.id} 已不需要复核，跳过`);
            continue;
          }
          const erased = await erasedVerdict(ctx.app, m.id, v, rewriting ? batch.id : null);
          if (erased) { out.push(erased); continue; }
          if (v.verdict === "split" || v.verdict === "rewrite") {
            const split = v.verdict === "split";
            const parts = (split ? v.contents ?? [] : [v.content ?? ""]).map(c => c.trim()).filter(Boolean);
            if (!split && !parts.length) {
              out.push(`${m.id} 改写要在 content 里给出正文，请补全后再交`);
              continue;
            }
            if (split && (parts.length < 2 || new Set(parts).size !== parts.length)) {
              out.push(`${m.id} 拆分要在 contents 里给出至少两条不重复的结论，请改好后再交`);
              continue;
            }
            const bad = (await seqMap(parts, (c) => checkMemory(ctx.app, { spaceId: m.spaceId, kind: m.kind, content: c, subject: m.subject, sourceRefs: m.sourceRefs, replacing: m.id }))).find((p) => p.length);
            if (bad) {
              out.push(`${m.id} ${split ? "拆分后有一条" : "改写"}未通过检查：${bad.map((p) => p.code).join(",")}；请换个写法或 retract`);
              continue;
            }
            const ids = await tx(ctx.app.db, async () => {
              const base = { sourceRefs: m.sourceRefs, createdBy: "agent" as const, ...reviewer };
              const first = await supersedeInTransaction(ctx.app, m.id, { ...base, content: parts[0] });
              await markReviewed(ctx.app, m.id, "rewrite", split ? `拆成 ${parts.length} 条：${v.reason}` : v.reason, reviewer);
              const saved = [first.id];
              if (split) {
                // Every part belongs to the original person and keeps their explicit privacy choice.
                const scope = (await one<{ user_id: string | null; visibility: string; visibility_by: string | null; visibility_at: string | null }>(ctx.app.db,
                  "select user_id, visibility, visibility_by, visibility_at from memories where id = ?", first.id))!;
                for (const content of parts.slice(1)) {
                  const n = await rememberInTransaction(ctx.app, { ...base, spaceId: m.spaceId, kind: m.kind, subject: m.subject, content, agent: m.agent, tags: m.tags, folder: m.folder, userId: scope.user_id });
                  await run(ctx.app.db, "update memories set visibility = ?, visibility_by = ?, visibility_at = ? where id = ?", scope.visibility, scope.visibility_by, scope.visibility_at, n.id);
                  saved.push(n.id);
                }
              }
              for (const id of saved) await markReviewed(ctx.app, id, "keep", split ? "复核拆分出的一条" : "复核改写的新版本", reviewer);
              await record(ctx.app, ctx.runId, m.id, "changed", "");
              return saved;
            });
            for (const id of ids) await ctx.app.emit({ type: "changed", entity: "memory", id, spaceId: m.spaceId });
            out.push(split ? `${m.id} 已拆成 ${ids.join(", ")}` : `${m.id} → ${ids[0]} 已改写`);
          } else if (v.verdict === "retract") {
            await retract(ctx.app, m.id, `复核：${v.reason}`);
            await markReviewed(ctx.app, m.id, "retract", v.reason, reviewer);
            await record(ctx.app, ctx.runId, m.id, "withdrawn");
            out.push(`${m.id} 已撤回`);
          } else if (v.verdict === "unsure") {
            await markReviewed(ctx.app, m.id, "unclear", v.reason, reviewer);
            await record(ctx.app, ctx.runId, m.id, "unsure");
            out.push(`${m.id} 拿不准，原样留着`);
          } else {
            await markReviewed(ctx.app, m.id, "keep", v.reason, reviewer);
            // Kept against the sources as they are now: a cited passage that had changed is the one it rests on from here.
            await refreshAnchors(ctx.app, `mem:${m.id}`);
            await record(ctx.app, ctx.runId, m.id, "fine");
            out.push(`${m.id} 保留`);
          }
        } catch (e) {
          out.push(`${v.memory_id} 失败：${(e as Error).message}`);
        }
      }
      return out.join("\n");
    },
  });

  def({
    name: "forget",
    description: "撤回一条错误或不再需要的记忆（保留撤回记录）。",
    write: true,
    schema: z.object({ memory_id: z.string(), reason: z.string() }),
    handler: async (ctx, a) => {
      const m = await memoryFor(ctx, a.memory_id);
      if (m.status !== "active") return `${m.id} 已不是有效状态，未改动`;
      await retract(ctx.app, m.id, a.reason);
      return `已撤回 ${a.memory_id}`;
    },
  });

  def({
    name: "list_memory_folders",
    write: false,
    description: "查看一个空间的记忆目录：每个目录的路径、说明和条数，以及还没归档的条数。写记忆前用它选目录；某个目录里有哪些记忆用 recall(folder=…)。",
    schema: z.object({ space: z.string().optional() }),
    handler: async (ctx, a) => folderTreeText(ctx.app, await space(ctx, a.space), readersFor(ctx)),
  });

  def({
    name: "organize_memories",
    description:
      "整理一个空间的记忆目录：新建目录、改说明、把记忆放进目录、目录改名或合并、删除目录。只改记忆放在哪，不改内容（内容更正用 supersede）。一次可以提交多步，按顺序执行，每步单独报告结果。",
    write: true,
    schema: z.object({ space: z.string().optional(), actions: z.array(folderOp).min(1) }),
    handler: async (ctx, a) => {
      const spaceId = await writeSpace(ctx, a.space);
      const by = ctx.actor === "user" ? "user" : "agent";
      const check = async (path: string, description?: string) => {
        const p = ctx.actor === "agent" ? await folderProblems(ctx.app, spaceId, path, description) : [];
        if (p.length) throw new HttpError(422, p.join(" "));
      };
      const out: string[] = [];
      for (const [i, x] of a.actions.entries()) {
        const folder = normalizeFolder(x.folder);
        try {
          if (x.op === "create") {
            if (!folder) throw new HttpError(400, "要给出目录路径");
            await check(folder, x.description);
            await ensureFolder(ctx.app, spaceId, folder, x.description ?? "", by, true);
            out.push(`${i + 1}. 已建「${folder}」`);
          } else if (x.op === "describe") {
            if (!folder || !x.description?.trim()) throw new HttpError(400, "要给出目录和说明");
            if (!await one(ctx.app.db, "select 1 from memory_folders where space_id = ? and path = ?", spaceId, folder) && !await one(ctx.app.db, "select 1 from memories where space_id = ? and folder = ?", spaceId, folder)) throw new HttpError(404, `目录不存在：${folder}`);
            await ensureFolder(ctx.app, spaceId, folder, x.description, by, true);
            out.push(`${i + 1}. 已更新「${folder}」的说明`);
          } else if (x.op === "move") {
            if (!x.memory_ids?.length) throw new HttpError(400, "move 要给出 memory_ids");
            if (folder) await check(folder, x.description);
            for (const id of x.memory_ids) await memoryFor(ctx, id);
            const n = await moveMemories(ctx.app, spaceId, x.memory_ids, folder, ctx);
            if (folder && x.description) await ensureFolder(ctx.app, spaceId, folder, x.description, by);
            out.push(`${i + 1}. ${n} 条放进「${folder || "未归档"}」${n < x.memory_ids.length ? `（另 ${x.memory_ids.length - n} 条本来就在那里）` : ""}`);
          } else if (x.op === "rename") {
            const to = normalizeFolder(x.to);
            if (!folder || !to) throw new HttpError(400, "rename 要给出 folder 和 to");
            const merging = !!await one(ctx.app.db, "select 1 from memory_folders where space_id = ? and path = ?", spaceId, to);
            if (!merging) await check(to, x.description ?? ((await one<{ description: string }>(ctx.app.db, "select description from memory_folders where space_id = ? and path = ?", spaceId, folder))?.description || undefined));
            const n = await relocateFolder(ctx.app, spaceId, folder, to, ctx);
            out.push(`${i + 1}. 「${folder}」${merging ? "并入" : "改为"}「${to}」，涉及 ${n} 条记忆`);
          } else {
            if (!folder) throw new HttpError(400, "remove 要给出目录");
            const n = await removeFolder(ctx.app, spaceId, folder, ctx);
            out.push(`${i + 1}. 已删除「${folder}」，${n} 条记忆上移一层`);
          }
        } catch (e) {
          out.push(`${i + 1}. 失败：${(e as Error).message}`);
        }
      }
      return out.join("\n");
    },
  });
}

const folderOp = z.object({
  op: z.enum(["create", "describe", "move", "rename", "remove"]).describe("create 新建目录 / describe 改说明 / move 把记忆放进目录 / rename 目录改名或移到别处（目标已存在则合并）/ remove 删除目录（其中的记忆和子目录上移一层）"),
  folder: z.string().optional().describe("create/describe/remove 的目录；move 的目标目录（空字符串 = 移出目录、回到未归档）；rename 的原目录"),
  to: z.string().optional().describe("rename 的新路径"),
  description: z.string().optional().describe("create/describe：一句话说明这里放哪一类记忆"),
  memory_ids: z.array(z.string()).optional().describe("move：要移动的记忆 id"),
});

export function registerNoteReviewTool() {
  coreDef({
    name: "review_notes",
    description: "复核 Agent 的材料标注：keep 保留（可在 note 改好标注），reject 撤回，unsure 留给本人；每条给出依据和理由。可以分几次交，交了的马上生效；这次没交的留到下一批。",
    write: true,
    schema: z.object({ verdicts: z.array(z.object({ note_id: z.number().int(), verdict: z.enum(["keep", "reject", "unsure"]), reason: z.string(), note: z.string().optional() })) }),
    handler: async (ctx, a) => {
      if (ctx.role !== "note-reviewer") throw new HttpError(403, "只有 note-reviewer 能交标注复核结果");
      const reviewer = provenance(ctx);
      const userId = beneficiaryFor(ctx);
      const by = [reviewer.agentProfile, reviewer.model].filter(Boolean).join(" · ") || "agent";
      return (await seqMap(a.verdicts, async (v) => {
        try {
          const n = await one<{ by: string; status: string; note: string; space_id: string; source_id: string }>(ctx.app.db,
            "select n.by, n.status, n.note, s.space_id, n.source_id from source_notes n join sources s on s.id = n.source_id where n.id = ? and s.deleted_at is null", v.note_id);
          if (!n || !await can(ctx.app, userId, "sources.edit", { kind: "source", id: n.source_id }))
            return `${v.note_id} 不存在或不可用，跳过`;
          await inScope(ctx, n.space_id, "材料标注", "sources.edit");
          if (n.by === "owner" || n.status !== "pending") return `${v.note_id} 本人标的或已不是待复核状态，跳过`;
          await run(ctx.app.db, `update source_notes set status = ?, reviewed_at = ?, reviewed_by = ?, review_note = ?,
          note = case when ? then ? else note end where id = ?`,
            v.verdict === "keep" ? "reviewed" : v.verdict === "reject" ? "rejected" : "pending", now(), by, v.reason,
            v.verdict === "keep" && v.note !== undefined ? 1 : 0, v.note ?? "", v.note_id);
          const changed = v.verdict === "keep" && v.note !== undefined && v.note !== n.note;
          await record(ctx.app, ctx.runId, String(v.note_id), v.verdict === "reject" ? "withdrawn" : v.verdict === "unsure" ? "unsure" : changed ? "changed" : "fine", changed ? await noteVersion(ctx.app, v.note_id) : undefined);
          await ctx.app.emit({ type: "changed", entity: "source", id: n.source_id, spaceId: n.space_id });
          return `${v.note_id} ${v.verdict}`;
        } catch (e) {
          return `${v.note_id} 跳过：${(e as Error).message}`;
        }
      })).join("\n");
    },
  });
}

registerMemoryTools();
