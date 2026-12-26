import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { field } from "../../../kernel/base/json-path.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { checkGuardedUrl } from "../bridge/browser-guard.ts";
import { AadMcp } from "../browser/aad.ts";
import { lenderProfile, lendOfDir } from "../lending.ts";
import { alivePort, clearStaleLock, PROFILE_NAME, profilesRoot, readMeta } from "../profiles.ts";
import { redactRecordedJwts } from "../recording/redact.ts";
import { LoginRequired } from "./browser.ts";
import type { QueryRequest, Query } from "./contract.ts";
import { queryTab } from "./tab.ts";

export function managedProfiles(app: App, user: string) {
  const root = profilesRoot(app, user);
  if (process.platform !== "linux" || !existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter(d => d.isDirectory() && PROFILE_NAME.test(d.name) && !readMeta(join(root, d.name)).expiresAt)
    .map(d => d.name).sort();
}

type Source = NonNullable<QueryRequest["managed"]>;
const busy = new Set<string>();

export async function readManaged(app: App, request: QueryRequest, source: Source, params: Record<string, string>,
  check: () => unknown, expected?: Query["identity"]) {
  const owner = (await hostAccount(app)).userId;
  const { profile, probe, field: labelPath } = source;
  const login = () => new LoginRequired("请共享人在远程页用「" + profile + "」重新登录，核对账号和身份接口后再试");
  const locate = async () => {
    await check();
    if (process.platform !== "linux" || (await hostAccount(app)).userId !== owner || request.browserId !== "managed:" + profile)
      throw new HttpError(403, "受管资料不匹配");
    const info = lenderProfile(app, owner, profile);
    if (!info || info.name !== profile || readMeta(info.dir).expiresAt || lendOfDir(info.dir)) throw login();
    const stat = statSync(info.dir);
    return { dir: info.dir, stamp: [stat.dev, stat.ino, stat.birthtimeMs].join("-") };
  };
  const { dir, stamp } = await locate();
  const digest = createHash("sha256").update(JSON.stringify([profile, probe, labelPath, stamp])).digest("hex");
  const current = async () => {
    const now = await locate();
    if (now.dir !== dir || now.stamp !== stamp) throw login();
  };
  if (expected && (expected.profile !== profile || expected.probe !== digest)) throw login();
  await checkGuardedUrl(request.origin);
  if (busy.has(dir)) throw new HttpError(409, "这份资料正在查询，请稍后再试");
  busy.add(dir);
  let mcp: AadMcp | undefined;
  let tab: Awaited<ReturnType<typeof queryTab>> | undefined;
  try {
    await current();
    let port = await alivePort(dir);
    if (!port) {
      if (await clearStaleLock(dir)) throw new HttpError(409, "这份资料正由其他浏览器使用，请稍后重试");
      await current();
      mcp = new AadMcp(["--allow-input"]);
      await mcp.start().catch(() => { throw new HttpError(409, "受管浏览器未能启动"); });
      await current();
      const opened = await mcp.call("browser_open", { profile_dir: dir, browser: "chrome", headless: true }, 30_000)
        .catch(() => { throw new HttpError(409, "受管资料暂时无法打开，请共享人在远程页核对"); });
      port = Number(opened.port);
    }
    await current();
    tab = await queryTab(dir, port);
    const inspect = async () => {
      const body = await tab!.read(request.origin + probe, current);
      const raw = field(body, labelPath);
      const label = typeof raw === "string" ? raw.trim() : Number.isSafeInteger(raw) ? String(raw) : "";
      if (!label || label.length >= 200 || redactRecordedJwts(label) !== label ||
          /[\x00-\x1f]|\[REDACTED|^(0|true|false|null|undefined|anonymous|guest)$/i.test(label)) throw login();
      return label;
    };
    const label = await inspect();
    if (expected && label !== expected.label) throw login();
    const url = new URL(request.origin + request.path);
    url.search = new URLSearchParams(params).toString();
    const body = await tab.read(url.href, current);
    if (await inspect() !== label) throw login();
    await current();
    return { body, identity: { profile, label, probe: digest, name: "受管资料 · " + profile } };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw login();
  } finally {
    try { await tab?.close(); await mcp?.close(); }
    finally { busy.delete(dir); }
  }
}
