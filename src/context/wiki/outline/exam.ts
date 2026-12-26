/**
 * 发布前核对之前，先拿问题考一遍页面（docs/v2/context/wiki-verify.md“考页面”）：核对查写得对不对，这一步看想知道的人
 * 能不能在页里找到答案。决策模型一次问完；答不上的交回写作者改一次。没有决策模型或出错就跳过，照常核对。
 */
import { truncate } from "../../../core/util.ts";
import { getRun, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { decisionReady } from "../../../kernel/asks/decision.ts";
import { decideSceneMany } from "../../../kernel/asks/decision-log.ts";
import { isIndex } from "../pages/kind.ts";
import { pageExists, readPage } from "../store.ts";
import { draftOf, type Draft, type PageBrief } from "../verify.ts";

/** 一页的考试结果，记在核对记录里。`missed`：第一次答不上的；`left`：改过仍答不上的；`head`：开头第一次有没有答上第一个问题。 */
export type PageExam = { asked: number; missed: string[]; left: string[]; head?: boolean };

/** 把一个阶段的结果存下来，重启接着跑时直接用（../verify.ts 传进来）。 */
type Stage = <T>(id: string, label: string, work: () => Promise<T>) => Promise<T>;

/** 决策模型一次最多问 8 个。 */
const MAX_ASKS = 8;
const MATERIAL_CHARS = 11_000;

/** 会不会考这一页：目录说明页和案例不考；只重写被删依据那几段、只改几处的运行不考（别的段落改不了）。 */
export const examines = async (ctx: RunContext, slug: string, kind: string) =>
  !isIndex(slug, kind) && kind !== "case" && !ctx.run.input.erased && !ctx.run.input.edit && await decisionReady(ctx.app, "wiki-exam");

/** 写作任务里预先告诉写作者的那句话。 */
export const EXAM_NOTICE = "交稿后会先拿计划里的问题考这一页，第一个问题在开头两三句就要答上。";

const plain = (body: string) => body.replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, "$1").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");

/** 逐题答没答上（按场景门槛）；决策模型没给出答案是 null。 */
async function ask(ctx: RunContext, title: string, body: string, questions: string[]) {
  try {
    const got = await decideSceneMany(ctx.app, truncate(`# ${title}\n\n${plain(body)}`, MATERIAL_CHARS), Object.fromEntries(questions.map((q, i) => [`q${i + 1}`, {
      scene: "wiki-exam" as const,
      question: { type: "choice" as const, instructions: `只读上面的内容，能答出这个问题吗：“${q}”`, options: { yes: "答得上：页面里直接写着答案", no: "答不上：页面里没写，或者只提到相关的事，要自己去推" } },
    }])), { task: "wiki-exam", ref: ctx.run.id, signal: ctx.signal });
    return got && questions.map((_, i) => got[`q${i + 1}`].taken !== "no");
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    ctx.event("status", { text: `这次没能考页面，照常核对（${truncate((e as Error).message, 120)}）` });
    return null;
  }
}

function reviseTask(draft: Draft, missed: string[], headQuestion: string | null) {
  return [
    `页面 ${draft.slug}「${draft.title}」还没有发布。发布前拿读者会问的问题考了它一遍，下面的地方要改。`,
    missed.length ? [
      `只读页面答不出这些问题：\n${missed.map((q, i) => `${i + 1}. ${q}`).join("\n")}`,
      "- 材料里有的：补进去，补在该在的地方，不要在页尾加一节问答。",
      "- 材料里没有的：写进 write_page 的 questions，记成没查清的（问题、为什么拿不准、相关引用），不要编。",
      "- 不该由这一页回答的（内容已经挪到别的页）：不要写回来，用 write_page 的 asks 和 replace_asks=true 交新的问法，把它去掉。",
    ].join("\n") : "",
    headQuestion ? `开头没答上第一个问题“${headQuestion}”：把答案挪到开头两三句里。` : "",
    "改完用 write_page 重新提交整页（路径不变）。",
    `你上次提交的全文：\n\n${draft.body}`,
  ].filter(Boolean).join("\n\n");
}

