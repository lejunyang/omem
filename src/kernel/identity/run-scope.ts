/** The same SQL predicate serves indexed object lookups, lists, and related coding rounds. */
export type RunAudience = { userId: string; spaces: string[]; ownSpaces?: string[]; empty?: boolean; ownUnscoped?: boolean; ownEmpty?: boolean; also?: RunAudience };
/** In a query that also serves unrestricted readers, keep one parameter order. */
export function visibleRuns(viewer: RunAudience | undefined, alias = "runs") {
  return viewer ? runPredicate(viewer, alias) : { sql: "1=1", params: [] };
}

export function runPredicate(viewer: RunAudience, alias = "runs"): { sql: string; params: string[] } {
  const covered = (own: boolean) => {
    const scope = alias + ".scope";
    const within = "in (select value from json_each(?))";
    return `((${alias}.space_id is null or ${alias}.space_id ${within})
      and (${scope} is not null or ${own && viewer.ownUnscoped !== false ? 1 : 0})
      and (coalesce(json_array_length(${scope}),0)>0 or ${(own ? viewer.ownEmpty !== false : viewer.empty) ? 1 : 0})
      and not exists (select 1 from json_each(${scope}) j where j.value not ${within}))`;
  };
  const own = JSON.stringify(viewer.ownSpaces ?? viewer.spaces);
  const shared = JSON.stringify(viewer.spaces);
  const filter = { sql: `((coalesce(${alias}.user_id,'owner')=? and ${covered(true)}) or ${covered(false)})`, params: [viewer.userId, own, own, shared, shared] };
  // Own runs are different for each person, so intersect the predicates, not just the space lists.
  if (!viewer.also) return filter;
  const other = runPredicate(viewer.also, alias);
  return { sql: `(${filter.sql} and ${other.sql})`, params: [...filter.params, ...other.params] };
}
