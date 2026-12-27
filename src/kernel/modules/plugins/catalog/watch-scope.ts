import type { App } from "../../../../core/app.ts";
import { run } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { watchAccount } from "../../../identity/vault.ts";
import type { PluginConnection } from "../types.ts";

export const PER_PASS = 50;
export class WatchChanged extends Error {}

// 只有跨轮分页的内置读取器需要绑定账号。授权标记不放进插件接口。
type Scope = { key: string; start?: (cursor: string) => Promise<void> };
const scopes = new WeakMap<PluginConnection, () => Promise<Scope>>();
export async function watchScope(c: PluginConnection): Promise<Scope> {
  return scopes.get(c)?.() ?? { key: c.account };
}

export function watchGuard(app: App, watch: { id: string; user_id: string; provider: string; space_id: string; cursor: string | null }) {
  const current = () => watchAccount(app, watch.user_id, watch.provider);
  let account: string | undefined;
  async function check() {
    if (!account) return;
    const latest = await current();
    if (account !== latest?.key) throw new WatchChanged();
    if (!latest.active) throw new HttpError(403, "平台连接已失效，请重新授权");
  }
  // 第一次查询就失败时，下次仍从原来的范围开始。只固定范围，不表示已经处理了任何一项。
  async function start(cursor: string) {
    await check();
    const result = await run(app.db, "update platform_watches set cursor = ? where id = ? and space_id = ? and coalesce(cursor, '') = ?",
      cursor, watch.id, watch.space_id, watch.cursor ?? "");
    if (!result.changes) throw new WatchChanged();
    watch.cursor = cursor;
  }
  return {
    check,
    changed: async () => !!account && account !== (await current())?.key,
    bind(c: PluginConnection) {
      scopes.set(c, async () => {
        account ??= (await current())?.key;
        if (!account) throw new WatchChanged();
        return { key: JSON.stringify([watch.id, watch.space_id, account]), start };
      });
    },
  };
}
