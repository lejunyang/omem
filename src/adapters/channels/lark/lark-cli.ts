import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { larkCliInstallation } from "./lark-cli-path.ts";
import { execFileAsync } from "../../../kernel/runs/spawner.ts";
import { Client, Domain, LoggerLevel } from "@larksuiteoapi/node-sdk";

// Started by the spawner helper: a Feishu crawl runs hundreds a minute, too many to fork from the service.
const exec = execFileAsync;
const botClients = new Map<string, Client>();

/** `as`: whose token a call ran with (someone's connection); absent: lark-cli's own login, the owner's. */
type Override = (args: string[], cwd?: string, as?: string) => Promise<any>;
let override: Override | null = null;
/** Tests: answer lark-cli calls without the CLI. */
export function setLarkCliForTests(fn: Override | null) {
  override = fn;
}

/**
 * Whose Feishu a lark-cli call is (docs/v2/kernel/multi-user.md, “继续用 lark-cli”). Everything done for one
 * person runs inside `larkActor.run({ app, userId }, …)` (src/adapters/channels/lark/auth/lark-user.ts asLarkUser — every tool
 * call does): lark-cli then runs with that person's own token (LARKSUITE_CLI_USER_ACCESS_TOKEN), so code
 * written against lark-cli works for anyone who connected Feishu and never falls back to the owner's
 * login. The owner, and anything outside such a context, use lark-cli's own login as before.
 */
export type LarkActor = {
  app: { home: string };
  userId: string;
  runId?: string | null;
  ruleId?: string;
  beforeCall?: (args: string[]) => unknown;
  afterWrite?: (args: string[]) => unknown;
};
export const larkActor = new AsyncLocalStorage<LarkActor>();
/** `rejected`: Feishu turned the token down (lark-cli's `authentication` errors), so it is refreshed before the next call. */
type Credentials = { appId: string; token: string; brand?: string; rejected?: () => unknown };
let credentials: ((actor: LarkActor, args: string[], writing: boolean) => Promise<Credentials>) | null = null;
/** src/adapters/channels/lark/auth/lark-user.ts hands in how to get a person's token (kept out of here: no import cycle). */
export function setLarkCredentials(fn: typeof credentials) {
  credentials = fn;
}
/** The person this call is for, when it is not the owner. */
export function larkActing(): LarkActor | null {
  const a = larkActor.getStore();
  return a && a.userId !== "owner" ? a : null;
}

/** The command line that runs lark-cli with these arguments (for long-running processes such as `event consume`). */
export function larkCliCommand(args: string[]): [string, string[]] {
  return [process.execPath, [larkCliInstallation().script, ...args]];
}

/** Run lark-cli in the terminal (device-flow login): its prompts and QR code go straight to the user. */
export function larkCliInteractive(args: string[]) {
  if (override) return 0;
  return spawnSync(process.execPath, [larkCliInstallation().script, ...args], { stdio: "inherit", windowsHide: true }).status ?? 1;
}

/** lark-cli's plain-text output (e.g. an ASCII QR code), or null on failure. */
export function larkCliText(args: string[]): string | null {
  if (override) return null;
  const r = spawnSync(process.execPath, [larkCliInstallation().script, ...args], { encoding: "utf8", windowsHide: true, timeout: 20_000 });
  return r.status === 0 ? r.stdout : null;
}

/** lark-cli's text output for commands that print Markdown or help rather than JSON (`--help`, `skills read`). */
export async function larkCliOutput(args: string[], timeoutMs = 30_000): Promise<string> {
  if (override) {
    const r = await override(args);
    return typeof r === "string" ? r : JSON.stringify(r);
  }
  try {
    return (await exec(process.execPath, [larkCliInstallation().script, ...args], { timeout: timeoutMs, maxBuffer: 20_000_000, windowsHide: true })).stdout;
  } catch (e) {
    throw new Error(`飞书 CLI：${String((e as { stderr?: string }).stderr || (e as Error).message).trim().slice(0, 300)}`);
  }
}

/** Run lark-cli with a secret on stdin (never on the command line), output to the terminal. */
export function larkCliWithInput(args: string[], stdin: string) {
  if (override) return 0;
  return spawnSync(process.execPath, [larkCliInstallation().script, ...args], { input: stdin, stdio: ["pipe", "inherit", "inherit"], windowsHide: true }).status ?? 1;
}

/**
 * lark-cli as an app's bot (tenant identity, `--as bot` in `args`): omem's own bot, not lark-cli's app,
 * so a doc someone shared with the bot they see in the group can be edited without the owner's access.
 */