/** 第一遍：拿计划里的问题考这次运行留下的草稿。不考这一页，或者没考成时是空的。 */
export async function firstExam(ctx: RunContext, brief: PageBrief) {
  const draft = (await draftOf(ctx.app, ctx.run.id))!, spaceId = ctx.run.spaceId!;
  if (!await examines(ctx, draft.slug, draft.kind)) return null;
  // 不用这次交稿带的问法：那是照着自己写的内容出的。
  const existed = pageExists(ctx.app, spaceId, brief.slug);
  const before = existed ? (await readPage(ctx.app, spaceId, brief.slug)).meta.asks ?? [] : [];
  const questions = [...new Set([brief.question, ...brief.asks ?? [], ...before].map((q) => q.trim()))].filter(Boolean).slice(0, MAX_ASKS);
  const whole = await ask(ctx, draft.title, draft.body, questions);
  const head = whole && await ask(ctx, draft.title, draft.body.split(/^## /m)[0], questions.slice(0, 1));
  return head && { asked: questions.length, missed: questions.filter((_, i) => !whole[i]), head: head[0], question: questions[0], existed };
}

/**
 * 考当前草稿，答不上的让写作者改一次再考那几题。`reply`：改过时写作者的回复。
 * 第一次问、改写、再问各是一个阶段，重启接着跑不重复。
 */
export async function examPage<R extends { skipped: unknown }>(ctx: RunContext, brief: PageBrief, writer: (task: string, stage: string) => Promise<R>, stage: Stage): Promise<{ exam?: PageExam; reply?: R }> {
  const draft = (await draftOf(ctx.app, ctx.run.id))!;
  const first = await stage("wiki/exam/ask", "Wiki 考页面", () => firstExam(ctx, brief));
  if (!first) return {};
  const { asked, missed, head, question, existed } = first;
  ctx.event("status", { text: missed.length ? `考页面：${asked} 个问题，${missed.length} 个答不上` : `考页面：${asked} 个问题都答得上` });
  // 已有的页更新得频繁，只差开头不为它多跑一轮，记下就行。
  if (!missed.length && (head || existed)) return { exam: { asked, missed, left: [], head } };
  const reply = await writer(reviseTask(draft, missed, head ? null : question), "wiki/exam");
  if (reply.skipped) return { reply };
  const left = await stage("wiki/exam/again", "Wiki 考页面（改后）", async () => {
    if (!missed.length) return [];
    const now = (await draftOf(ctx.app, ctx.run.id))!;
    // 写作者从问法里去掉的不再考：规划时写的不能这样绕过。
    const asked = missed.filter((q) => !now.replaceAsks || q === question || brief.asks?.includes(q) || now.asks?.includes(q));
    const answered = asked.length ? await ask(ctx, now.title, now.body, asked) : [];
    return answered && asked.filter((_, i) => !answered[i]);
  });
  // 改后没考成：不知道还剩哪些，这次的考试不记。
  return { reply, exam: left ? { asked, missed, left, head } : undefined };
}

/** 一次生成里各页的考试加在一起。 */
export type ExamTotals = { asked: number; missed: number; left: number };
export const addExam = (total: ExamTotals | undefined, exam: PageExam): ExamTotals => ({
  asked: (total?.asked ?? 0) + exam.asked, missed: (total?.missed ?? 0) + exam.missed.length, left: (total?.left ?? 0) + exam.left.length,
});
export const examLine = ({ asked, missed, left }: ExamTotals) =>
  missed ? `发布前拿 ${asked} 个问题考了页面：第一次有 ${missed} 个答不上，改后还有 ${left} 个答不上。` : `发布前拿 ${asked} 个问题考了页面，都答得上。`;
