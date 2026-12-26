import { all, tx, type Db } from "../../../core/db.ts";
import { visibleRuns, type RunAudience } from "../../identity/run-scope.ts";
import { publishedLinks, type HashedArtifact } from "../run/artifact-links.ts";

/** Grants are resolved in the calling identity's context. The worker receives no login or tool token. */
export type SandboxScope = {
  spaces: string[];
  viewer?: RunAudience;
  readable: string[];
  restricted: { sql: string; params: string[] };
} | null;

export type SandboxAssets = { artifacts: string[]; artifactLinks: Record<string, string>; files: string[] };

// Let the planner see how few spaces are requested. Keep a single binding for very large lists.
function spaceList(spaces: string[]) {
  return spaces.length > 500
    ? { sql: "select value from json_each(?)", params: [JSON.stringify(spaces)] }
    : { sql: spaces.map(() => "?").join(","), params: spaces };
}

async function allowedArtifacts(db: Db, scope: SandboxScope) {
  if (!scope) return all<{ id: string }>(db, "select id from run_artifacts");
  if (!scope.spaces.length) return [];
  // Same predicate as canReadRun, once for the batch. A run may have read several spaces.
  const filter = visibleRuns(scope.viewer, "r");
  const spaces = spaceList(scope.spaces);
  return all<{ id: string }>(db, `select a.id from run_artifacts a
    ${scope.viewer ? "join runs r on r.id=a.run_id" : ""}
    where a.space_id in (${spaces.sql}) and ${filter.sql}`,
    ...spaces.params, ...filter.params);
}

async function allowedFiles(db: Db, scope: SandboxScope) {
  // The unrestricted view already exposes all files. External document grants stay behind the source API.
  if (!scope?.readable.length) return [];
  const { restricted } = scope;
  const spaces = spaceList(scope.readable);
  // Materialize only ids. This prevents the planner from starting at origin and probing one
  // source per attachment in the entire instance. CROSS JOIN keeps that order in SQLite.
  return (await all<{ name: string; variant: string | null }>(db, `with readable as materialized (
      select sources.id from sources join spaces s on s.id=sources.space_id
      where sources.space_id in (${spaces.sql}) and sources.deleted_at is null and ${restricted.sql}
        and (sources.kind != 'doc' or (coalesce(json_extract(s.settings,'$.larkAccess'),0)=0 and sources.visibility != 'lark-access'))
    )
    select distinct f.name, v.file variant
    from readable cross join stored_file_refs f
    left join file_variants v on v.original=f.name and v.status='done'
    where f.target=readable.id and f.origin in ('sources','lark_messages')`,
    ...spaces.params, ...restricted.params)).flatMap(row => row.variant ? [row.name, row.variant] : [row.name]);
}

/** Only the read worker calls this. Finish the read transaction before walking the filesystem. */
export async function readSandboxAssets(db: Db, home: string, scope: SandboxScope): Promise<SandboxAssets> {
  const { artifacts, siblings, files } = await tx(db, async () => {
    const artifacts = (await allowedArtifacts(db, scope)).map(a => a.id);
    // Count every published sibling, including those from other runs. Expose only the caller's grants.
    const siblings = artifacts.length ? await all<HashedArtifact>(db, `select id, entry, sha from run_artifacts where sha in (
      select sha from run_artifacts where sha in (select sha from run_artifacts where id in (select value from json_each(?)))
      group by sha having count(*) > 1)`, JSON.stringify(artifacts)) : [];
    return { artifacts, siblings, files: await allowedFiles(db, scope) };
  }, { mode: "deferred" });
  const artifactLinks = Object.fromEntries(publishedLinks({ home }, siblings, new Set(artifacts)));
  return { artifacts, artifactLinks, files };
}
