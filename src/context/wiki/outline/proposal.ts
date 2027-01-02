/**
 * 目录提纲提议（docs/v2/context/wiki-outline.md 第 3 节）：规划角色或人交来一份提纲，由能管这个空间的人决定；
 * 采纳后写进栏目文件，每个栏目先写一页样张（samples.ts）。
 */
import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { getSpace } from "../../../core/spaces.ts";
import { HttpError, newId, now } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { spaceJobUser } from "../../../kernel/identity/space-jobs.ts";
import { listVisibleProposals, readProposalDetail } from "../../../kernel/proposals/service.ts";
import type { Level, Proposal, ProposalKind } from "../../../kernel/proposals/types.ts";
import { refsVisible } from "../../sources/findings.ts";
import { checkSlug, pageExists } from "../store.ts";
import { editedOutline, OUTLINE_KIND, outlineSchema, sectionDefaults, type OutlineChange, type OutlineInput } from "./schema.ts";
import { planRevision, revisionRows, sectionText } from "./revisions.ts";
import { checkedSection, editableOutline, issuesText, writeSections } from "./sections.ts";
import { resolveWriting } from "./writing.ts";
import { isNewWiki, requireNoOpenOutline } from "./state.ts";

/** 栏目和打算写的页对不对得上这个空间；一次列全，免得一处一处退。`readable`：一页的依据能不能用。 */
async function checkOutline(app: App, change: OutlineChange, isNew: boolean, readable: (refs: string[]) => boolean | Promise<boolean>) {
  const wrong: string[] = [], ids = change.sections.map(s => s.id);
  if (new Set(ids).size !== ids.length) wrong.push("栏目 id 有重复");
  for (const s of change.sections) {
    if (isNew !== s.pages.length > 0) wrong.push(isNew ? `${s.id}：写两三页打算写的（pages），第一页会先写成样张` : `${s.id}：空间已经有页面，不填 pages`);
    if (s.sample && !pageExists(app, change.spaceId, s.sample)) wrong.push(`${s.id}：样张页面不存在 ${s.sample}`);
    for (const p of s.pages) {
      if (!checkSlug(p.slug).startsWith(`${s.folder}/`)) wrong.push(`${s.id}：${p.slug} 不在栏目的目录 ${s.folder}/ 下`);
      if (!await readable(p.sources)) wrong.push(`${s.id}：「${p.title}」的依据里有找不到或读不到的材料，用 search 拿到材料 id 再写`);
    }
  }
  if (wrong.length) throw new HttpError(400, `提纲没有收下，改好再提交：\n${wrong.map(w => `- ${w}`).join("\n")}`);
}

function summaryText(change: OutlineChange) {
  const { sections, questions } = change;
  if (change.revision) return [...revisionRows(change).map(r => r.label), "只调整栏目，原有页面不移动、不删除。", ...questions].join("\n");
  return [sections.map(s => `- ${s.name}：${s.answers}${s.pages.length ? `\n  先写样张「${s.pages[0].title}」${s.pages.length > 1 ? `，还打算写${s.pages.slice(1).map(p => `「${p.title}」`).join("")}` : ""}` : ""}`).join("\n"),
    questions.length ? `要你定的：\n${questions.map(q => `- ${q}`).join("\n")}` : ""].filter(Boolean).join("\n\n");
}

const changeOf = (p: Proposal) => p.change as OutlineChange;
const titleOf = async (app: App, change: OutlineChange) => {
  const title = change.revision ? revisionRows(change).map(r => r.label) : change.sections.map(s => s.name);
  return `「${(await getSpace(app, change.spaceId)).name}」的目录提纲：${title.join("、")}`;
};
function checkedSections(spaceId: string, sections: NonNullable<OutlineInput["sections"]>) {
  const planned = sections.map(({ id, pages, ...s }) => ({ ...sectionDefaults(id, s), pages }));
  return resolveWriting(planned).map(s => ({ ...s, ...checkedSection(spaceId, s) }));
}

