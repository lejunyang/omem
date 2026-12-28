/** 归空间的流程（src/loops/flows/team/）：他能改哪些空间的、列表怎么分组。 */
import { capIn, hasCap } from "../../../lib/caps";
import { state } from "../../../store";
import type { FlowFile } from "./flow";

/** 他能改流程的团队空间；个人空间不能有自己的流程。 */
export const editableSpaces = () => state.spaces.filter((s) => s.kind !== "personal" && capIn("flows.edit", s.id));
/** General templates and each team's templates have separate grants. */
export const editsTemplates = () => hasCap("flows.templates");
export const keepsFlows = () => !state.me || editsTemplates() || editableSpaces().length > 0;

/** 列表分组：通用的在前，团队的按空间。没有团队流程时只有一组。 */
export function groupFlows<T extends FlowFile>(files: T[], spaceName: (id: string) => string) {
  const own = new Map<string, T[]>(), shared: T[] = [];
  for (const f of files) {
    const space = f.definition?.space;
    if (space) own.set(space, [...own.get(space) ?? [], f]);
    else shared.push(f);
  }
  return [...(shared.length ? [{ title: own.size ? "通用流程" : "流程", files: shared }] : []), ...[...own].map(([id, list]) => ({ title: spaceName(id), files: list }))];
}
