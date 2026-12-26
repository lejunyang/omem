import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { allProfiles } from "../../../core/config.ts";
import { one, run } from "../../../core/db.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { activeUser, listUsers, OWNER } from "../../../core/users.ts";
import { connectLink } from "../../../kernel/identity/connections/connect-wait.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { findConnection } from "../../../kernel/identity/vault.ts";
import { doubaoTokenSource } from "./doubao-auth.ts";

/** One reminder per person per week at most, however often the owner presses the button. */
const ASK_AGAIN_MS = 7 * 86400_000;
const askedKey = (userId: string) => `doubao:asked:${userId}`;

export type DoubaoMember = { userId: string; name: string; connected: boolean; authorized: boolean; askedAt: string | null };

/** Members (not the owner) and whether each has authorized 豆包云端 AI through their Feishu login. */
export async function doubaoMembers(app: App): Promise<DoubaoMember[]> {
  const profile = allProfiles(app.config).find(p => p.transport === "doubao") ?? { env: {} };
  return seqMap((await listUsers(app)).filter(u => u.id !== OWNER && u.kind === "person" && activeUser(u)), async u => {
    const c = await findConnection(app, u.id, "lark");
    return { userId: u.id, name: u.name, connected: c?.status === "active", authorized: !!await doubaoTokenSource(app, u.id, profile),
      askedAt: (await one<{ value: string }>(app.db, "select value from kv where key = ?", askedKey(u.id)))?.value ?? null };
  });
}

/**
 * The owner asks members who have not authorized yet (all of them, or the ones named) to do it: each
 * gets the bot's notice with the authorization link and how to turn on their cloud level. The link is
 * omem's Feishu sign-in, so someone who only ever talked to the bot signs in by it too. Members asked in
 * the last week are left out.
 */
export async function askDoubaoMembers(app: App, actor: string, userIds?: string[], at = Date.now()) {
  const wanted = userIds && new Set(userIds);
  const asked: string[] = [], skipped: { userId: string; name: string; reason: string }[] = [];
  const link = connectLink(app, ["doubao"]);
  for (const m of await doubaoMembers(app)) {
    if (wanted && !wanted.has(m.userId)) continue;
    const reason = m.authorized ? "已经授权" : m.askedAt && at - Date.parse(m.askedAt) < ASK_AGAIN_MS ? "一周内问过" : null;
    if (reason) { skipped.push({ userId: m.userId, name: m.name, reason }); continue; }
    try {
      await notify(app, { userId: m.userId, urgency: "normal", link, title: "豆包云端 AI：请授权一次",
        body: "授权后，你交给助手的任务可以在豆包的云端会话里跑，不用在本机排队。打开链接，用飞书登录并确认「豆包云端 AI」就行，豆包以你的身份运行，随时可以在账号页关掉。" +
          "云端能用哪些 omem 工具按主人确认过的级别来，你不用自己探测。" });
    } catch (e) { skipped.push({ userId: m.userId, name: m.name, reason: (e as Error).message }); continue; }
    await run(app.db, "delete from kv where key = ?", askedKey(m.userId));
    await run(app.db, "insert into kv(key, value) values(?, ?)", askedKey(m.userId), new Date(at).toISOString());
    asked.push(m.userId);
  }
  if (asked.length) await audit(app, actor, "doubao.ask-members", "doubao", { asked });
  return { asked, skipped };
}
