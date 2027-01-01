import type { App } from "../../../core/app.ts";
import { seqMap } from "../../../core/seq.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import { z } from "zod";
import { coverage, fileChanges, findFile, isGenerated, isMoved, movedCode, rangeText, touchesChange, type Range } from "./changes.ts";
import { checkQuote } from "./evidence.ts";
import type { Draft, Segment, Skim, Step, Why } from "./format.ts";
import { draftOf, draftRanges, materialOf, saveDraft } from "./store.ts";

const why = z.object({
  source: z.enum(["record", "self", "guess", "none"]).describe("record 有原话 / self 编码 Agent 自己写的 / guess 从代码看出来的，没有原话 / none 行为变了，哪里都没提"),
  text: z.string().trim().min(1).max(600).describe("这条原因，一两句白话。guess 用“可能”；none 写成要问作者的问题"),
  quote: z.string().trim().max(500).optional().describe("record、self 必填：出处里的原文，逐字抄，不改写、不拼接"),
  ref: z.string().trim().max(600).optional().describe("record、self 必填：E3 这样的依据编号、src:<材料 id>，或仓库里的文件路径（只认注释、文档和测试里的话）"),
});
const keep = z.object({ keep: z.string().regex(/^K\d+$/).describe("代码没变、讲解照旧的那一段：任务里“上一份导读还能用的”给的编号") }).strict();
const range = {
  file: z.string().trim().min(1).max(600).describe("改动里的文件；几个仓库时写成 仓库空间id/路径"),
  start: z.number().int().min(1).optional().describe("改动后的行号；不写表示整个文件"),
  end: z.number().int().min(1).optional(),
  side: z.enum(["old"]).optional().describe("讲删掉的代码时填 old，行号用改动前的"),
};
export const tourSchema = z.object({
  background: z.object({
    problem: z.string().trim().min(1).max(600).describe("要解决什么，两三句"),
    why: z.array(why).max(4).default([]).describe("为什么要做这次改动"),
    compare: z.array(z.object({ what: z.string().trim().min(1).max(80), before: z.string().trim().min(1).max(300), after: z.string().trim().min(1).max(300) })).max(8).default([]).describe("改动前后行为上的差别，一行一件"),
    watch: z.array(z.object({ text: z.string().trim().min(1).max(300), step: z.string().max(8).optional().describe("对应的步骤，如 S3") })).max(5).default([]).describe("最该停下来看的地方，三处左右"),
    missing: z.array(z.string().trim().min(1).max(300)).max(20).default([]).describe("要求了、代码里没有的"),
  }).optional(),
  steps: z.array(z.object({
    id: z.string().regex(/^S\d{1,2}$/, "步骤编号写成 S1、S2…").describe("S1、S2…，按读的顺序；再交同一个编号就替换它"),
    title: z.string().trim().min(1).max(80).describe("这一步讲的那件事"),
    about: z.string().trim().max(400).optional().describe("读之前要知道的，一两句；没有就不写"),
    tags: z.array(z.string().trim().min(1).max(60)).max(6).default([]).describe("对应的需求点、方案决定、修改项，如 D2 金额按行算、T3"),
    segments: z.array(z.union([keep, z.object({
      ...range,
      what: z.string().trim().min(1).max(400).describe("做什么，一两句白话，不复述代码"),
      why: z.array(why).min(1).max(4),
      shape: z.object({
        verdict: z.enum(["needed", "merge", "remove", "ask"]).describe("needed 必要 / merge 可以合并 / remove 可以删 / ask 值得问一句"),
        text: z.string().trim().min(1).max(400).describe("理由"),
      }).optional().describe("写法上的结论：看着啰嗦、重复、多余的才写"),
      ask: z.array(z.string().trim().min(1).max(120)).max(3).default([]).describe("读到这里多半会问的，两三个，写成读的人的口气；讲解里已经答了的不写"),
    })])).min(1).max(12),
  })).max(30).optional(),
  drop_steps: z.array(z.string().max(8)).max(30).optional().describe("去掉之前交过的这几步"),
  skim: z.array(z.object({
    ...range,
    reason: z.enum(["moved", "generated", "docs", "tests", "wiring"]).describe("moved 原样搬动 / generated 生成的 / docs 文档 / tests 测试 / wiring 照规矩接线（导入、登记、透传）"),
    note: z.string().trim().max(200).optional().describe("一句话说里面是什么"),
  })).max(300).optional().describe("可以略读的。传了就整份替换之前的"),
});

const byNumber = (a: Step, b: Step) => Number(a.id.slice(1)) - Number(b.id.slice(1));

/**
 * Takes in what the tour's writer hands in, in one call or several, and answers what is still wrong
 * or left out. A quotation that cannot be found makes the reason a guess there and then, so a tour
 * that ends without being put right never shows an invented source.
 */
