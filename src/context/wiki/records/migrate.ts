import type { App } from "../../../core/app.ts";
import { dbTurn, onTxEnd, tx } from "../../../core/db.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { audit, requirePerm } from "../../../kernel/identity/permissions.ts";
import { listDefinitions } from "../../metrics/definitions.ts";
import { getSource, type Source } from "../../sources/store.ts";
import { workRevision, writeWorkFile, workUri } from "../../sources/work.ts";
import { checkDefinitionHome, definitionPublisher, sameDefinition, saveDefinition, useWikiDefinitions, type Publication } from "./definitions.ts";
import { bindDefinition, commitDefinitions, definitionBinding, definitionMatches, definitionSnapshot, unbindDefinition, type Files } from "./files.ts";

type Input = { user: string; space: string; paths?: string[]; apply?: string; sync?: boolean };
/** bind 是文件还在、只缺归属。restore 是归属还指着以前的地方、文件没了，按索引里的正文写回来。 */
type Plan = { how: "write" | "bind" | "restore" | "sync"; source: Source; text: string; publication?: Publication; disk: string | null };
type Issue = { path: string; reason: "occupied" | "changed" | "missing" | "invalid" | "blocked" };

async function inspect(app: App, input: Input) {
  const { space, user, sync } = input;
  if (!await useWikiDefinitions(app, space, user)) throw new HttpError(403, "当前空间不能发布 Wiki 数据口径");
  await requirePerm(app, user, "wiki.write", space);
  await requirePerm(app, user, "sources.edit", space);
  await checkDefinitionHome(app, space);
  const requested = input.paths?.length ? new Set(input.paths.map(workUri)) : undefined;
  if (sync && !requested) throw new HttpError(400, "从磁盘同步前逐个指定要核对的口径路径");
  const bodies = new Map<string, string>();
  const defs = (await listDefinitions(app, [space], user, bodies)).filter(d => !d.restricted && (!requested || requested.has(workUri(d.path))));
  if (requested && requested.size !== defs.length) throw new HttpError(404, "选中的口径不存在或已无法读取");
  const plans: Plan[] = [], issues: Issue[] = [];
  let ready = 0, links = 0;
  const publish = await definitionPublisher(app, space);
  for (const d of defs) {
    const s = await getSource(app, d.id), loc = { space, uri: s.uri, index: s.hash };
    const text = bodies.get(s.id), path = d.path;
    if (s.deletedAt || s.spaceId !== space || s.visibility !== "space" || text === undefined || sha256(text) !== s.hash)
      throw new HttpError(409, "预检时口径已有修改，请重试");
    const bound = await definitionBinding(app, s.id);
    const away = !!bound && (bound.space !== space || bound.uri !== s.uri);
    let file, old;
    try {
      file = definitionSnapshot(app, s.id, loc);
      old = away && definitionSnapshot(app, s.id, bound);
    } catch { issues.push({ path, reason: "invalid" }); continue; }
    if (bound && definitionMatches(bound, loc, file)) { ready++; continue; }
    if (sync) {
      if (bound && !away && file?.text.trim() && bound.index === s.hash) plans.push({ how: "sync", source: s, text: file.text, disk: file.revision });
      else issues.push({ path, reason: !file ? "missing" : bound ? "changed" : "occupied" });
      continue;
    }
    if (file) {
      if (await sameDefinition(app, file.text, text)) plans.push({ how: "bind", source: s, text: file.text, disk: file.revision });
      else issues.push({ path, reason: bound ? "changed" : "occupied" });
      continue;
    }
    if (bound && !away) { issues.push({ path, reason: "missing" }); continue; }
    // 以前的位置上有没同步的手改，照索引写会漏掉它。
    if (old && sha256(old.text) !== bound!.hash) { issues.push({ path, reason: "changed" }); continue; }
    if (!bound && !d.layout) { issues.push({ path, reason: "blocked" }); continue; }
    const publication = await publish(text);
    links += publication.links.length;
    plans.push({ how: bound ? "restore" : "write", source: s, text, publication, disk: null });
  }
  const version = plans.map(p => [p.how, p.source.id, p.source.uri, workRevision(p.source), p.disk, sha256(p.publication?.text ?? p.text)]);
  const revision = sha256(JSON.stringify([space, user, !!sync, version, issues]));
  const count = (how: Plan["how"]) => plans.filter(p => p.how === how).length;
  return { plans, report: { space, scanned: defs.length, ready, changed: plans.length, bound: count("bind"), restored: count("restore"), links, issues, revision } };
}

/** 在空间内显式接管旧口径，补上丢了的归属和文件。不改来源编号、行号、版本、核对时间或适用范围。 */
export async function migrateDefinitions(app: App, input: Input) {
  return dbTurn(async () => {
    const { user, space, apply } = input;
    const { plans, report } = await inspect(app, input);
    if (apply === undefined) return { ...report, applied: false };
    if (apply !== report.revision) throw new HttpError(409, "预检后口径、阅读范围或文件已变化，请重新核对");
    if (!plans.length) return { ...report, applied: true };
    const files: Files = new Map();
    await tx(app.db, async () => {
      const latest = await inspect(app, input);
      if (latest.report.revision !== apply) throw new HttpError(409, "口径已经变化，请重新预检");
      for (const plan of latest.plans) {
        const { source: s, disk, publication, text } = plan;
        if (plan.how === "restore") await unbindDefinition(app, s.id);
        if (publication) await saveDefinition(app, { source: s, publication }, files);
        else if (plan.how === "bind") await bindDefinition(app, s.id, { space, uri: s.uri, hash: sha256(text), index: s.hash });
        else await writeWorkFile(app, {
          spaceId: space, path: s.uri, text, base: workRevision(s), mode: "replace", definitionDiskBase: disk!, readers: [user],
        });
      }
      await audit(app, user, input.sync ? "wiki.definitions.sync" : "wiki.definitions.migrate", space, {
        revision: apply, sources: plans.map(p => p.source.id), changed: plans.length,
      });
      for (const p of plans) {
        const loc = { space, uri: p.source.uri };
        const file = definitionSnapshot(app, p.source.id, loc);
        if (!file || p.publication && file.text !== p.publication.text) throw new HttpError(409, "文件有其他修改，已取消写入");
      }
      if (files.size) onTxEnd(app.db, { rollback() {}, committed: () => { commitDefinitions(app, files); } });
    });
    return { ...report, applied: true };
  });
}
