import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { HttpError, now, sameJson, truncate } from "../../core/util.ts";
import type { WatchBrief } from "../../kernel/agent/session/threads.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { decideProposal, listVisibleProposals, readProposalDetail, submitHostProposal } from "../../kernel/proposals/service.ts";
import type { Proposal, ProposalKind } from "../../kernel/proposals/types.ts";
import { workBase, writeWorkFile } from "../../context/sources/work.ts";
import { playbookLocation, playbookOf, playbookPath, type CaseLite } from "./listen-cases.ts";
import { getContext, saveContext, type ListenContext } from "./listen.ts";

/**
 * 关注经验整理自己得出的改动里，改判断说明的、让它少回少提醒的，先放在提议页等本人决定（方案 docs/v2/restructure/automation-policy.md 第 5 节）；
 * 只补充“这类问题怎么查、怎么回”的照旧直接写（listen-coach.ts）。案例里没有一条是本人觉得该提醒的，不提议收紧。
 */
const KIND = "watch-standard", UNDO_MS = 7 * 86_400_000;
type Brief = Pick<WatchBrief, "handle" | "skip" | "valid">;
/** 经验里的一段，`before` 为空是新加的。 */
export type SceneEdit = { name: string; before: string | null; after: string };
type Change = { contextId: string; name: string; fileSpace: string; brief: { before: Brief | null; after: Brief } | null; scenes: SceneEdit[]; skip: string[]; remind: string[]; why: string };
const changeOf = (p: Proposal) => p.change as Change;