export async function submitTour(app: App, ctx: { runId: string | null; userId: string }, a: z.infer<typeof tourSchema>): Promise<string> {
  const run = ctx.runId ? await getRun(app, ctx.runId) : null;
  const m = run?.kind === "coding-tour" ? materialOf(app, run.id) : null;
  if (!run || !m) throw new HttpError(400, "submit_tour 只能在写代码导读的运行里使用");
  const files = fileChanges(m.patches), moved = movedCode(files), multi = m.repos.length > 1;
  const wrong: string[] = [];

  const place = (r: { file: string; start?: number; end?: number; side?: "old" }, where: string): Range | null => {
    const f = findFile(files, r.file);
    if (!f) { wrong.push(`${where}：改动里没有文件 ${r.file}${multi ? "（几个仓库时写成 仓库空间id/路径）" : ""}`); return null; }
    if (r.start !== undefined && r.end !== undefined && r.end < r.start) { wrong.push(`${where}：${r.file} 的行号倒过来了`); return null; }
    const at: Range = { space: f.space, file: f.path, ...(r.start !== undefined ? { start: r.start, end: r.end ?? r.start } : {}), ...(r.side ? { side: r.side } : {}) };
    if (!touchesChange(f, at)) { wrong.push(`${where}：${rangeText(at, multi)} 没有改动，行号多半数错了`); return null; }
    return at;
  };
  const reasons = (list: z.infer<typeof why>[], where: string) => seqMap(list, async (w): Promise<Why> => {
    if (w.source === "guess" || w.source === "none") return { source: w.source, text: w.text };
    const found = w.quote && w.ref ? await checkQuote(app, ctx.userId, { ...m, files }, w.ref, w.quote) : { ok: false as const, why: "有出处的原因要带 quote 和 ref" };
    if (found.ok) return { source: found.by, text: w.text, quote: w.quote, label: found.label, ref: found.ref };
    wrong.push(`${where}：${found.why}；先记成推测`);
    return { source: "guess", text: w.text };
  });

  const draft: Draft = draftOf(app, run.id) ?? { steps: [], skim: [] };
  if (a.background) draft.background = { ...a.background, why: await reasons(a.background.why, "背景") };
  if (a.drop_steps?.length) draft.steps = draft.steps.filter((s) => !a.drop_steps!.includes(s.id));
  for (const s of a.steps ?? []) {
    const segments = (await seqMap(s.segments, async (x): Promise<Segment | null> => {
      if ("keep" in x) {
        const was = m.kept?.find((k) => k.id === x.keep)?.seg;
        if (!was) wrong.push(`${s.id}：没有能照旧的 ${x.keep}，写出这一段`);
        return was ?? null;
      }
      const at = place(x, s.id);
      return at && { ...at, what: x.what, why: await reasons(x.why, `${s.id} ${rangeText(at, multi)}`), ...(x.shape ? { shape: x.shape } : {}), ...(x.ask.length ? { ask: x.ask } : {}) };
    })).filter((x) => x !== null);
    draft.steps = draft.steps.filter((old) => old.id !== s.id);
    if (segments.length) draft.steps.push({ id: s.id, title: s.title, ...(s.about ? { about: s.about } : {}), tags: s.tags, segments });
  }
  draft.steps.sort(byNumber);
  if (a.skim) draft.skim = a.skim.flatMap((x): Skim[] => {
    const at = place(x, "可以略读");
    if (!at) return [];
    const f = findFile(files, at.file, at.space)!;
    // Whether code only moved, or a tool wrote it, is compared and not taken on anyone's word.
    if (x.reason === "moved" && at.side !== "old" && !isMoved(f, at, moved)) { wrong.push(`可以略读：${rangeText(at, multi)} 不是原样搬动的，写进步骤或换个理由`); return []; }
    if (x.reason === "generated" && !isGenerated(f)) { wrong.push(`可以略读：${f.path} 认不出是生成的，写进步骤或换个理由`); return []; }
    return [{ ...at, reason: x.reason, ...(x.note ? { note: x.note } : {}), by: "agent" }];
  });
  for (const w of draft.background?.watch ?? []) if (w.step && !draft.steps.some((s) => s.id === w.step)) wrong.push(`背景里提到的 ${w.step} 还没有交`);
  saveDraft(app, run.id, draft);

  const left = coverage(files, draftRanges(draft, files), moved);
  const todo = [
    !draft.background ? "还缺背景（background）。" : "",
    !draft.steps.length ? "还没有步骤（steps）。" : "",
    wrong.length ? `要改的 ${wrong.length} 处：\n${wrong.slice(0, 40).map((w) => `- ${w}`).join("\n")}${wrong.length > 40 ? "\n- …" : ""}` : "",
    left.missing.length ? `还有 ${left.total - left.covered} 行改动没讲到，也没放进可以略读：\n${left.missing.slice(0, 60).map((r) => `- ${rangeText(r, multi)}`).join("\n")}${left.missing.length > 60 ? `\n- 等 ${left.missing.length} 处` : ""}` : "",
  ].filter(Boolean);
  const saved = `已记下 ${draft.steps.length} 步、${draft.steps.reduce((n, s) => n + s.segments.length, 0)} 段。`;
  return todo.length
    ? `${saved}还没写完：\n\n${todo.join("\n\n")}\n\n补上或改正以后再交，只交变了的步骤就行（可以略读的要整份交）。找不到原话的原因写 guess，不要换一句凑上。`
    : `${saved}${left.total} 行改动都有着落，导读写完了。`;
}
