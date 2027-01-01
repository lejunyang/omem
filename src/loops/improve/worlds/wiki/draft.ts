import { seqFlatMap } from "../../../../core/seq.ts";
import { dbTurn } from "../../../../core/db.ts";
import type { App } from "../../../../core/app.ts";
import { search } from "../../../../context/search/search.ts";
import { sourceVisible } from "../../../../kernel/identity/visibility.ts";
import type { Question } from "./exam.ts";
import { citedText, flagged, type Passage } from "./materials.ts";
import { fence, task, type Ask } from "./model.ts";
import type { Point } from "./points.ts";

/** What a model made of the passages, and how much of it was thrown away because the lines it named are not there. */
export type Drafted<T> = { items: T[]; refused: number };

/** A line of a passage can be a whole file. */
const LINE_CHARS = 2000;
const passageText = async (app: App, p: Passage) => {
  const { note, put } = fence(), numbered = p.lines.map((l, i) => `${p.from + i}: ${l.slice(0, LINE_CHARS)}`).join("\n");
  return `${note}\n\n${await flagged(app, p.source, p.from, p.from + p.lines.length - 1)}${put("材料", `「${p.title}」，行首的数字是行号\n\n${numbered}`)}`;
};

/** The lines a model named, if the passage it was given has them. */
function citeIn(p: Passage, lines: unknown): string | null {
  const [from, to = from] = Array.isArray(lines) ? lines.map(Number) : [];
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < p.from || to < from || to >= p.from + p.lines.length) return null;
  return p.lines.slice(from - p.from, to - p.from + 1).some(l => l.trim()) ? `src:${p.source}#L${from}-L${to}` : null;
}
const text = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : null;
/** Points of one passage, and questions of one: more would all be about the same thing. */
const POINTS = 4;

/** Points of the materials with what a Wiki should do with each, for a person to look through. */
export async function draftPoints(app: App, passages: readonly Passage[], ask: Ask): Promise<Drafted<Point>> {
  const groups = new Set<string>(), items: Omit<Point, "id">[] = [];
  let refused = 0;
  await Promise.all(passages.map(async p => dbTurn(async () => {
    const told = await ask<{ points?: { claim?: unknown; lines?: unknown; want?: Point["want"]; group?: unknown }[] }>(`起草知识点：${p.title}`, async () => [await passageText(app, p),
      task(`从这段材料里挑出知识点，最多 ${POINTS} 条，说清要不要写进给大家查的 Wiki。一条只说一件事，写成不看材料也看得懂的一句结论。`,
        ["- `must`：以后会有人反复来查的规则、步骤、结论、口径。", "- `may`：写了有用，不写也不算漏。", "- `no`：不该写进去的：一次性的安排、讨论的经过、已经作废的说法、个人的事。有就挑一两条。"].join("\n"),
        `没有值得挑的就交空的列表。\`group\` 是它归哪一类，几个字${groups.size ? `，能归进这些里的就用原来的名字：${[...groups].join("、")}` : ""}。`,
        `{"points": [{"claim": "一句结论", "lines": [起始行号, 结束行号], "want": "must" 或 "may" 或 "no", "group": "分类"}]}`)].join("\n\n"));
    for (const point of (Array.isArray(told?.points) ? told.points : []).slice(0, POINTS)) {
      const claim = text(point.claim), cite = citeIn(p, point.lines), group = text(point.group)?.replace(/[（）\s]+/g, " ").trim();
      if (!claim || !cite || !["must", "may", "no"].includes(point.want!)) { refused++; continue; }
      if (group) groups.add(group);
      items.push({ claim, cites: [cite], want: point.want!, ...(group && { group }), confirmed: false });
    }
  })));
  return { items: items.map((p, i) => ({ id: `p${i + 1}`, ...p })), refused };
}

const ALONE = "问题要像不知道有这份材料的人自己会问的，单独看也看得懂：不提“这份材料”“上文”，不提材料的标题。";

/** One question a passage, with the answer the passage gives. */
export async function draftQuestions(app: App, passages: readonly Passage[], ask: Ask): Promise<Drafted<Question>> {
  const made = await Promise.all(passages.map(async (p): Promise<Omit<Question, "id"> | "refused" | null> => dbTurn(async () => {
    const told = await ask<{ question?: unknown; answer?: unknown; lines?: unknown }>(`出考题：${p.title}`, async () => [await passageText(app, p),
      task(`用这段材料出一道题。挑以后真会有人来问的事，答案要在这段材料里写着，一两句话说得完。${ALONE}`, "这段材料出不了这样的题，就把 `question` 写成空的。",
        `{"question": "问题", "answer": "答案", "lines": [答案所在的起始行号, 结束行号]}`)].join("\n\n"));
    const question = text(told?.question), answer = text(told?.answer), cite = citeIn(p, told?.lines);
    return !question ? null : answer && cite ? { question, answer, cites: [cite], from: "material" } : "refused";
  })));
  return { items: made.filter(q => q !== null && q !== "refused").map((q, i) => ({ id: `m${i + 1}`, ...q })), refused: made.filter(q => q === "refused").length };
}

/** Passages the library is searched for before a question counts as having no answer in it. */
const LOOK = 8;

/**
 * Questions the materials do not answer: thought up beside a passage, so that they are about the same things, then
 * looked for in the whole library. One it does answer is thrown away.
 */
export async function draftUnanswerable(app: App, passages: readonly Passage[], ask: Ask, scope: { spaces: string[]; userId: string }): Promise<Drafted<Question>> {
  const made = await Promise.all(passages.map(async p => dbTurn(async () => {
    const told = await ask<{ question?: unknown }>(`出没有答案的题：${p.title}`, async () => [await passageText(app, p),
      task(`出一道读这段材料的人很自然会接着问、但这段材料没有回答的题：同一件事的另一个数字、条件、时间、负责的人或原因。${ALONE}`, `{"question": "问题"}`)].join("\n\n"));
    const question = text(told?.question);
    if (!question) return null;
    const hits = await seqFlatMap(await search(app, question, { ...scope, only: ["sources"], routes: { symbol: false }, limit: LOOK, record: false, visible: async id => await sourceVisible(app, scope.userId, id) === true }), async h => { const said = h.sourceId && h.lineStart ? await citedText(app, { source: h.sourceId, from: h.lineStart, to: h.lineEnd ?? h.lineStart }) : null; return said ? [`${await flagged(app, h.sourceId!, h.lineStart!, h.lineEnd ?? h.lineStart!)}${said}`] : []; });
    if (!hits.length) return question;
    const known = await ask<{ answered?: unknown }>(`查有没有答案：${question}`, () => {
      const { note, put } = fence();
      return [note, put("问题", question), ...hits.map((h, i) => put(`查到的 ${i + 1}`, h)), task("看查到的几段里有没有这个问题的答案。只说到相关的事、没有给出答案的，算没有。", `{"answered": true 或 false}`)].join("\n\n");
    });
    return known?.answered === false ? question : "refused" as const;
  })));
  const kept = made.filter(q => q !== null);
  return { items: kept.filter(q => q !== "refused").map((question, i) => ({ id: `n${i + 1}`, question, answer: "", cites: [], from: "none" })), refused: kept.filter(q => q === "refused").length };
}
