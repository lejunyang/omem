/** 一个空间的提纲还有哪一步没完，给 Wiki 页看（docs/v2/context/wiki-outline.md 第 3 节）。都从提议、运行、这一批写作和提问里看出来。 */
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { addressedTo } from "../../../kernel/asks/recipients.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { readProposal } from "../../../kernel/proposals/repository.ts";
import { proposalVisible } from "../../../kernel/proposals/service.ts";
import { getGeneration } from "../verify.ts";
import { samplesOf, SAMPLES_ASK, type SamplePage } from "./samples.ts";
import { OUTLINE_KIND } from "./schema.ts";
import { listSections } from "./sections.ts";
import { isNewWiki, lastOutline, OPEN, samplesPending, sampleWrites } from "./state.ts";

/**
 * drafting 起草中；failed 起草没交出提纲；proposed 提议等人定；declined 上一份没采纳；
 * sampling 在写样张；review 样张等人看；held 看过了、其余的页没有接着写。没开始，或者都定下来了，就是 null。
 */
export type OutlineProgress = {
  step: "drafting" | "failed" | "proposed" | "declined" | "sampling" | "review" | "held";
  runId?: string;
  /** 看得到那份提议、答得了那个提问的人才有。样张来自现成的一套时没有提议。 */
  proposalId?: string;
  askId?: string;
  samples?: SamplePage[];
};

/** 样张写完发出的那个提问；还没发时没有。 */
const samplesAsk = async (app: App, spaceId: string, since: string) => (await all<{ id: string; status: string; user_id: string; context: string }>(app.db,
  "select id, status, user_id, context from asks where created_at >= ? and context like ? order by created_at desc", since, `%"${SAMPLES_ASK}"%`))
  .find(r => { const c = JSON.parse(r.context) as { handler?: string; spaceId?: string }; return c.handler === SAMPLES_ASK && c.spaceId === spaceId; });

export async function outlineProgress(app: App, spaceId: string, userId: string): Promise<OutlineProgress | null> {
  if (!await can(app, userId, "wiki.write", spaceId) && !await can(app, userId, "space.manage", spaceId)) return null;
  const proposal = async (id: string) => await proposalVisible(app, userId, (await readProposal(app.db, { kind: OUTLINE_KIND, id }))!) ? { proposalId: id } : {};
  const last = await lastOutline(app, spaceId);
  if (last && OPEN.has(last.state)) return { step: "proposed", ...await proposal(last.id) };
  const run = await one<{ id: string; status: string; input: string; created_at: string }>(app.db, "select id, status, input, created_at from runs where kind = 'wiki-plan' and space_id = ? order by created_at desc limit 1", spaceId);
  const drafting = !!run && !JSON.parse(run.input).preview && run.created_at > (last?.created_at ?? "") && (await isNewWiki(app, spaceId) || JSON.parse(run.input).outline === true);
  if (drafting && (run.status === "queued" || run.status === "running")) return { step: "drafting", runId: run.id };
  if (drafting && run.status !== "done") return { step: "failed", runId: run.id };
  if (listSections(app, spaceId).length) {
    const write = (await sampleWrites(app, spaceId))[0], batch = write && await getGeneration(app, JSON.parse(write.input).generation);
    if (!batch?.samples) return null;
    const about = { ...("proposal" in batch.samples && await proposal(batch.samples.proposal)), samples: await samplesOf(app, batch.samples) };
    if (!batch.reportedAt) return { step: "sampling", ...about };
    const ask = await samplesAsk(app, spaceId, batch.startedAt);
    if (ask?.status === "pending") return { step: "review", ...about, ...(await addressedTo(app, ask, userId) && { askId: ask.id }) };
    return await samplesPending(app, spaceId) ? { step: "held", ...about } : null;
  }
  return last && last.state !== "applied" ? { step: "declined", ...await proposal(last.id) } : null;
}