export async function larkCliAsBot(bot: { appId: string; appSecret: string; brand?: string }, args: string[], timeoutMs = 90_000, cwd?: string): Promise<any> {
  if (override) { const result = await override(args, cwd, `bot:${bot.appId}`); assertLarkResult(result); return result; }
  try {
    const brand = bot.brand ?? "feishu";
    const key = `${brand}:${bot.appId}`;
    let client = botClients.get(key);
    if (!client || client.appSecret !== bot.appSecret) {
      client = new Client({ appId: bot.appId, appSecret: bot.appSecret, domain: brand === "lark" ? Domain.Lark : Domain.Feishu, loggerLevel: LoggerLevel.fatal });
      botClients.set(key, client);
    }
    // The CLI's env credential provider consumes tokens; it does not mint one from App Secret.
    // The SDK owns caching and renewal. Only the selected bot's tenant token reaches the CLI.
    const token = await client.tokenManager.getTenantAccessToken();
    if (typeof token !== "string" || !token) throw new Error("未能获取机器人的访问令牌，请检查机器人应用凭据");
    const env: NodeJS.ProcessEnv = { ...process.env, LARKSUITE_CLI_APP_ID: bot.appId, LARKSUITE_CLI_TENANT_ACCESS_TOKEN: token, LARKSUITE_CLI_BRAND: brand, LARKSUITE_CLI_STRICT_MODE: "bot", LARKSUITE_CLI_DEFAULT_AS: "bot" };
    for (const name of ["LARKSUITE_CLI_APP_SECRET", "LARKSUITE_CLI_USER_ACCESS_TOKEN", "LARKSUITE_CLI_TENANT_ACCESS_TOKEN_SOURCE", "LARKSUITE_CLI_AUTH_PROXY", "LARKSUITE_CLI_PROFILE"]) delete env[name];
    const { stdout } = await exec(process.execPath, [larkCliInstallation().script, ...args], { timeout: timeoutMs, maxBuffer: 50_000_000, windowsHide: true, cwd, env });
    const value = JSON.parse(stdout);
    assertLarkResult(value);
    return value;
  } catch (e) {
    if (e instanceof Error && !e.message.includes("Command failed")) throw new Error(redactLarkError(e.message).slice(0, 300));
    let detail = "";
    for (const output of [(e as { stderr?: string }).stderr, (e as { stdout?: string }).stdout]) {
      try {
        const match = /\{[\s\S]*\}/.exec(output ?? "")?.[0];
        const v = match ? (JSON.parse(match).error ?? JSON.parse(match)) : null;
        detail = v ? [v.type, v.code, v.message ?? v.msg, v.log_id].filter(Boolean).join(" ") : "";
        if (detail) break;
      } catch {}
    }
    throw new Error(`飞书 CLI（机器人）：${redactLarkError(detail || "调用失败，请检查网络和机器人凭据").slice(0, 300)}`);
  }
}

/** Run the official lark-cli (bundled npm dependency) and parse its JSON output. */
export async function larkCli(args: string[], timeoutMs = 90_000, cwd?: string, writing = false): Promise<any> {
  const context = larkActor.getStore();
  await context?.beforeCall?.(args);
  const actor = larkActing();
  if (actor && !credentials) throw new Error("飞书：还不能以这个用户的身份调用（没有接上连接器）");
  const user = actor ? await credentials!(actor, args, writing) : null;
  await context?.beforeCall?.(args);
  if (override) { const result = await override(args, cwd, actor?.userId); if (!user) await noticeLoginGone(result); assertLarkResult(result); return result; }
  const script = larkCliInstallation().script;
  const env = user ? { ...process.env, LARKSUITE_CLI_APP_ID: user.appId, LARKSUITE_CLI_USER_ACCESS_TOKEN: user.token, LARKSUITE_CLI_BRAND: user.brand ?? "feishu" } : undefined;
  try {
    const { stdout } = await exec(process.execPath, [script, ...args], { timeout: timeoutMs, maxBuffer: 50_000_000, windowsHide: true, cwd, env });
    const value = JSON.parse(stdout);
    if (!user) await noticeLoginGone(value);
    assertLarkResult(value);
    return value;
  } catch (e) {
    if (e instanceof LarkScopeError) throw e; // ok:false JSON from a command that exited successfully.
    const raw = `${(e as { stderr?: string }).stderr ?? ""}${(e as { stdout?: string }).stdout ?? ""}`;
    if (e instanceof Error && !e.message.includes("Command failed")) throw new Error(e.message.slice(0, 300));
    // A failing command still prints its JSON error ({ ok: false, error: { type, message, hint } }); keep what it says.
    let detail = "";
    let hint = "";
    let type = "";
    let missing: string[] = [];
    for (const output of [(e as { stderr?: string }).stderr, (e as { stdout?: string }).stdout]) {
      try {
        const match = /\{[\s\S]*\}/.exec(output ?? "")?.[0];
        if (!match) continue;
        const value = JSON.parse(match);
        const v = value.error ?? value;
        detail = [v.type, v.subtype, v.code ?? value.code, v.message ?? v.msg ?? value.msg, v.log_id ?? value.log_id].filter(Boolean).join(" ");
        hint = v.hint ? String(v.hint) : "";
        type = typeof v.type === "string" ? v.type : "";
        if (Array.isArray(v.missing_scopes)) missing = v.missing_scopes.filter((x: unknown): x is string => typeof x === "string");
        if (detail) break;
      } catch {}
    }
    // The user token lacks a scope: callers can ask the owner to grant it (lark-auth.ts).
    if (missing.length) throw new LarkScopeError(missing, `飞书 CLI：缺少权限 ${missing.join(" 或 ")}`);
    // The owner's login is gone altogether (expired and not refreshed, removed): the owner is asked to
    // log in again (lark-auth.ts watchOwnerLogin), once for every caller that runs into it.
    if (!user && LOGIN_GONE.test(`${detail} ${raw}`)) {
      const asked = await ownerLoginMissing?.() ?? "";
      throw new Error(`飞书 CLI：本人的 lark-cli 登录不可用（token_missing）${asked ? `，${asked}` : ""}`);
    }
    // A person's own token turned down (lark-cli 1.0.98: exit 3, `authentication` token_invalid 99991668 and the
    // like): theirs to fix in omem, not lark-cli's login; refreshed before the next call.
    if (user && (type === "authentication" || /token_(invalid|expired)/.test(detail))) {
      await user.rejected?.();
      throw new Error(`飞书不接受你的授权（${redactLarkError(detail).slice(0, 200)}）：下次调用会先刷新；还不行就在 omem 的账号页重新连接飞书`);
    }
    // A missing permission (scope) is not a missing login, even though both say "unauthorized".
    if (!/scope|permission/i.test(detail) && /keychain|unauthori[sz]ed|not.*logged|auth.*login|token.*expired|credential/i.test(detail || raw))
      throw new Error("飞书登录不可用：请在运行 omem 的电脑上执行 lark-cli auth login 后重试");
    throw new Error(detail ? `飞书 CLI：${redactLarkError(detail).slice(0, 300)}${hint ? `（${redactLarkError(hint).slice(0, 200)}）` : ""}` : "飞书 CLI 调用失败，请检查登录和网络");
  }
}

