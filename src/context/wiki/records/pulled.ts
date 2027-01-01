import type { App } from "../../../core/app.ts";
import { onTxEnd, tx } from "../../../core/db.ts";
import { sha256 } from "../../../core/util.ts";
import { extend } from "../../../kernel/modules/extension-points.ts";
import type { PeerFiles } from "../../../kernel/peers/pull.ts";
import { DEF_DIR } from "../../metrics/definitions.ts";
import { bindSourceAddress } from "../../shared/addresses/source.ts";
import type { Snapshot } from "../pages/revision.ts";
import { definitionPublisher, sameDefinition } from "./definitions.ts";
import { bindDefinition, commitDefinitions, definitionLocation, definitionMatches, definitionRows, definitionSnapshot, replaceDefinition, unbindDefinition, type DefinitionRow, type Files } from "./files.ts";

type Place = { space: string; uri: string };
type Was = Map<string, { file: string | null; index: string; settled: boolean }>;

/** 路径不合规的读不出来，不能因此中断整次拉取，留给 omem wiki definitions 列出。 */
function look(app: App, id: string, at: Place) {
  try { return definitionSnapshot(app, id, at); } catch { return undefined; }
}
const beside = (at: Place, side: "local" | "remote"): Place =>
  ({ space: at.space, uri: `work/${DEF_DIR}/` + definitionLocation(at).slice(`${at.space}/definitions/`.length).replace(/\.md$/, `.${side}.md`) });

/** 合并之前记下这台上每份口径的文件，以后才分得清哪些本来就没对上。 */
async function before(app: App): Promise<Was> {
  const was: Was = new Map();
  for (const r of await definitionRows(app)) {
    if (r.deleted) continue;
    const file = look(app, r.id, r);
    was.set(r.id, { file: file ? sha256(file.text) : null, index: r.hash,
      settled: r.bound ? definitionMatches(r.bound, { ...r, index: r.hash }, file ?? null) : !file || await sameDefinition(app, file.text, r.text) });
  }
  return was;
}

/**
 * 材料按行合并，知识库按 Git 合并，同一份口径的索引和文件可能各取一边。以索引里较新的那版为正文，文件跟着它，
 * 盘上不一样的放在旁边。这台本来就没对上的不动。归属沿用原来的时间，两台来回拉取时不互相顶替。
 */
async function settle(app: App, was: Was, { conflicts, preferRemote, log }: Parameters<Awaited<ReturnType<PeerFiles>>>[0]) {
  const left = new Set(conflicts.map(path => path.replaceAll("\\", "/"))), files: Files = new Map();
  const aside: string[] = [], orphans: string[] = [], skipped = new Map<string, number>();
  const keep = (id: string, at: Place, file: Snapshot, side: "local" | "remote") => {
    const to = beside(at, side), old = look(app, id, to);
    if (old === undefined) return false;
    if (old?.text !== file.text) replaceDefinition(app, id, to, old, file.text, files);
    return aside.push(definitionLocation(to));
  };
  const publishers = new Map<string, Awaited<ReturnType<typeof definitionPublisher>>>();
  const publish = async (r: DefinitionRow) => {
    if (!publishers.has(r.space)) publishers.set(r.space, await definitionPublisher(app, r.space));
    const page = await publishers.get(r.space)!(r.text);
    for (const link of page.links) await bindSourceAddress(app, link.address, link.id);
    return page.text;
  };
  await tx(app.db, async () => {
    const rows = await definitionRows(app), live = new Set(rows.flatMap(r => r.deleted ? [] : [`${r.space}/${r.uri}`]));
    for (const r of rows) {
      const { bound } = r;
      if (r.deleted) {
        // 对方删掉了，或者这边早删了、对方还没听说。原处又写了新的一份时，文件是那份的。
        const file = live.has(`${bound!.space}/${bound!.uri}`) ? null : look(app, r.id, bound!), path = file && definitionLocation(bound!);
        if (path && (sha256(file.text) !== bound!.hash || left.has(path) && !keep(r.id, bound!, file, "local"))) orphans.push(path);
        else if (path) {
          replaceDefinition(app, r.id, bound!, file, null, files);
          left.delete(path);
        }
        await unbindDefinition(app, r.id);
        continue;
      }
      const file = look(app, r.id, r);
      if (file === undefined || bound && definitionMatches(bound, { ...r, index: r.hash }, file)) continue;
      const bind = (text: string) => bindDefinition(app, r.id, { space: r.space, uri: r.uri, hash: sha256(text), index: r.hash }, bound?.at ?? r.updatedAt);
      if (file && await sameDefinition(app, file.text, r.text)) { await bind(file.text); continue; }
      if (!bound || r.visibility !== "space") continue;
      const prior = was.get(r.id), path = definitionLocation(r), clash = left.has(path);
      // 有冲突时盘上留的是 preferRemote 说的那边，另一边已经在旁边。没有冲突就看索引有没有换成对方的。
      const side = (clash ? preferRemote : !prior || prior.index === r.hash) ? "remote" : "local", spare = beside(r, side === "remote" ? "local" : "remote");
      if (prior && !prior.settled || file && (clash || sha256(file.text) !== prior?.file) && !keep(r.id, r, file, side)) {
        skipped.set(r.space, (skipped.get(r.space) ?? 0) + 1);
        continue;
      }
      const other = clash && look(app, r.id, spare);
      const text = other && await sameDefinition(app, other.text, r.text) ? other.text : await publish(r);
      if (other && other.text === text) replaceDefinition(app, r.id, spare, other, null, files);
      replaceDefinition(app, r.id, r, file, text, files);
      left.delete(path);
      await bind(text);
    }
    if (files.size) onTxEnd(app.db, { rollback() {}, committed: () => { commitDefinitions(app, files); } });
  });
  if (aside.length) log(`${aside.length} 份口径以较新的一版为正文，另一份放在旁边：${aside.join("、")}`);
  if (orphans.length) log(`${orphans.length} 份口径已经删掉，手改过的文件留着没动：${orphans.join("、")}`);
  for (const [space, n] of skipped) log(`${space} 有 ${n} 份口径本来就没和文件对上，这次没有动。用 omem wiki definitions ${space} 核对`);
  return [...left];
}

extend("wiki", "peerFiles", async app => {
  const was = await before(app);
  return came => settle(app, was, came);
});
