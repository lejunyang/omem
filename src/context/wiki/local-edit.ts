import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { HttpError, json } from "../../core/util.ts";
import { setRunOutput } from "../../kernel/agent/run/runs.ts";
import { draftOf, type Draft, type Finding } from "./verify.ts";

/**
 * 只改几处：`write_page` 的 `edits` 按原文找到那一句换掉，别的字不动，也不用重交整页。
 * 抽检和回扫查出错的页交回去时只能这样改（`input.edit`），之后的核对也只看改过的几段。
 */
export type PageEdit = { old: string; new: string };
type Page = { title: string; summary: string; body: string };

/** 逐处替换。原文要在页面里正好出现一次。 */
export function applyEdits(body: string, edits: PageEdit[]) {
  const wrong: string[] = [];
  for (const [i, e] of edits.entries()) {
    const n = body.split(e.old).length - 1, at = body.indexOf(e.old);
    if (n === 1) {
      const before = body.slice(0, at), after = body.slice(at + e.old.length);
      // 整段删掉时不留下一串空行。
      body = !e.new && /\n$/.test(before) ? before + after.replace(/^\n+/, "") : before + e.new + after;
    }
    else wrong.push(`第 ${i + 1} 处的原文${n ? `在页面里有 ${n} 处，多带几个字让它只对上一处` : "在页面里没找到，照 read_page 里的原样抄（标点、链接都要一样）"}：“${e.old.slice(0, 60)}”`);
  }
  if (wrong.length) throw new HttpError(400, `没有保存：\n${wrong.join("\n")}`);
  return body;
}

const localOnly = async (app: App, runId: string | null | undefined, slug: string) => {
  const input = runId ? json<{ edit?: boolean; brief?: { slug: string } }>((await one<{ input: string }>(app.db, "select input from runs where id = ? and kind = 'wiki-write'", runId))?.input, {}) : {};
  return !!input.edit && input.brief?.slug === slug;
};

/** 模型交来的一页：整页，或在现在这一版（有草稿就是草稿）上改几处。 */
export async function pageSent<T extends { title?: string; summary?: string; body?: string; edits?: PageEdit[] }>(app: App, runId: string | null | undefined, slug: string, now: () => Page | null | Promise<Page | null>, sent: T): Promise<T & Page> {
  // 排队时页面被删了，就按新页写。
  const only = await localOnly(app, runId, slug) && !!await now();
  if (!sent.edits?.length) {
    if (only) throw new HttpError(400, "这一页只改指出的几处：用 edits 交，每处写原文和改后的文字，不交整页 body。");
    if (!sent.title || !sent.summary || sent.body === undefined) throw new HttpError(400, "写整页要有 title、summary 和 body；只改几处用 edits。");
    return sent as T & Page;
  }
  if (sent.body !== undefined) throw new HttpError(400, "edits 和 body 只用一个：改几处用 edits，整页重写用 body。");
  const draft = runId ? await draftOf(app, runId) : null, page = draft?.slug === slug ? draft : await now();
  if (!page) throw new HttpError(404, `还没有页面 ${slug}，新页用 body 交整页。`);
  const body = applyEdits(page.body, sent.edits);
  if (only) await noteChanged(app, runId!, (await now())?.body ?? "", body);
  return { ...sent, title: sent.title ?? page.title, summary: sent.summary ?? page.summary, body };
}

/** 核对时只看这些段。 */
async function noteChanged(app: App, runId: string, before: string, after: string) {
  const had = new Set(before.split("\n")), changed = after.split("\n").filter((l) => l.trim() && !had.has(l));
  await setRunOutput(app, runId, { checkOnly: `这一页只按抽检的意见改了几处，别的段落没有动。只核对${changed.length ? `下面这几段：原来指出的问题改对了没有，新写的说法有没有依据。别处的问题不用提：\n${changed.map((l) => `- ${l}`).join("\n")}` : "删掉几句之后前后还通不通，别处的问题不用提。"}` });
}

const list = (findings: Finding[]) => findings.map((f, i) => `${i + 1}. [${f.kind}] “${f.quote}”\n   问题：${f.problem}\n   依据：${f.basis}${f.fix ? `\n   建议：${f.fix}` : ""}`).join("\n");

/** 只改几处的写作任务：不重新调查，也不重写。 */
export const editTask = (page: Page & { slug: string; kind: string }, instructions: string) => [
  `页面：${page.slug}「${page.title}」（类型：${page.kind}）`,
  "这一页大部分是对的，只改下面指出的几处。逐条按依据读材料或代码核实：成立就改那一句，写错的改对，引用没对准的换成对的行，少写的条件补上；核实后不成立的不改，在回复里写明依据；都不成立就用 stay_quiet 结束。",
  "用 write_page 的 edits 提交，每处写页面里的原文和改后的文字，一次交齐。别的段落、标题和结构都不动，也不顺手润色。",
  instructions,
  `页面现在的正文：\n\n${page.body}`,
].join("\n\n");

export function reviseTask(draft: Draft, findings: Finding[], round: number, edit = false) {
  return [
    `核对角色看了你提交的页面 ${draft.slug}「${draft.title}」（第 ${round} 轮），提出下面这些问题。逐条处理：`,
    list(findings),
    "- 问题成立：改正文，事实以材料和代码为准；相关空间已有同主题页面的，链接过去，只留本空间特有的内容。",
    "- unsure（拿不准的内容）：先自己再查一遍（代码、材料），查清了就照实写；查不清的从页面里拿掉，不留“待确认”之类的小节。核对提的这条已经记成这页的未决问题，不用重复交；你自己另外拿不准的写进 write_page 的 questions（问题、为什么拿不准、相关引用）。",
    "- log（流水记录）：提炼成一句站得住的结论（流程、口径、做法），提炼不出的删掉；那是事项、案例页或工作文件的内容。",
    "- length：按用户的问题拆成几页（同目录下的新页面，用 write_page 直接写），这页留开头的结论和到各页的链接。",
    "- offtopic（对回答这页的问题没有用）：删掉；别的页用得上就挪过去，那一页已经有的不重复写。",
    "- 认为核对错了：不改，在回复里逐条写明你的依据（材料行或代码位置）。",
    edit ? "改完照旧用 edits 提交，只动这几条说到的地方；回复里按编号说明每条怎么处理的。"
      : "改完用 write_page 提交（路径不变）：只改几处就用 edits，每处写原文和改后的文字；改动大才用 body 重交整页。回复里按编号说明每条怎么处理的。",
    `你上次提交的全文：\n\n${draft.body}`,
  ].join("\n\n");
}