/** A remote mutation, after the tool has validated its command and approval. */
export async function larkCliWrite(args: string[], timeoutMs?: number, cwd?: string): Promise<any> {
  const value = await larkCli(args, timeoutMs, cwd, true);
  await larkActor.getStore()?.afterWrite?.(args);
  return value;
}

/** The business domains omem's login asks for (setup and a re-login after the login was lost). */
export const OWNER_LOGIN_DOMAINS = "im,contact,docs,drive,wiki,calendar,minutes,vc";

/** Says what was done about it (a link sent, or why not), for the error the caller sees. */
let ownerLoginMissing: (() => string | Promise<string>) | null = null;
const LOGIN_GONE = /token_missing|need_user_authorization|no token in keychain/i;
/** A result saying the owner's login is gone (lark-cli may say so with exit code 0). */
async function noticeLoginGone(value: any) {
  if (value?.ok === false && LOGIN_GONE.test(JSON.stringify(value.error ?? value))) {
    const asked = await ownerLoginMissing?.();
    if (asked) value.error = { code: value.code, ...(value.error ?? {}), message: `${String(value.error?.message ?? value.msg ?? "token_missing")}；${asked}` };
  }
}
/** Told when a call finds no owner login at all (lark-auth.ts asks the owner to log in again). */
export function onOwnerLoginMissing(f: (() => string | Promise<string>) | null) {
  ownerLoginMissing = f;
}
/**
 * The owner's lark-cli login is gone by what something else saw (an agent's own lark-cli call, reported
 * through report_command_trouble): ask again exactly as a call of omem's that finds no login does. What
 * was done, for the agent; undefined when nothing asks (no Feishu set up).
 */
export async function ownerLoginGone(): Promise<string | undefined> {
  return await ownerLoginMissing?.();
}

/** lark-cli said which scopes the call needs (any one of `scopes`). */
export class LarkScopeError extends Error {
  scopes: string[];
  constructor(scopes: string[], message: string) {
    super(message);
    this.scopes = scopes;
  }
}

/** Do not treat a bare API error (exit 0) as successful membership/capture. */
export function assertLarkResult(value: any) {
  if (value?.ok === false || (typeof value?.code === "number" && value.code !== 0)) {
    const error = value.error ?? value;
    if (Array.isArray(error.missing_scopes) && error.missing_scopes.length) throw new LarkScopeError(error.missing_scopes, `飞书 CLI：缺少权限 ${error.missing_scopes.join(" 或 ")}`);
    const message = redactLarkError(String(error.message ?? error.msg ?? value.msg ?? "飞书请求失败"));
    throw new Error([error.code ?? value.code, message.slice(0, 200), error.log_id ?? error.logId].filter(Boolean).join(" "));
  }
}

function redactLarkError(message: string) {
  return message.replace(/(Bearer\s+|(?:[\w-]*(?:token|secret|cookie))["']?\s*[=:]\s*["']?)[^\s,;"'}]+/gi, "$1[已隐藏]");
}
