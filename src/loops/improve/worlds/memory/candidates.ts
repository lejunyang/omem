import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { truncate } from "../../../../core/util.ts";
import { runUser } from "../../../../kernel/agent/run/runs.ts";
import { getMemory } from "../../../../context/memory/store.ts";
import { questionOf, type RunRow } from "../../replay/questions.ts";
import type { RecallCase } from "./recall.ts";

/**
 * Questions about carrying, from what really was said: `memory_recalls` has every memory put in front of a run and
 * whether its answer named it. These are candidates. An answer that names no memory may have been written with one all
 * the same, and one that was looked up may only have been mentioned: somebody looks at each before it counts
 * (`marksText`, `readMarks`).
 */
export type Candidate = RecallCase & {
  at: string;
  /** What it was given by itself, and what it looked up and used. */
  given: { id: string; via: "lesson" | "passive" | "recall"; used: boolean }[];
};

/** Up to `limit` whose answer used a memory (`want` names them) and as many whose answer used none (`want` is empty), spread over the time since `since`. */
export async function recallCandidates(app: App, o: { since: string; limit: number }): Promise<Candidate[]> {
  const runs = await all<RunRow>(app.db, `select r.id, r.kind, r.space_id, r.status, r.input, r.output, r.ai, r.error, r.created_at, r.started_at, r.finished_at from runs r
    where r.kind in ('ask', 'agent') and r.status = 'done' and r.created_at >= ? and exists (select 1 from memory_recalls m where m.run_id = r.id and m.purpose = 'answer') order by r.created_at, r.id`, o.since);
  const used: Candidate[] = [], quiet: Candidate[] = [], seen = new Set<string>();
  for (const r of runs) {
    const userId = await runUser(app, r.id), q = await questionOf(app, r, userId), text = q?.question.trim();
    // The same words again (a reminder, a task given every day) are one question.
    if (!q || !text || seen.has(text)) continue;
    seen.add(text);
    const given = (await all<{ id: string; via: Candidate["given"][number]["via"]; used: number }>(app.db, `select memory_id id, via, max(used) used from memory_recalls
      where run_id = ? and purpose = 'answer' and memory_id in (select id from memories) group by memory_id, via order by max(used) desc, via, min(id)`, r.id))
      .map(g => ({ ...g, used: !!g.used })).filter(g => g.used || g.via !== "recall");
    const want = [...new Set(given.filter(g => g.used).map(g => g.id))];
    (want.length ? used : quiet).push({ id: r.id, text, userId, spaceId: q.spaceId, ...(q.kind === "ask" ? { chat: true } : { agent: q.spec! }), want, at: r.created_at, given });
  }
  const spread = (list: Candidate[]) => list.length <= o.limit ? list : Array.from({ length: o.limit }, (_, i) => list[Math.floor((i * list.length) / o.limit)]);
  return [...spread(used), ...spread(quiet)];
}

const VIA = { lesson: "随说明带上", passive: "按消息带上", recall: "自己查到" };
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const SEEN = "看过";

/** The candidates as a list to tick. What was said is quoted line by line, so nothing in it can pass for a heading or a mark. */
export async function marksText(app: App, candidates: Candidate[]): Promise<string> {
  return [
    `# 这几句话该带哪几条记忆

一题一节。在该带的记忆前打勾，一条都不该带就全部去掉；看完在“${SEEN}”前打勾，没打勾的题不用。
已经打上勾的，是当时的回答引用过的。没引用不等于没用上，引用了也可能只是顺带提到。漏了的可以自己加一行 \`- [x] mem:<id>\`。`,
    ...await seqMap(candidates, async c => [
      `## ${c.id}`,
      `${c.chat ? "对话里的一句话" : `交给 ${c.agent} 的任务`}，${c.at.slice(0, 10)}`,
      truncate(c.text, 1500).split("\n").map(l => `> ${l}`).join("\n"),
      [`- [ ] ${SEEN}`, ...await seqMap(c.given.filter((g, i) => c.given.findIndex(x => x.id === g.id) === i), async g => {
        const m = await getMemory(app, g.id);
        return `- [${c.want.includes(g.id) ? "x" : " "}] mem:${g.id} ${flat(truncate(m.subject ? `${m.subject}：${m.content}` : m.content, 200))}（${VIA[g.via]}${g.used ? "，引用过" : ""}）`;
      })].join("\n"),
    ].join("\n\n")),
  ].join("\n\n") + "\n";
}

/** The ones somebody has looked at, with what they ticked. */
export function readMarks(text: string, candidates: Candidate[]): Candidate[] {
  const known = new Map(candidates.map(c => [c.id, c]));
  return text.split(/^## /m).slice(1).flatMap(part => {
    const c = known.get(part.slice(0, part.search(/\s/))), ticked = [...part.matchAll(/^- \[[xX]\] (\S+)/gm)].map(m => m[1]);
    return c && ticked.includes(SEEN) ? [{ ...c, want: [...new Set(ticked.flatMap(t => t.startsWith("mem:") ? [t.slice(4)] : []))] }] : [];
  });
}
