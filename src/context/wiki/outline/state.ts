/** 一个空间的提纲走到哪一步了：从页面、栏目文件、提议和规划运行里看出来，不另外记。 */
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { addressedTo } from "../../../kernel/asks/recipients.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { readProposal } from "../../../kernel/proposals/repository.ts";
import { proposalVisible } from "../../../kernel/proposals/service.ts";
import type { ProposalState } from "../../../kernel/proposals/types.ts";
import { pageExists } from "../store.ts";
import { OUTLINE_KIND, SAMPLES_ASK, type OutlineChange } from "./schema.ts";
import { listSections } from "./sections.ts";

/** 既没有提纲也没有页面。 */
export const isNewWiki = (app: App, spaceId: string) => !one(app.db, "select 1 from pages where space_id = ? limit 1", spaceId) && !listSections(app, spaceId).length;

const OPEN = new Set<ProposalState>(["draft", "pending", "processing"]);

/** 这个空间最近的一份提纲提议。 */
function lastOutline(app: App, spaceId: string) {
  for (const r of all<{ id: string; state: ProposalState; change: string; created_at: string; decided_at: string | null }>(app.db, "select id, state, change, created_at, decided_at from proposals where kind = ? order by created_at desc", OUTLINE_KIND)) {
    const change = JSON.parse(r.change) as OutlineChange;
    if (change.spaceId === spaceId) return { id: r.id, state: r.state, change, createdAt: r.created_at, decidedAt: r.decided_at };
  }
}

/** 一个空间同时只有一份待决定的提纲提议。 */
export function requireNoOpenOutline(app: App, spaceId: string) {
  const last = lastOutline(app, spaceId);
  if (last && OPEN.has(last.state)) throw new HttpError(409, "这个空间已经有一份收录提纲提议等着决定，先采纳或不采纳那一份");
}

/**
 * 自动规划这时不要动这个空间：新空间的提纲还没决定或者被拒绝了；或者提纲采纳了、样张写了，人还没让接着写。
 * 人主动点规划（包括在样张的提问里选继续）之后照常。
 */
export function outlineHeld(app: App, spaceId: string) {
  const last = lastOutline(app, spaceId);
  if (!last) return false;
  if (last.state === "applied") return last.change.sections.some(s => s.pages.length) && !all<{ input: string }>(app.db,
    "select input from runs where kind = 'wiki-plan' and space_id = ? and created_at > ?", spaceId, last.decidedAt).some(r => !JSON.parse(r.input).auto);
  return (OPEN.has(last.state) || last.state === "rejected" || last.state === "withdrawn") && isNewWiki(app, spaceId);
}

/** 一个栏目先写的那一页。 */
export type SamplePage = { section: string; slug: string; title: string; written: boolean };
export const samplePages = (app: App, { spaceId, sections }: OutlineChange): SamplePage[] => sections.flatMap(s => s.pages.slice(0, 1)
  .map(({ slug, title }) => ({ section: s.name, slug, title, written: pageExists(app, spaceId, slug) })));

/**
 * 还有事没完的那一步，给 Wiki 页看：drafting 起草中；failed 起草没交出提纲；proposed 提议等人定；declined 上一份没采纳；
 * sampling 在写样张；review 样张等人看；held 看过了、其余的页没有接着写。没开始，或者都定下来了，就是 null。
 */
export type OutlineProgress = {
  step: "drafting" | "failed" | "proposed" | "declined" | "sampling" | "review" | "held";
  runId?: string;
  /** 看得到那份提议、答得了那个提问的人才有。 */
  proposalId?: string;
  askId?: string;
  samples?: SamplePage[];
};

/** 样张写完发出的那个提问；还没发时没有。 */
function samplesAsk(app: App, proposalId: string, since: string) {
  const rows = all<{ id: string; status: string; user_id: string; context: string }>(app.db, "select id, status, user_id, context from asks where created_at >= ? and context like ? order by created_at desc", since, `%"${proposalId}"%`);
  return rows.find(r => JSON.parse(r.context).handler === SAMPLES_ASK);
}

export function outlineProgress(app: App, spaceId: string, userId: string): OutlineProgress | null {
  if (!can(app, userId, "wiki.write", spaceId) && !can(app, userId, "space.manage", spaceId)) return null;
  const last = lastOutline(app, spaceId);
  const step = (name: OutlineProgress["step"], more: Partial<OutlineProgress> = {}): OutlineProgress =>
    ({ step: name, ...(last && proposalVisible(app, userId, readProposal(app.db, { kind: OUTLINE_KIND, id: last.id })!) && { proposalId: last.id }), ...more });
  if (last && OPEN.has(last.state)) return step("proposed");
  if (listSections(app, spaceId).length) {
    if (last?.state !== "applied" || !outlineHeld(app, spaceId)) return null;
    const samples = samplePages(app, last.change), ask = samplesAsk(app, last.id, last.decidedAt!);
    if (!ask) return step("sampling", { samples });
    return ask.status === "pending" ? step("review", { samples, ...(addressedTo(app, ask, userId) && { askId: ask.id }) }) : step("held", { samples });
  }
  const run = one<{ id: string; status: string; input: string; created_at: string }>(app.db, "select id, status, input, created_at from runs where kind = 'wiki-plan' and space_id = ? order by created_at desc limit 1", spaceId);
  const drafting = !!run && run.created_at > (last?.createdAt ?? "") && (isNewWiki(app, spaceId) || JSON.parse(run.input).outline === true);
  if (drafting && (run.status === "queued" || run.status === "running")) return { step: "drafting", runId: run.id };
  if (drafting && run.status !== "done") return { step: "failed", runId: run.id };
  return last && last.state !== "applied" ? step("declined") : null;
}
