import type { App } from "../../../core/app.ts";
import { nameForOthers, OWNER, userName } from "../../../core/users.ts";
import { commandEntryNotes, entryNotes } from "../commands/command-entry.ts";
import { credentialMethods } from "./credential-registry.ts";

/** Skills written for a person's own shell fetch a token first; inside omem the command gets its login itself. */
const TOKEN_NOTE = "要令牌的命令直接运行，技能里先取令牌的步骤跳过：不要先执行打印令牌的子命令，再用参数或环境变量把令牌传给别的命令，令牌会落进运行记录";

/**
 * For a member's run with local tools: whose login the declared commands use is omem's call, so the
 * agent runs them as they are instead of switching profiles or starting a login for the member itself.
 */
export async function commandLoginNote(app: App, userId: string, entries = commandEntryNotes()) {
  const note = entryNotes(entries);
  if (userId === OWNER) {
    const startable = credentialMethods().filter(m => m.ownerLogin).flatMap(m => m.provides.commands.map(c => c.name)).filter(n => !entries.has(n));
    if (!startable.length) return note;
    return note + `- 命令行登录：${[...new Set(startable)].join("、")} 报没登录或登录过期时，omem 自己发起官方登录、把链接发给${await userName(app, OWNER)}，授权后这段对话会自动接着做（输出里以 [omem] 开头的行会说明）。不要自己发起这些命令的登录，也不要为等授权设唤醒或轮询。${TOKEN_NOTE}\n`;
  }
  const names = [...new Set(credentialMethods().flatMap(m => m.provides.commands.map(c => c.name)))].filter(n => !entries.has(n));
  if (!names.length) return note;
  const who = await userName(app, userId), owner = await nameForOthers(app, OWNER);
  const fallback = app.config.credentials.ownerFallback && app.config.credentials.lending === "auto"
    ? `只读命令在${who}自己的登录查不到时，omem 会按出借设置优先用${owner}的登录接着查`
    : `${who}自己没登录或没有资源权限时，只读命令由 omem 按出借设置决定能不能借别人的`;
  return note + `- 命令行登录：${names.join("、")} 用谁的登录由 omem 决定，直接运行即可，和这一轮的 AI 用谁的登录无关；不要自己换 profile、配置文件或令牌，不要自己发起这些命令的登录，也不要为此让${who}去授权或接入 AI 账号。${fallback}；写操作等其余子命令只用${who}自己的登录，他没登录时 omem 把登录链接发给他、授权后接着做；输出里以 [omem] 开头的行会说明这次用了谁的登录、为什么。${TOKEN_NOTE}\n`;
}
