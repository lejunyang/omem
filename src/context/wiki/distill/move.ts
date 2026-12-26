import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { getSpace } from "../../../core/spaces.ts";
import { HttpError, json } from "../../../core/util.ts";
import type { NominationRow } from "./nominations.ts";

type Evidence = Pick<NominationRow, "refs" | "detail" | "existing" | "origin_space">;

/**
 * What a nomination takes along when the owner sends it from a personal space to one others read too (decideNomination).
 * The page is read by people who cannot open that personal space, so material kept there does not go with it: where the
 * same document is also in a shared space, that one is cited instead, and what is only in the personal space is left out.
 * A run in a personal space is left out too: kept, it would open that whole space to the writing (readSpacesFor).
 * With nothing left there is nothing to write from.
 */
export async function evidenceIn(app: App, n: Evidence & { space_id: string }, to: string): Promise<Evidence> {
  const [from, target] = [await getSpace(app, n.space_id), await getSpace(app, to)];
  if (from.kind !== "personal" || target.kind === "personal") return n;
  const refs = json<string[]>(n.refs, []);
  const swap = new Map<string, { id: string; same: boolean } | null>();
  for (const [, id] of `${refs.join(" ")} ${n.detail}`.matchAll(/\bsrc:([\w-]+)/g)) {
    if (swap.has(id)) continue;
    const mine = await one<{ uri: string; hash: string; kind: string | null }>(app.db, "select s.uri, s.hash, p.kind from sources s left join spaces p on p.id = s.space_id where s.id = ?", id);
    if (mine?.kind !== "personal") continue;
    const shared = await one<{ id: string; hash: string }>(app.db, `select s.id, s.hash from sources s join spaces p on p.id = s.space_id
      where s.uri = ? and s.deleted_at is null and s.visibility = 'space' and coalesce(s.attention, '') != 'ignore' and p.kind not in ('personal', 'worktree')
      order by s.space_id = ? desc, s.id limit 1`, mine.uri, to);
    swap.set(id, shared ? { id: shared.id, same: shared.hash === mine.hash } : null);
  }
  const kept: string[] = [];
  for (const ref of refs) {
    const [, scheme, id, lines = ""] = /^(src|run|mem|conv|item):([^#\s]+)(#\S*)?$/.exec(ref) ?? [];
    if (scheme === "src" && swap.has(id)) {
      const shared = swap.get(id);
      if (shared) kept.push(`src:${shared.id}${shared.same ? lines : ""}`);
    } else if (scheme === "run") {
      const r = await one<{ kind: string | null }>(app.db, "select p.kind from runs r left join spaces p on p.id = r.space_id where r.id = ?", id);
      if (r?.kind !== "personal") kept.push(ref);
    } else if (scheme === "mem") {
      const m = await one<{ kind: string }>(app.db, "select p.kind from memories m join spaces p on p.id = m.space_id where m.id = ?", id);
      if (m?.kind !== "personal") kept.push(ref);
    } else if (scheme !== "conv" && scheme !== "item") kept.push(ref);
  }
  if (refs.length && !kept.length) throw new HttpError(409, `依据都只在个人空间，${target.name} 的人打不开：先把材料归到团队空间，或者留在原空间`);
  // Links first (the words stay where the link cannot), then the bare ids a draft may name.
  let detail = n.detail.replace(/\[([^\]]*)\]\(src:([\w-]+)(?:#[^)]*)?\)/g, (all, text, id) => swap.get(id) === null ? text : all);
  for (const [id, shared] of swap) detail = shared
    ? detail.replace(new RegExp(`${id}(#L[\\dL-]+)?`, "g"), (_all, lines = "") => shared.id + (shared.same ? lines : ""))
    : detail.replace(new RegExp(`(src:)?${id}(#L[\\dL-]+)?`, "g"), "（个人空间的材料）");
  return {
    refs: JSON.stringify([...new Set(kept)]), existing: "{}", origin_space: null,
    detail: [`（从个人空间转来。${target.name}的人打不开个人空间：只写留下的依据能证明的，不引用个人空间的材料和页面）`, detail].filter(Boolean).join("\n\n"),
  };
}
