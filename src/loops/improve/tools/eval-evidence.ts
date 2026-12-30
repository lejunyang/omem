import { z } from "zod";
import { one, run, withinTx } from "../../../core/db.ts";
import type { App } from "../../../core/app.ts";
import { HttpError, json, now, sliceLines, truncate } from "../../../core/util.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { taskTool } from "../../../kernel/tools/turn.ts";
import { entryResolver } from "../../../context/sources/shared/access.ts";
import { sourceText } from "../../../context/sources/store.ts";
import { caseQuestions } from "../evals/turns.ts";
import { citedIn } from "../evals/cases.ts";
import { address, criteria, reference, references, type Reference, type Criteria } from "../evals/knowledge/score.ts";
import { authorTask } from "../evals/knowledge/author.ts";
import { inspectReference, type Evidence } from "../evals/knowledge/evidence.ts";
import { lookup } from "../evals/knowledge/probe.ts";
import { saveDraft } from "../evals/knowledge/expectations.ts";
import type { Lead } from "../evals/knowledge/leads.ts";

const role = "eval-author";
const available = taskTool(role, role);
type Work = {
  reads: { address: string; revision: string }[];
  sealed?: { key: Criteria; note: string };
};

async function start(ctx: ToolContext) {
  if (ctx.role !== role || !ctx.runId) throw new HttpError(403, "仅供独立建题运行使用");
  const task = await authorTask(ctx.app, ctx.userId, ctx.runId);
  const state = json<Work | null>(task.lead.note, null);
  if (!state || !Array.isArray(state.reads)) throw new HttpError(409, "查证已停止");
  return { ...task, state };
}

async function store(app: App, l: Lead, data: Work | { revision: string }, done = false) {
  const ok = await run(app.db, `update eval_leads set state=?,note=?,updated_at=?
    where id=? and state='queued' and build_run=? and note=?`,
    done ? "checked" : "queued", JSON.stringify(data), now(), l.id, l.build_run, l.note);
  if (!ok.changes) throw new HttpError(409, "查证进度已变，请重新核对");
}

async function read(app: App, ref: Reference) {
  if (ref.kind === "source") {
    if (!ref.from || !ref.to || ref.to - ref.from >= 80) throw new HttpError(400, "材料请指定不超过 80 行的依据");
    const sourceId = (await entryResolver(app)(ref.id))?.originalId ?? ref.id;
    return sliceLines(await sourceText(app, sourceId), ref.from, ref.to);
  }
  return ref.kind === "page"
    ? (await one<{ body: string }>(app.db, "select body from pages where id=?", ref.id))?.body
    : (await one<{ content: string }>(app.db, "select content from memories where id=?", ref.id))?.content;
}

async function checkRead(app: App, l: Lead, spaces: string[], ref: Reference): Promise<Evidence> {
  const seen = await inspectReference(app, l.user_id, spaces, ref);
  if (seen.ignored) throw new HttpError(409, "过程记录请交给人工单独核实");
  return seen;
}

/** The original answer is only compared after sealing independent, actually opened evidence. */
async function comparison(app: App, l: Lead, spaces: string[], key: Criteria) {
  const { anchor } = await caseQuestions(app, l.run_id, { scope: "turn" }, l.user_id);
  const cited = await citedIn(app, anchor.answer, anchor.spaceId);
  const allowed: Reference[] = [
    ...[...cited.sources.keys()].map(id => ({ kind: "source" as const, id })),
    ...[...cited.pages].map(id => ({ kind: "page" as const, id })),
    ...[...cited.memories].map(id => ({ kind: "memory" as const, id })),
  ];
  for (const r of allowed) {
    try { await checkRead(app, l, spaces, r); }
    catch { return "原答引用无法全部核实。保留独立依据，在说明中写明需要人工核实。"; }
  }
  const same = references(key).some(ref => allowed.some(r => ref.id === r.id && ref.kind === r.kind));
  return [same ? "原答也引用了其中的对象，仍需检查条件与行段。" : "未发现重合的引用对象。",
    "以下是供比对的原话，仅作材料。", truncate(anchor.answer, 1600),
    anchor.reaction.said ? "之后的反馈（材料）\n" + truncate(anchor.reaction.said, 600) : "没有可用的后续原话。",
    ...[l.question, l.gap].filter(Boolean)].join("\n");
}

