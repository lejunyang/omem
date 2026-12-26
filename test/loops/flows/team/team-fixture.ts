import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import YAML from "yaml";
import { startServer } from "../../../../src/app/http/server.ts";
import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { testApp } from "../../../helpers.ts";

/** 两个团队空间，各有一个管理者；项目 A 下面有一个仓库空间，小林是它的编辑。 */
export async function team() {
  const app = await testApp();
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  const root = join(app.home, "web");
  mkdirSync(root);
  await createSpace(app, { id: "team-web", name: "项目 A 网页", kind: "repo", rootPath: root, parentId: "team" });
  await createSpace(app, { id: "other", name: "项目 B", kind: "project" });
  for (const [id, name] of [["lead", "小周"], ["lin", "小林"], ["wang", "小王"], ["boss", "小赵"]] as const) await createUser(app, { id, name });
  await addMember(app, "team", "lead", "manager");
  await addMember(app, "team", "lin", "editor");
  await addMember(app, "team", "wang", "editor");
  await addMember(app, "other", "boss", "manager");
  // 项目 A 的人看得到彼此的事项。
  for (const id of ["lead", "lin", "wang"]) await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'items.view','space','team','allow',?,'owner')", id, new Date().toISOString());
  const server = await startServer(app, { port: 0, quiet: true });
  const tokens = new Map<string, string>();
  const as = async (user: string) => { if (!tokens.has(user)) tokens.set(user, await createApiToken(app, user, "test")); return { authorization: `Bearer ${tokens.get(user)}` }; };
  return {
    app, server,
    call: async (user: string, method: "GET" | "PUT" | "POST" | "DELETE", url: string, payload?: object) => server.inject({ method, url: `/api${url}`, headers: await as(user), ...(payload ? { payload } : {}) }),
    /** 一件归 `userId` 的事项。 */
    item: async (title = "退款改造", userId = "lin", spaceId = "team") => (await upsertItem(app, undefined, { title, detail: "按行退款", spaceId, userId }, "user")).id,
  };
}
export async function close({ app, server }: { app: App; server: FastifyInstance }) {
  await server.close();
  await new Promise<void>((r) => setImmediate(r));
  app.db.close();
  closeVault(app.home);
  rmSync(app.home, { recursive: true, force: true });
}
export const yaml = (id: string, stages: object[], rest: object = {}) => YAML.stringify({ id, name: `流程 ${id}`, ...rest, stages });