export const wikiOutlineProposalKind: ProposalKind = {
  id: OUTLINE_KIND, label: "Wiki 目录提纲", store: "proposals", schema: outlineSchema,
  async create(app, input, caller) {
    const { space, ...content } = input as OutlineInput;
    const { id: spaceId, kind } = await getSpace(app, space);
    if (!await can(app, caller.userId, "wiki.write", spaceId)) throw new HttpError(403, `不能为这个空间提目录提纲：${spaceId}`);
    await requireNoOpenOutline(app, spaceId);
    if (!!content.sections === !!content.edits) throw new HttpError(400, "首次起草填 sections，调整已有提纲填 edits，只交一种");
    const change: OutlineChange = content.edits
      ? await planRevision(app, spaceId, caller, content.edits, content.questions)
      : { spaceId, questions: content.questions, sections: checkedSections(spaceId, content.sections!) };
    if (!change.revision) await checkOutline(app, change, await isNewWiki(app, spaceId), async refs => !refs.length || await refsVisible(app, caller.userId, refs));
    const level: Level = kind === "personal" ? { level: "personal", spaceId, userId: (await spaceJobUser(app, spaceId))! } : { level: "space", spaceId };
    return {
      ref: { kind: OUTLINE_KIND, id: newId("p") }, from: level, to: level, title: await titleOf(app, change), change,
      origin: { type: caller.runId ? "agent" : "human", ...caller }, evidence: { refs: [...new Set(change.sections.flatMap(s => s.pages.flatMap(p => p.sources)))] },
      state: "pending", nativeState: "pending", version: "", decision: null, decided: null, expiresAt: null, undoUntil: null, resultRefs: [], createdAt: now(),
    };
  },
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: OUTLINE_KIND }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: OUTLINE_KIND, id }),
  visibleTo: (app, userId, proposals) => seqMap(proposals, p => can(app, userId, "wiki.view", changeOf(p).spaceId)),
  decision: (_app, p) => ({ action: "space.manage", spaceId: changeOf(p).spaceId }),
  async validate(app, p) {
    const { spaceId, revision } = changeOf(p);
    if (editableOutline(app, spaceId, revision?.base).sections.length && !revision)
      throw new HttpError(409, "这个空间已经有目录提纲了，请从当前提纲发起调整");
  },
  async preview(_app, p) {
    const { spaceId, sections, questions } = changeOf(p);
    return [
      ...(questions.length ? [{ label: "要你定的", before: null, after: questions.map(q => `- ${q}`).join("\n") }] : []),
      ...(changeOf(p).revision ? revisionRows(changeOf(p)).map(({ id: _, ...r }) => r)
        : sections.map(({ pages, ...s }) => ({ label: `栏目：${s.name}`, before: null, after: [sectionText(spaceId, s, sections),
        pages.length ? `打算写的页（第一页先写成样张）\n${pages.map(x => `- ${x.title}（${x.slug}）：${x.who}${x.sources.length ? `\n  依据：${x.sources.join("、")}` : ""}`).join("\n")}` : ""].filter(Boolean).join("\n\n") }))),
    ];
  },
  async revise(app, p, input) {
    if (changeOf(p).revision) throw new HttpError(400, "调整已有提纲请按对照采纳，或不采纳后重新说明要改什么");
    const { questions, spaceId, sections } = changeOf(p), known = new Set(p.evidence.refs), edited = editedOutline.safeParse(input);
    if (!edited.success) throw new HttpError(400, `提纲没有收下：${issuesText(edited.error)}`);
    const change: OutlineChange = { spaceId, questions, sections: checkedSections(spaceId, edited.data.sections) };
    // 依据只能是提出时查过的那些：之后材料删了或收了权限，不挡着人采纳。
    await checkOutline(app, change, sections.some(s => s.pages.length), refs => refs.every(r => known.has(r)));
    return { title: await titleOf(app, change), change };
  },
  async adopt(app, p, caller) {
    const { spaceId, sections, revision } = changeOf(p);
    const current = editableOutline(app, spaceId, revision?.base);
    if (revision) {
      const removed = revisionRows(changeOf(p)).filter(r => r.after === null).map(r => r.id);
      await writeSections(app, spaceId, sections.map(({ pages: _, ...s }) => s), caller.userId, "采纳栏目调整", removed);
      return { ...p, resultRefs: [], undoUntil: null };
    }
    if (current.sections.length) throw new HttpError(409, "目录提纲已经变化，请重新核对");
    await writeSections(app, spaceId, sections.map(({ pages, ...s }, i) => ({ ...s, order: i + 1 })), caller.userId, "采纳提纲提议");
    // 用到时再引入：写作那一串会绕回模块的登记，登记时这个种类得已经就绪。
    const { startSamples } = await import("./samples.ts");
    await startSamples(app, p, caller.userId);
    return { ...p, resultRefs: [], undoUntil: null };
  },
  summary: p => ({ text: summaryText(changeOf(p)), link: "#/evolution" }),
};