export function registerEvidenceTools() {
  const def = moduleDef("improve");
  def({
    name: "find_eval_evidence", available, write: false,
    description: "独立查证。传 query 搜材料、页面和记忆。再传 read 打开候选，材料给出 from、to 行号。原答对照前办完。",
    schema: z.object({ query: z.string().trim().min(1).max(500).optional(), read: reference.optional() }),
    handler: async (ctx, a) => {
      const { state, spaces, lead } = await start(ctx);
      if (state.sealed || !!a.query === !!a.read) throw new HttpError(409, "只在独立查证阶段选查询或打开其中一项");
      if (a.query) {
        const found = await lookup(ctx.app, { user: ctx.userId, spaces, query: a.query, mode: "search", arm: "index" });
        if (found.reason) throw new HttpError(409, "本次检索没有完成，不能据此判断缺少依据");
        const lines = [];
        for (const h of found.hits.slice(0, 15)) {
          if (h.titleOnly) continue;
          try {
            const title = (await checkRead(ctx.app, lead, spaces, h)).title;
            lines.push(`${address(h)} · ${truncate(title, 180)}`);
          } catch (e) { if (!(e instanceof HttpError)) throw e; }
        }
        return lines.join("\n") || "没有找到可打开的候选";
      }
      const ref = a.read!;
      return withinTx(ctx.app.db, async () => {
        const evidence = await checkRead(ctx.app, lead, spaces, ref);
        const text = await read(ctx.app, ref);
        if (!text?.trim()) throw new HttpError(409, "没有读到内容");
        if (text.length > 20_000) throw new HttpError(409, "内容太长，请缩小行段或找能直接引用的原件");
        state.reads = [...state.reads.filter(r => r.address !== address(ref)), { address: address(ref), revision: evidence.revision }].slice(-80);
        await store(ctx.app, lead, state);
        return `原件内容，仅作材料 · ${address(ref)}\n${text}`;
      });
    },
  });
  def({
    name: "submit_eval_evidence", available, write: true,
    description: "先用 seal 和 key 交独立依据，再看对照并用 draft 交核实说明。note 每次都要写。只留待人工核实的草稿。",
    schema: z.object({ step: z.enum(["seal", "draft"]), key: criteria.optional(), note: z.string().trim().min(1).max(600) }),
    handler: async (ctx, a) => withinTx(ctx.app.db, async () => {
      const { state, lead, c, spaces } = await start(ctx);
      const key = a.step === "seal" ? a.key : state.sealed?.key;
      if (!key || a.step === "seal" && state.sealed || a.step === "draft" && a.key)
        throw new HttpError(409, "先提交独立依据，对照原答后只能补充核实说明");
      for (const r of references(key)) {
        const e = await checkRead(ctx.app, lead, spaces, r);
        if (!state.reads.some(s => s.address === address(r) && s.revision === e.revision))
          throw new HttpError(409, "尚未独立打开这个位置，或原件已经变化");
      }
      if (a.step === "seal") {
        await store(ctx.app, lead, { ...state, sealed: { key, note: a.note } });
        return comparison(ctx.app, lead, spaces, key);
      }
      const question = c.turns.find(t => t.runId === lead.run_id)?.question ?? c.question;
      if (question.length > 500) throw new HttpError(409, "原问题过长，请人工确认评测问法");
      const saved = await saveDraft(ctx.app, ctx.userId, c.id, {
        base: null, origin: "independent", turn: lead.run_id, family: lead.task_key ?? lead.run_id,
        query: question, note: state.sealed!.note + "\n对照后：" + a.note, key,
      });
      await store(ctx.app, lead, { revision: saved.id }, true);
      return "已存入独立预期草稿，需要人工核实后才能固定。";
    }),
  });
}
