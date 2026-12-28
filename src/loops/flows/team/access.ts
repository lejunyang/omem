import type { App } from "../../../core/app.ts";
import { findSpace, listSpaces } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { spacesWithCapability } from "../../../kernel/identity/capabilities.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { listFlows, type FlowDefinition } from "../definitions.ts";

/** 他能改流程的团队空间，null 是不限。人人都管着自己的个人空间，那里不算。 */
async function editableSpaces(app: App, userId: string) {
  const spaces = await spacesWithCapability(app, userId, "flows.edit");
  return spaces && new Set((await listSpaces(app)).filter((s) => s.kind !== "personal" && spaces.includes(s.id)).map((s) => s.id));
}

/** 谁能改哪份流程（docs/v2/loops/team-tracking.md 6.1）：归空间的要那个空间的 `flows.edit`，通用的要 flows.templates。 */
export async function flowEditor(app: App, userId: string) {
  const spaces = await editableSpaces(app, userId), general = await can(app, userId, "flows.templates");
  return (f: Pick<FlowDefinition, "space"> | null) => f?.space ? !spaces || spaces.has(f.space) : general;
}

/** 一份都改不了的人用不到校验和复制。 */
export async function requireFlowKeeper(app: App, userId: string) {
  if (!await can(app, userId, "flows.templates") && !(await editableSpaces(app, userId))?.size) throw new HttpError(403, "没有能改流程的空间：要在团队空间里是“管理”，或有带“改流程”的角色");
}

/** 存 `next`、或删掉（不给 `next`）编号是 `id` 的流程为什么不行，行就是 null：原来那份和新的这份都要归他改。 */
export async function flowRefused(app: App, userId: string, id: string, next?: FlowDefinition) {
  const may = await flowEditor(app, userId), saved = listFlows(app).find((f) => f.id === id);
  if (saved && !may(saved.definition)) return `已有的流程 ${id} 不归你改${next ? "，换一个 id 另存" : ""}`;
  if (next && !may(next)) return next.space ? `你不能改「${(await findSpace(app, next.space))?.name ?? next.space}」的流程` : "没写归哪个空间（space）的是通用流程，需要“改通用流程”权限";
  return null;
}
export async function requireFlowEdit(app: App, userId: string, id: string, next?: FlowDefinition) {
  const why = await flowRefused(app, userId, id, next);
  if (why) throw new HttpError(403, why);
}
