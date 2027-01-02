import { lstatSync } from "node:fs";
import { all, one, tx, type Db } from "../../../core/db.ts";
import { visibleRuns, type RunAudience } from "../../identity/run-scope.ts";
import { artifactPath, publishedLinks, type HashedArtifact } from "../run/artifact-links.ts";

/** Grants are resolved in the calling identity's context. The worker receives no login or tool token. */
export type SandboxScope = {
  spaces: string[];
  viewer?: RunAudience;
  readable: string[];
  restricted: { sql: string; params: string[] };
} | null;

/** Two folders of the data directory hold what people attached and what runs handed in. */
export type AssetFolder = "files" | "artifacts";
/** `links`: the published files that share an inode with others, and the inode each was checked against. */
export type SandboxAssets = { names: string[]; links: Record<string, string> };

// Let the planner see how few spaces are requested. Keep a single binding for very large lists.
function spaceList(spaces: string[]) {
  return spaces.length > 500
    ? { sql: "select value from json_each(?)", params: [JSON.stringify(spaces)] }
    : { sql: spaces.map(() => "?").join(","), params: spaces };
}

/** Same predicate as canReadRun, for one artifact or for all. A run may have read several spaces. */
function artifactRule(scope: NonNullable<SandboxScope>) {
  const filter = visibleRuns(scope.viewer, "r"), spaces = spaceList(scope.spaces);
  return { join: scope.viewer ? "join runs r on r.id=a.run_id" : "", spaces: spaces.sql, filter: filter.sql, params: [...spaces.params, ...filter.params] };
}

/** On `sources` with its space as `s`. External document grants stay behind the source API. */
function sourceRule(scope: NonNullable<SandboxScope>) {
  const spaces = spaceList(scope.readable), { restricted } = scope;
  return { spaces: spaces.sql, filter: `${restricted.sql}
    and (sources.kind != 'doc' or (coalesce(json_extract(s.settings,'$.larkAccess'),0)=0 and sources.visibility != 'lark-access'))`,
  params: [...spaces.params, ...restricted.params] };
}

async function allowedArtifacts(db: Db, scope: SandboxScope) {
  if (!scope) return all<{ id: string }>(db, "select id from run_artifacts");
  if (!scope.spaces.length) return [];
  const rule = artifactRule(scope);
  return all<{ id: string }>(db, `select a.id from run_artifacts a ${rule.join}
    where a.space_id in (${rule.spaces}) and ${rule.filter}`, ...rule.params);
}

async function allowedFiles(db: Db, scope: SandboxScope) {
  // The unrestricted view shows every file without asking.
  if (!scope?.readable.length) return [];
  const rule = sourceRule(scope);
  // Materialize only ids. This prevents the planner from starting at origin and probing one
  // source per attachment in the entire instance. CROSS JOIN keeps that order in SQLite.
  return (await all<{ name: string; variant: string | null }>(db, `with readable as materialized (
      select sources.id from sources join spaces s on s.id=sources.space_id
      where sources.space_id in (${rule.spaces}) and sources.deleted_at is null and ${rule.filter}
    )
    select distinct f.name, v.file variant
    from readable cross join stored_file_refs f
    left join file_variants v on v.original=f.name and v.status='done'
    where f.target=readable.id and f.origin in ('sources','lark_messages')`,
    ...rule.params)).flatMap(row => row.variant ? [row.name, row.variant] : [row.name]);
}

/** Everything a person may see in one folder, for listing it. Only the read worker calls this.
 * Finish the read transaction before walking the filesystem. */
export async function readSandboxAssets(db: Db, home: string, scope: SandboxScope, folder: AssetFolder): Promise<SandboxAssets> {
  if (folder === "files") return { names: await allowedFiles(db, scope), links: {} };
  const { names, siblings } = await tx(db, async () => {
    const names = (await allowedArtifacts(db, scope)).map(a => a.id);
    // Count every published sibling, including those from other runs. Expose only the caller's grants.
    const siblings = names.length ? await all<HashedArtifact>(db, `select id, entry, sha from run_artifacts where sha in (
      select sha from run_artifacts where sha in (select sha from run_artifacts where id in (select value from json_each(?)))
      group by sha having count(*) > 1)`, JSON.stringify(names)) : [];
    return { names, siblings };
  }, { mode: "deferred" });
  return { names, links: Object.fromEntries(publishedLinks({ home }, siblings, new Set(names))) };
}

/** One attachment, as it is opened: the original, or the smaller copy made of it. */
export async function mayReadFile(db: Db, scope: SandboxScope, name: string) {
  if (!scope) return true;
  if (!scope.readable.length) return false;
  const originals = await all<{ original: string }>(db, "select original from file_variants where file=? and status='done'", name);
  const names = [name, ...originals.map(o => o.original)], rule = sourceRule(scope);
  // From the name: an attachment is in a few sources, a space has many.
  return !!await one(db, `select 1 from stored_file_refs f cross join sources cross join spaces s
    where f.name in (${names.map(() => "?").join(",")}) and f.origin in ('sources','lark_messages')
      and sources.id=f.target and s.id=sources.space_id
      and sources.space_id in (${rule.spaces}) and sources.deleted_at is null and ${rule.filter} limit 1`, ...names, ...rule.params);
}

/** One artifact, as it is opened, with what its file's other links have to be. */
export async function mayReadArtifact(db: Db, home: string, scope: SandboxScope, id: string): Promise<{ allowed: boolean; links: Record<string, string> }> {
  let row: HashedArtifact | undefined;
  if (!scope) row = await one<HashedArtifact>(db, "select id, entry, sha from run_artifacts where id=?", id);
  else if (scope.spaces.length) {
    const rule = artifactRule(scope);
    row = await one<HashedArtifact>(db, `select a.id, a.entry, a.sha from run_artifacts a ${rule.join}
      where a.id=? and a.space_id in (${rule.spaces}) and ${rule.filter}`, id, ...rule.params);
  }
  if (!row) return { allowed: false, links: {} };
  const shared = row.sha && (lstatSync(artifactPath({ home }, row), { bigint: true, throwIfNoEntry: false })?.nlink ?? 0n) > 1n;
  const siblings = shared ? await all<HashedArtifact>(db, "select id, entry, sha from run_artifacts where sha=?", row.sha) : [];
  return { allowed: true, links: Object.fromEntries(publishedLinks({ home }, siblings, new Set([id]))) };
}