const REPLY = { 不回: 0, 看情况: 1, 要回: 2 } as const;
const replyOf = (section: string) => REPLY[/^- 要不要回：(\S+)/m.exec(section)?.[1] as keyof typeof REPLY] ?? 2;
/** 经验里的各段，按标题。 */
const sections = (text: string) => new Map(text.split(/\n(?=## )/).filter((x) => x.startsWith("## ")).map((x) => [x.split("\n", 1)[0].slice(3).trim(), x.trim()] as const));
const lessonsOf = (app: App, c: ListenContext) => playbookOf(app, c, Number.MAX_SAFE_INTEGER, { demos: false });

const briefOf = (c: ListenContext): Brief | null => c.brief && (c.brief.handle.length || c.brief.valid) ? { handle: c.brief.handle, skip: c.brief.skip, valid: c.brief.valid } : null;

/** 新写的各段里哪些会让它回得更少：新加的“不回”，或者原来要回的改成看情况、不回。 */
export async function tighterScenes(app: App, c: ListenContext, scenes: { name: string; text: string }[]): Promise<SceneEdit[]> {
  const old = sections(await lessonsOf(app, c));
  return scenes.flatMap(({ name, text }) => {
    const before = old.get(name) ?? null, was = before === null ? 1 : replyOf(before);
    return replyOf(text) < was ? [{ name, before, after: text }] : [];
  });
}

const said = (x: CaseLite) => `${x.asker_name || "有人"}：${truncate(x.ask.replace(/\s+/g, " "), 100)}${x.owner_reply ? ` → 你回了：${truncate(x.owner_reply.replace(/\s+/g, " "), 60)}` : ""}${x.note ? `（${truncate(x.note, 60)}）` : ""}`;
/** 本人表过态的例子：不该提醒的、该提醒的，新的在前。 */
async function examples(app: App, contextId: string) {
  const pick = async (where: string) => (await all<CaseLite>(app.db, `select * from reply_samples where context_id = ? and ${where} order by created_at desc limit 4`, contextId)).map(said);
  return {
    skip: await pick("(verdict = 'should-not' or verdict is null and decision in ('dropped','disliked') and owner_reply is null)"),
    remind: await pick("(verdict = 'should-reply' or verdict is null and (decision in ('sent','edited') or owner_reply is not null))"),
  };
}

type Stored = { id: string; state: string; version: string; origin: { userId: string }; change: Change };
const tried = async (app: App, contextId: string): Promise<Stored[]> => (await all<{ id: string; state: string; version: string; origin: string; change: string }>(app.db, "select id,state,version,origin,change from proposals where kind=? order by created_at desc", KIND))
  .map((p) => ({ ...p, origin: JSON.parse(p.origin), change: JSON.parse(p.change) as Change })).filter((p) => p.change.contextId === contextId);
const content = (c: Pick<Change, "brief" | "scenes">) => ({ brief: c.brief?.after ?? null, scenes: c.scenes.map((s) => [s.name, replyOf(s.after)]) });

/** 本人没采纳过的几条，交给下一次整理：不再提一样的。 */
export const declinedStandards = async (app: App, contextId: string) => (await tried(app, contextId)).filter((p) => p.state === "rejected").slice(0, 5)
  .map((p) => `- ${[p.change.brief ? `关注说明改成：处理 ${p.change.brief.after.handle.join("、")}；不处理 ${p.change.brief.after.skip.join("、") || "（没写）"}` : "", ...p.change.scenes.map((s) => `「${s.name}」改成不回或看情况`)].filter(Boolean).join("；")}`).join("\n");

/** 提一条；返回说给整理的助手听的一句。 */
export async function proposeStandard(app: App, c: ListenContext, runId: string, fileSpace: string, x: { brief: Brief | null; scenes: SceneEdit[]; why: string }) {
  const old = briefOf(c);
  const brief = x.brief && !sameJson(old, x.brief) ? { before: old, after: x.brief } : null;
  if (!brief && !x.scenes.length) return "";
  const { skip, remind } = await examples(app, c.id);
  const narrower = x.scenes.length > 0 || !!brief && (brief.after.skip.some((s) => !old?.skip.includes(s)) || !!old?.handle.some((h) => !brief.after.handle.includes(h)));
  if (narrower && !remind.length) return "会让提醒变少的改动没有提议：案例里没有一条是本人觉得该提醒的，光凭不该提醒的例子会越收越紧。";
  const past = await tried(app, c.id), change: Change = { contextId: c.id, name: c.name, fileSpace, brief, scenes: x.scenes, skip, remind, why: x.why };
  if (past.some((p) => p.state === "rejected" && sameJson(content(p.change), content(change)))) return "同样的改法本人没有采纳过，没有再提。";
  const waiting = past.find((p) => p.state === "pending");
  if (waiting) await decideProposal(app, { userId: waiting.origin.userId, runId: null }, { kind: KIND, id: waiting.id }, { action: "withdraw", version: waiting.version });
  const level = { level: "personal", userId: c.userId, spaceId: fileSpace } as const;
  await submitHostProposal(app, c.userId, { ref: { kind: KIND, id: "" }, from: level, to: level, title: `关注「${c.name}」：${brief ? "改关注说明" : ""}${brief && x.scenes.length ? "，" : ""}${x.scenes.length ? `${x.scenes.length} 类消息少提醒` : ""}`, change, evidence: { refs: [`run:${runId}`] } });
  return "改判断说明和让提醒变少的部分放在提议页等本人决定，采纳前照原来的处理。";
}

async function apply(app: App, p: Proposal, undo: boolean) {
  const { contextId, brief, scenes, fileSpace } = changeOf(p), c = await getContext(app, contextId);
  if (!c) throw new HttpError(409, "这个关注已经不在了");
  if (p.origin.userId !== c.userId || fileSpace !== playbookLocation(c) || !await can(app, c.userId, "listen.own") ||
      !await can(app, c.userId, "sources.edit", fileSpace)) throw new HttpError(403, "关注归属或授权已变化");
  const from = (x: { before: unknown; after: unknown }) => undo ? x.after : x.before, to = <T>(x: { before: T | null; after: T }) => undo ? x.before : x.after;
  if (brief && !sameJson(briefOf(c), from(brief))) throw new HttpError(409, "关注说明后来又改过，请到关注页直接改");
  const base = await workBase(app, fileSpace, playbookPath(c));
  let text = await lessonsOf(app, c);
  const written = sections(text);
  if (scenes.some((s) => (written.get(s.name) ?? null) !== from(s))) throw new HttpError(409, "这几段经验后来又改过，请到关注页直接改");
  if (scenes.length) {
    for (const s of scenes) {
      const next = to(s), was = written.get(s.name);
      text = was ? text.replace(was, () => next ?? "") : `${text.trimEnd()}\n\n${next}`;
    }
    await writeWorkFile(app, { base, spaceId: fileSpace, path: playbookPath(c), title: `关注「${c.name}」的经验`, text: text.replace(/\n{3,}/g, "\n\n") });
  }
  if (brief) await saveBrief(app, c, to(brief));
}
const saveBrief = (app: App, c: ListenContext, brief: Brief | null) =>
  saveContext(app, { id: c.id, kind: c.kind, brief: brief ? { ...brief, at: now(), confirmedAt: now() } : { handle: [], skip: [], valid: "", at: now(), confirmedAt: now() } });

const briefWords = (b: Brief | null) => b ? [`要处理：${b.handle.join("；")}`, `不处理：${b.skip.join("；") || "（没写）"}`, `什么样的结论值得回复：${b.valid}`].join("\n\n") : null;
export const watchStandardProposalKind: ProposalKind = {
  id: KIND, label: "关注的提醒标准", store: "proposals", quiet: true,
  list: (app, query, caller) => listVisibleProposals(app, caller, { ...query, kind: KIND }),
  read: (app, id, caller) => readProposalDetail(app, caller, { kind: KIND, id }),
  // 里面有群里的原话，只给决定的人。
  visibleTo: (_app, _userId, entries) => entries.map(() => false),
  decision: (_app, p) => p.origin.userId ? { action: "resource.decide", ownerId: p.origin.userId } : null,
  async validate() {},
  async preview(_app, p) {
    const { brief, scenes, skip, remind, why } = changeOf(p), list = (xs: string[]) => xs.map((x) => `- ${x}`).join("\n");
    return [
      ...(brief ? [{ label: "关注说明", before: briefWords(brief.before), after: briefWords(brief.after) }] : []),
      ...scenes.map((s) => ({ label: `经验里的「${s.name}」`, before: s.before, after: s.after })),
      { label: "为什么", before: null, after: why },
      ...(skip.length ? [{ label: "你觉得不该提醒的例子", before: null, after: list(skip) }] : []),
      ...(remind.length ? [{ label: "你觉得该提醒的例子（采纳后这类还要提醒）", before: null, after: list(remind) }] : []),
    ];
  },
  async adopt(app, p) {
    await apply(app, p, false);
    return { ...p, resultRefs: [], undoUntil: new Date(Date.now() + UNDO_MS).toISOString() };
  },
  async undo(app, p) {
    await apply(app, p, true);
    return { ...p, state: "withdrawn", undoUntil: null };
  },
  summary(p) {
    const { name, brief, scenes, contextId } = changeOf(p);
    return { text: `整理「${name}」的案例以后建议：${[brief ? "改写关注说明" : "", scenes.length ? `${scenes.map((s) => `「${s.name}」`).join("")}以后少回少提醒` : ""].filter(Boolean).join("；")}。采纳前照原来的处理。`, link: `#/listen/${contextId}` };
  },
};
