import type { App } from "../../core/app.ts";
import { activeUser, findUser } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { spaceHome } from "../../kernel/identity/context-ownership.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { consumerActive, contextActive } from "../../kernel/modules/context-state.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import type { Audience, Definition } from "./schema.ts";

export type View = {
  app: App; space: string; viewer: string; readers: readonly string[]; private: boolean;
  tools?: ReadonlySet<string> | null;
};
export const signedIn = (app: App, space: string, user: string): View =>
  ({ app, space, viewer: user, readers: [user], private: true });

export async function check(ctx: View, scope?: Audience, proposing = false) {
  const { app, space, readers, viewer } = ctx;
  const home = await spaceHome(app, space);
  if (!contextActive("topics") || !consumerActive("topics.view") || !moduleEnabled("topics") || !home)
    throw new HttpError(404, "专题当前不可用");
  if (!readers.includes(viewer) || scope === "personal" && (!ctx.private || readers.length !== 1) ||
      home.level === "personal" && (scope === "space" || home.userId !== viewer || !ctx.private || readers.length !== 1))
    throw new HttpError(403, "请在自己的会话里查看个人专题，团队专题要选共享空间");
  for (const id of readers) {
    const u = await findUser(app, id);
    if (!activeUser(u) || !await can(app, id, "space.read", space) || proposing && u.role === "observer")
      throw new HttpError(403, "当前不能在这里操作专题");
  }
  return home;
}

export function checkProvider(ctx: View, root: Definition["root"]) {
  const tool = root === "items" ? "read_item" : root === "pages" ? "read_page" : "read_source";
  if (ctx.tools && !ctx.tools.has(tool)) throw new HttpError(403, "本轮没有读取原记录的工具");
}
