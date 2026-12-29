import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { backOnly, listPeers, peerFetch } from "../../../kernel/peers/peers.ts";
import { becameIn, historiesApart, joined, rewritings, type HistoryState, type StagedHistory } from "../../../kernel/peers/library-history.ts";
import { findErased, type Plan } from "./find.ts";
import { gitText } from "./log.ts";

/**
 * The other devices of a rewritten history. Before one is made, every paired device has to have given what it has and
 * carried out the same deletions: asked one by one (`library-history`, kernel/peers/peer-exec.ts). After it, each goes
 * over to the new one: the commits both had are the ones made there, and what only this device has is written again on
 * top of them, cleaned by the same rules.
 */
export async function devicesBehind(app: App, plan: Plan): Promise<string[]> {
  const out: string[] = [], wiped = plan.deletions.map((d) => d.id), own = new Set(rewritings(app.libraryDir).map((r) => r.id));
  for (const peer of listPeers(app)) {
    const { id } = peer;
    let res: Response;
    try {
      res = await peerFetch(app, id, "/api/peer/exec", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ command: "library-history" }), timeoutMs: 30_000 });
    } catch (e) {
      out.push(`连不上 ${id}，不知道它还有没有没同步过来的改动（${(e as Error).message}）：${backOnly(peer) ? "它是反过来连这台的，这台的服务开着才问得到，先别停服务；" : ""}等它上线；不再用的先取消配对，omem peer remove ${id}`);
      continue;
    }
    // Someone else's server that lends or shares something: no copy of this library there.
    if (res.status === 403) continue;
    const body = await res.json() as { result?: HistoryState; error?: string };
    if (!res.ok || !body.result) { out.push(`${id} 上的 omem 版本旧，不认识清理过的历史：先更新它（${body.error ?? res.status}）`); continue; }
    const { head, rewritings: theirs, erasures } = body.result, late = wiped.filter((e) => erasures[e] !== "erased").length;
    if (theirs.some((r) => !own.has(r))) out.push(`${id} 清理过知识库的历史，这台还没换过来：先 omem erase-history --from ${id}`);
    else if (head && !plan.history.at.has(head)) out.push(`${id} 有还没同步过来的改动：先 omem peer pull ${id}，接着马上再来`);
    if (late) out.push(`${id} 还没做完其中 ${late} 次删除：在那台上从这台拉取一次，等它擦掉`);
  }
  return out;
}

/** Machines this one pulled from over SSH, without being paired: they cannot be asked. */
export const unasked = async (app: App) => {
  const paired = new Set(listPeers(app).map((p) => p.id));
  return (await all<{ key: string }>(app.db, "select key from kv where key >= 'pull_since:' and key < 'pull_since;' order by key")).map((r) => r.key.slice("pull_since:".length)).filter((h) => !paired.has(h));
};

/** What going over to the history of another device's library would do here; `library`: a copy of theirs. Throws when there is nothing to go over to. */
export async function planSwitch(app: App, library: string | StagedHistory): Promise<Plan> {
  const apart = historiesApart(app.libraryDir, library);
  if (!apart) throw new Error("不用换：两边的历史是接得上的，照常拉取就行");
  if (apart.whose === "theirs") throw new Error("那台还是清理历史之前的，要在那台上换，不是这台");
  const became = becameIn(joined(rewritings(app.libraryDir), rewritings(library))), mine = gitText(app.libraryDir, ["rev-list", "--all", "HEAD"]).split("\n");
  const known = new Map(mine.flatMap((c) => { const n = became(c); return n ? [[c, n] as const] : []; }));
  const missing = typeof library !== "string" ? [...known.values()].findIndex(id => !library.trees.has(id))
    : gitText(library, ["cat-file", "--batch-check=%(objecttype)"], [...known.values()].join("\n")).split("\n").findIndex((l) => l !== "commit");
  if (missing >= 0) throw new Error(`那台的历史里缺 ${[...known.values()][missing].slice(0, 10)}，换不过去`);
  const plan = await findErased(app, app.libraryDir, { known }), tip = known.get(plan.history.head);
  if (tip && (typeof library === "string" ? gitText(library, ["rev-parse", `${tip}^{tree}`]) : library.trees.get(tip)) !== plan.history.commits[plan.history.at.get(plan.history.head)!].tree)
    throw new Error("这台的页面里还有那边已经清掉的内容，说明那次删除还没在这台做完：先从那台拉取一次，等它擦掉，再来");
  return plan;
}
