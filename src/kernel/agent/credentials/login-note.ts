import type { App } from "../../../core/app.ts";
import { OWNER, userName } from "../../../core/users.ts";
import { commandEntryNotes, entryNotes, type VisibleCommand } from "../commands/command-entry.ts";
import { credentialMethods } from "./credential-registry.ts";

/** Skills written for a person's own shell fetch a token first; inside omem the command gets its login itself. */
const LOGIN_NOTE = "只有 [omem] 明确说明已发授权链接或会自动继续时，才这样告诉对方。不要自行登录、换账号、改配置、轮询或设唤醒。跳过技能里先取令牌的步骤，不打印令牌，也不用参数或环境变量传令牌。";

/**
 * For a member's run with local tools: whose login the declared commands use is omem's call, so the
 * agent runs them as they are instead of switching profiles or starting a login for the member itself.
 */
export async function commandLoginNote(app: App, userId: string, entries = commandEntryNotes(), visible: VisibleCommand = () => true) {
  const note = entryNotes(entries);
  const owner = userId === OWNER;
  const methods = credentialMethods().filter(m => !owner || m.ownerLogin);
  const names = [...new Set(methods.flatMap(m => m.provides.commands.filter(visible).map(c => c.name)))].filter(n => !entries.has(n));
  if (!names.length) return note;
  const member = owner ? "" : `命令登录和本轮 AI 登录分开，不要为此让${await userName(app, userId)}接入 AI 账号。`;
  return note + `- ${names.join("、")} 中由 omem 管理的命令直接运行，用谁的登录由 omem 决定。${member}` +
    "只读查询能否借用登录取决于出借范围、隔离设置和权限核验。看 [omem] 说明和实际输出，确认用了谁的登录、是否查到。" +
    "写操作失败不要自行重试。只有 [omem] 明确提示可以请持有人批准时，才按提示原样重试。" + LOGIN_NOTE + "\n";
}
