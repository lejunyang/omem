import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { App } from "../../src/core/app.ts";
import { run } from "../../src/core/db.ts";
import { accountHome } from "../../src/kernel/agent/accounts/accounts.ts";
import { storeConnection } from "../../src/kernel/identity/vault.ts";
import { forgetPlugin, loadPlugins, trustPlugin } from "../../src/kernel/modules/plugins/registry.ts";
import type { PluginAssessFacts, PluginObjectFacts, PluginPerson } from "../../src/kernel/modules/plugins/types.ts";

/**
 * 团队跟踪各期共用的示例插件 `demoflow`：一个假的需求系统（网页、客户端两套流程，单子能同时在几个阶段上）和一个
 * 假的发布系统，单子有需求单、开发单、发布单。系统里有什么由这里的函数改，谁的登录去读过由 reads 看；signIn / signOut 接上和断开一个人的登录。
 */
export const STORY = "demoflow:story", RELEASE = "demoflow:release", BUILD = "demoflow:build", STORIES = "demoflow:stories";
export type Ticket = Pick<PluginObjectFacts, "stages" | "people" | "dueAt" | "releaseAt" | "blockers" | "chats" | "links"> & {
  title: string; status: string; fields?: { label: string; value: string }[]; project?: string; process?: "web" | "client"; assignee?: string | PluginPerson; parent?: string; summary?: string; updatedAt?: string;
};
type Demo = { stories: Record<string, Ticket>; builds: Record<string, Ticket>; releases: Record<string, Ticket>; broken: string[]; trouble?: "lost" | "unread"; assess?: "hang" | "throw" | "unknown" };

const dir = (app: App) => join(app.home, "plugin-data", "demoflow");
const read = <T>(app: App, name: string, empty: T): T => (existsSync(join(dir(app), name)) ? JSON.parse(readFileSync(join(dir(app), name), "utf8")) as T : empty);
const demo = (app: App) => read<Demo>(app, "system.json", { stories: {}, builds: {}, releases: {}, broken: [] });
const write = (app: App, d: Demo) => writeFileSync(join(dir(app), "system.json"), JSON.stringify(d));
let tick = Date.parse("2026-12-01T00:00:00Z");

/**
 * `follows`：声明往下跟哪几种单子（需求单 → 开发单、发布单，开发单 → 发布单），需求单和开发单都会报“流水线失败”（字段“流水线”
 * 写着“失败”）。不给就和没写这个声明的插件一样。
 */
export async function installDemo(app: App, opts: { follows?: boolean } = {}) {
  mkdirSync(dir(app), { recursive: true });
  writeFileSync(join(dir(app), "options.json"), JSON.stringify(opts));
  await loadPlugins(app, [{ dir: fileURLToPath(new URL("./plugins", import.meta.url)), source: "data" }]);
  await trustPlugin(app, "demoflow", "inprocess");
}
export const removeDemo = () => forgetPlugin("demoflow");

/** 新建或改一张单子（给出的字段换掉，其余留着），像有人在那个系统里点了保存。 */
export function setStory(app: App, key: string, patch: Partial<Ticket>) {
  const d = demo(app);
  d.stories[key] = { ...(d.stories[key] ?? { title: key, status: "active", project: "shop" }), ...patch, updatedAt: new Date(tick += 1000).toISOString() };
  write(app, d);
}
export function setRelease(app: App, key: string, patch: Partial<Ticket>) {
  const d = demo(app);
  d.releases[key] = { ...(d.releases[key] ?? { title: key, status: "open" }), ...patch };
  write(app, d);
}
export function setBuild(app: App, key: string, patch: Partial<Ticket>) {
  const d = demo(app);
  d.builds[key] = { ...(d.builds[key] ?? { title: key, status: "open" }), ...patch };
  write(app, d);
}
/** 下一次建单出岔子：`lost` 建成了但连接断开、工具报错，`unread` 建成了但读不到。 */
export const breakCreate = (app: App, trouble: "lost" | "unread") => write(app, { ...demo(app), trouble });
/** 建过的单子：用谁的登录（by）、替谁（for）、哪张、幂等键、字段。 */
export const created = (app: App) => read<{ by: string; for: string; kind: "stories" | "builds"; id: string; key: string; fields: Record<string, string> }[]>(app, "made.json", []);
/** 让这几张单子读不出来（空数组：都恢复）。 */
export const breakTickets = (app: App, keys: string[]) => write(app, { ...demo(app), broken: keys });

/** 需求单的 assess 怎么表现；不给就照规矩答。 */
export const setAssess = (app: App, mode?: Demo["assess"]) => write(app, { ...demo(app), assess: mode });
/** 每次被问要不要提醒，拿到的事实。 */
export const assessed = (app: App) => read<PluginAssessFacts[]>(app, "asked.json", []);

export const storyUrl = (key: string) => `https://demo.example.test/stories/${key}`;
export const buildUrl = (key: string) => `https://demo.example.test/builds/${key}`;
export const releaseUrl = (key: string) => `https://demo.example.test/releases/${key}`;
/** 每次读：用的谁的登录（by）、为谁读（for）、读了什么。 */
export const reads = (app: App) => read<{ by: string; for: string; space: string; what: string[] | string }[]>(app, "reads.json", []);

const KIND = "demoflow:account";
/** 这个人登录示例系统。`lentTo`：把登录借给谁（不给就只自己用）。 */
export async function signIn(app: App, userId: string, lentTo: "all" | string[] = []) {
  if (userId !== "owner") mkdirSync(accountHome(app, userId), { recursive: true });
  const sharing = lentTo === "all" ? { scope: "all", members: [] } : lentTo.length ? { scope: "members", members: lentTo } : { scope: "self", members: [] };
  await run(app.db, `insert into credential_holds(user_id,kind,state,sharing) values(?,?,'logged-in',?)
    on conflict(user_id,kind) do update set state=excluded.state,sharing=excluded.sharing`, userId, KIND, JSON.stringify(sharing));
  await storeConnection(app, { userId, provider: `credential:${KIND}`, accountId: KIND, accountName: "示例账号", scopes: [], accessToken: `token-${userId}` });
}
export const signOut = (app: App, userId: string) => run(app.db, "update credential_holds set state='missing' where user_id=? and kind=?", userId, KIND);
