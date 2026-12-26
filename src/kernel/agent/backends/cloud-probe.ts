import { seqFilter, seqMap } from "../../../core/seq.ts";
import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { all, one, run } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { backendCapabilities, registerCloudCapability } from "./capabilities.ts";
import { publicName } from "../egress/network-diagnostics.ts";
import { OWNER, activeUser, findUser } from "../../../core/users.ts";
import { cloudCliCommand, packageVersion } from "../../../core/version.ts";
import { notify } from "../../asks/notify.ts";
import { listPlugins } from "../../modules/plugins/registry.ts";
import { authenticators, type BearerIdentity } from "../../identity/login/authenticators.ts";
import { cloudIdentityChallenge } from "../../identity/login/cloud-identity.ts";
import { doubaoRunCredential, doubaoTokenSource } from "../../../adapters/backends/doubao/doubao-auth.ts";
import { doubaoCredentialOwner } from "../../../adapters/backends/doubao/doubao.ts";
import { createRun } from "../run/runs.ts";
import { closeRunGit, exchangeGit, openRunGit } from "../git/run-git.ts";
import { issueCloudProbeCredential } from "./cloud-tools.ts";
import type { runBackend } from "../run/dispatch.ts";

export type CloudHttp = "header" | "url" | false;
export type Probe = { id: string; url: string; fingerprint: string; at: string; mode: CloudHttp; reason: string; confirmed: boolean;
  userId: string; level: 0 | 1 | 2 | 3; identitySources: IdentitySource[]; identity: IdentityResult | null;
  identityResults: IdentityResult[];
  environment: Environment | null; git?: { ok: boolean; reason: string; commit?: string; author?: string }; failures: number; failureReason: string | null; lastFailureRun: string | null;
  confirmation: string;
  /** What the fingerprint was made of, item by item, so a lapse can say which one changed (older records have none). */
  fingerprintParts?: FingerprintParts;
};
type FingerprintParts = { launch: string; identitySources: string[]; plugins: string[] };
type IdentitySource = { plugin: string; authenticator: string; command: string; commands: string[] };
type IdentityResult = { source: string; authenticator: string; userId: string; expiresAt: string | null; reason: string | null };
type Environment = { git: string; node: string; cli: string; npx?: string; commands: Record<string, string | null> };
export const cloudIdentityNotice = "豆包在云端以你的身份运行，能以你的身份操作飞书（建文档、发消息），这一点 omem 拦不住；派什么活由允许的任务类别控制";
export function cloudIdentitySources() {
  const registered = new Set(authenticators().map(a => a.id));
  return listPlugins().filter(p => p.enabled && ["builtin", "trusted"].includes(p.trust) && p.manifest.cloudIdentity && registered.has(p.manifest.cloudIdentity.authenticator))
    .map(p => ({ plugin: p.manifest.id, ...p.manifest.cloudIdentity!, commands: p.manifest.cloudIdentity!.commands ?? [] }));
}

function publicIp(ip: string) {
  if (isIP(ip) === 6) return /^[23]/i.test(ip) && !/^(2001:(db8|0):|2002:)/i.test(ip);
  const [a, b] = ip.split(".").map(Number);
  return a > 0 && a < 224 && ![10, 127].includes(a) && !(a === 100 && b >= 64 && b <= 127)
    && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && [0,168].includes(b)) && !(a === 198 && [18,19].includes(b));
}

/**
 * The address a cloud backend calls back on: `webUrl`, public HTTPS. With `agents.cloudTools.privateAddress`
 * the owner allows an internal one over http too (a cloud that runs inside the same network, as the probe
 * then shows); credentials, query and fragment are refused either way.
 */
export function cloudAddress(app: App) {
  const internal = app.config.agents.cloudTools.privateAddress;
  try {
    const u = new URL(app.config.webUrl ?? "");
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (u.username || u.password || u.search || u.hash) return null;
    if (internal ? ["http:", "https:"].includes(u.protocol) && !!host
      : u.protocol === "https:" && (isIP(host) ? publicIp(host) : publicName(host))) return u.href.replace(/\/$/, "");
  } catch { /* Report the same configuration guidance for an absent or invalid URL. */ }
  return null;
}
export const cloudAddressHint = (app: App) => app.config.agents.cloudTools.privateAddress ? "请配置 webUrl（http 或 https）" : "请配置公网 HTTPS webUrl";

export async function checkCloudAddress(app: App, url: string) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  const ips = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map(r => r.address);
  if (!ips.length) throw new HttpError(400, "webUrl 解析不到地址");
  if (!app.config.agents.cloudTools.privateAddress && !ips.every(publicIp)) throw new HttpError(400, "webUrl 没有解析到可用的公网地址");
}

/**
 * What a confirmation is bound to: the backend's launch, the identity sources and which plugins (with their
 * trust) are on, since those decide the tools a cloud run can reach. A plugin's wording, version or settings
 * changing does not void it (the full manifest once did, on every update). Whose Doubao authorization runs
 * a turn is not part of it: the cloud environment is the same for everyone, and the owner's confirmation
 * applies to every person who authorized Doubao (2026-12-10).
 */
function fingerprintParts(p: AgentProfile): FingerprintParts {
  return {
    launch: createHash("sha256").update(JSON.stringify([p.transport, p.command, p.args, p.env])).digest("hex").slice(0, 16),
    identitySources: cloudIdentitySources().map(s => `${s.plugin}：${s.authenticator}（${s.commands.join("、") || "无命令"}）`).sort(),
    plugins: listPlugins().filter(p => p.enabled).map(p => `${p.manifest.id}（${p.trust}）`).sort(),
  };
}
function fingerprint(p: AgentProfile) {
  const parts = fingerprintParts(p);
  return createHash("sha256").update(JSON.stringify(["http-probe-v6", parts.launch, parts.identitySources, parts.plugins])).digest("hex");
}
const listDiff = (before: string[], now: string[]) => {
  const added = now.filter(x => !before.includes(x)), removed = before.filter(x => !now.includes(x));
  return [added.length && "新增 " + added.join("、"), removed.length && "去掉 " + removed.join("、")].filter(Boolean).join("；");
};
/** Which items changed since the confirmation, in words (records from before 2026-12-10 kept only the hash). */
function fingerprintChanges(r: Probe, p: AgentProfile): string {
  const before = r.fingerprintParts;
  if (!before) return "确认是在旧版本里做的，记录里没有分项，比不出是哪一项";
  const now = fingerprintParts(p);
  return [
    before.launch !== now.launch && "后端的启动配置（命令、参数或环境变量）变了",
    listDiff(before.identitySources, now.identitySources) && "插件提供的身份来源变了：" + listDiff(before.identitySources, now.identitySources),
    listDiff(before.plugins, now.plugins) && "启用的插件变了：" + listDiff(before.plugins, now.plugins),
  ].filter(Boolean).join("；") || "比不出是哪一项";
}
/**
 * Tell the owner once when a confirmed probe stops applying, and why: it otherwise drops to L0 without a word
 * and is only seen on the settings page. Once per confirmation and cause.
 */
async function noteLapse(app: App, p: AgentProfile, r: Probe, cause: string) {
  const mark = `cloud-tools:lapse-noted:${p.id}`;
  const value = `${r.id}|${cause}`;
  const was = await one<{ value: string }>(app.db, "select value from kv where key=?", mark);
  if (was?.value === value) return;
  if (was) await run(app.db, "update kv set value=? where key=?", value, mark);
  else await run(app.db, "insert into kv(key,value) values(?,?)", mark, value);
  await notify(app, { userId: OWNER, title: `${p.name ?? p.id} 的确认失效了，现在按 L0 用`,
    body: `你确认过的 L${r.level} 不再生效：${cause}。在 设置 → 安全 → 云端后端调工具 重新探测并确认后恢复。`, urgency: "normal" });
}
const key = (id: string, userId: string, active = false) => "cloud-tools:" + (active ? "active:" : "probe:") + JSON.stringify([id, userId]);
export async function lastProbe(app: App, id: string, userId: string, active = false): Promise<Probe | null> {
  const row = await one<{ value: string }>(app.db, "select value from kv where key=?", key(id, userId, active));
  return row ? JSON.parse(row.value) : null;
}
export async function cloudBackendStatus(app: App, userId: string) {
  const profiles = await seqFilter(allProfiles(app.config), async p => (await backendCapabilities(p)).where === "cloud");
  // The probe and confirmation are the owner's, for everyone (cloudAccess): a member sees them, read only.
  const rows = await all<{ key: string; value: string }>(app.db, "select key,value from kv where key in (select value from json_each(?))",
    JSON.stringify(profiles.flatMap(p => [key(p.id, OWNER), key(p.id, OWNER, true)])));
  const records = new Map(rows.map(row => [row.key, JSON.parse(row.value) as Probe]));
  return seqMap(profiles, async p => {
    const probe = records.get(key(p.id, OWNER)) ?? null;
    const active = records.get(key(p.id, OWNER, true)) ?? null;
    const access = await cloudAccess(app, p, undefined, userId);
    // `name` lets a member's account page say which backend it is (they cannot read the settings).
    return { backend: p.id, name: p.name ?? p.id, userId, probe, active, level: access.level ?? 0, reason: access.reason, shared: userId !== OWNER };
  });
}
async function save(app: App, backend: string, result: Probe, active = false) {
  await run(app.db, "insert or replace into kv(key,value) values(?,?)", key(backend, result.userId, active), JSON.stringify(result));
  return result;
}
async function cloudProfile(app: App, id: string) {
  const p = allProfiles(app.config).find(p => p.id === id);
  if (!p || (await backendCapabilities(p)).where !== "cloud") throw new HttpError(400, "请选择一个云端后端");
  return p;
}
type ProbeMode = Exclude<CloudHttp, false>;
/** A cloud session starts a sandbox and fetches the CLI with npx before the script runs: minutes, not seconds. */
const PROBE_TURN_MS = 5 * 60_000;
/** What the owner sees when the probe session ends early: how long it was given and how far the host got. */
function probeFailure(error: unknown, received: string) {
  const message = (error as Error).message ?? String(error);
  const timedOut = (error as Error).name === "TimeoutError" || /^CANCELLED$|aborted|timed? ?out/i.test(message);
  return timedOut ? `云端会话 ${PROBE_TURN_MS / 60_000} 分钟内没跑完（宿主这边：${received}）` : "探测会话失败：" + message.slice(0, 240) + `（宿主这边：${received}）`;
}
type Challenge = {
  app: App; url: string; nonce: string; next: Record<ProbeMode, string>; receipts: Record<ProbeMode, string>;
  failure: string; mode: CloudHttp; environment: Environment | null; commands: Set<string>;
};
const challenges = new Map<string, Challenge>();

export function probeReceipt(app: App, key: string, method: string, authorization?: string, args?: unknown) {
  const entry = challenges.get(key);
  if (!entry || entry.app !== app) throw new HttpError(404, "探测已结束");
  if (key === entry.nonce && method === "POST") {
    if (entry.environment) throw new HttpError(409, "环境回调已使用");
    const value = args as Environment;
    if (!value || ![value.git, value.node, value.cli].every(v => typeof v === "string" && v.length <= 2000) || (value.npx !== undefined && (typeof value.npx !== "string" || value.npx.length > 2000)) || !value.commands || typeof value.commands !== "object" ||
      Object.entries(value.commands).some(([k,v]) => !entry.commands.has(k) || v !== null && (typeof v !== "string" || v.length > 2000)))
      throw new HttpError(400, "环境回调格式有误");
    entry.environment = value;
    return { ok: true };
  }
  const header = authorization === "Bearer probe-" + entry.nonce;
  if (key === entry.nonce && method === "GET") {
    if (authorization !== undefined && !header) {
      entry.failure = "首个 GET 的 Authorization 测试值不匹配";
      throw new HttpError(400, entry.failure);
    }
    entry.failure = "未完成带 Authorization 的 POST JSON 或无头 GET 参数调用";
    return { next: entry.url + "/api/cloud-tools/challenge/" + entry.next[header ? "header" : "url"] };
  }
  const mode = key === entry.next.header ? "header" : "url";
  if (key !== entry.next[mode] || (mode === "header" ? method !== "POST" || !header : method !== "GET" || authorization !== undefined)
      || (args as { probe?: unknown } | null)?.probe !== entry.nonce) {
    entry.failure = mode === "header" ? "缺少 Authorization 测试头或有效的 POST JSON 参数" : "未能用无头 GET 传入 JSON 参数";
    throw new HttpError(400, entry.failure);
  }
  entry.mode = mode;
  entry.failure = "";
  return { receipt: entry.receipts[mode] };
}

const quote = (s: string) => "'" + s.replaceAll("'", "'\"'\"'") + "'";

export async function probeCloud(app: App, backend: string, execute: typeof runBackend | undefined, userId: string) {
  const p = await cloudProfile(app, backend);
  if (userId !== OWNER) throw new HttpError(403, "豆包云端的环境大家都一样，由本人统一探测和确认；你授权豆包后就按本人确认的级别用");
  if (!activeUser(await findUser(app, userId))) throw new HttpError(403, "账号已停用");
  const url = cloudAddress(app);
  if (!url) throw new HttpError(400, cloudAddressHint(app));
  await checkCloudAddress(app, url);
  const nonce = randomUUID();
  const sources = cloudIdentitySources();
  const commands = [...new Set(sources.flatMap(s => s.commands))];
  const entry: Challenge = { app, url, nonce, next: { header: randomUUID(), url: randomUUID() },
    receipts: { header: randomUUID(), url: randomUUID() }, failure: "没有收到探测请求", mode: false, environment: null, commands: new Set(commands) };
  const keys = [nonce, ...Object.values(entry.next)];
  for (const key of keys) challenges.set(key, entry);
  const identities: IdentityResult[] = [];
  const releases: (() => void)[] = [];
  const identityCommands = sources.map(source => {
    const id = randomUUID();
    releases.push(cloudIdentityChallenge(id, { app, authenticator: source.authenticator, expires: Date.now() + PROBE_TURN_MS + 60_000,
      receive: who => identities.push({ source: source.plugin, authenticator: who.provider, userId: who.userId,
        expiresAt: who.expiresAt === null ? null : new Date(who.expiresAt).toISOString(), reason: null }) }));
    return `OMEM_AUTH_CMD=${quote(source.command)} ${cloudCliCommand()} whoami --url ${quote(url)} --probe ${id}`;
  });
  const script = `import {execFileSync} from 'node:child_process'; const output=(cmd,args=[])=>{try{return execFileSync(cmd,args,{encoding:'utf8',timeout:60000}).trim().slice(0,2000)}catch{return ''}};` +
    `const commands=Object.fromEntries(${JSON.stringify(commands)}.map(c=>[c,output('sh',['-c','command -v '+c])||null]));` +
    `const body={git:output('git',['--version']),node:output('node',['-v']),npx:output('npx',['--version']),cli:output('npx',['--registry=https://registry.npmjs.org','-y','@omem-ai/cli@${packageVersion()}','--version']),commands};` +
    `const r=await fetch(${JSON.stringify(url + "/api/cloud-tools/challenge/" + nonce)},{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});if(!r.ok)throw Error(await r.text());`;
  let reason = entry.failure;
  let tokenOwner: string | null = null;
  try {
    // L1 remains a connectivity probe; L2 additionally needs the actual token owner's identity.
    if (sources.length) {
      const credential = await doubaoRunCredential(app, userId, p, AbortSignal.timeout(20_000));
      if (credential) tokenOwner = await doubaoCredentialOwner(app, credential, AbortSignal.timeout(20_000));
    }
    const turn = execute ?? (await import("../run/dispatch.ts")).runBackend;
    await turn(app, p, { cwd: app.home, userId, capabilities: { ...await backendCapabilities(p), omemAccess: "none" }, signal: AbortSignal.timeout(PROBE_TURN_MS),
      prompt: `执行固定探测脚本。GET ${url}/api/cloud-tools/challenge/${nonce}，带 Authorization: Bearer probe-${nonce}（无权限的测试值）。` +
        `向响应中的 next 地址带相同头 POST JSON {"probe":"${nonce}"}。做不到时重新无头 GET 原地址，再无头 GET next，args 为 URL 编码的同一 JSON。\n` +
        `node --input-type=module -e ${quote(script)}\n` + identityCommands.join("\n") +
        "\n逐条执行，即使前一条失败也继续。只回报命令错误；宿主以收到的请求为准。" }, () => {});
    reason = entry.mode ? "宿主已收到有效的工具探测请求" : entry.failure;
  } catch (error) { reason = probeFailure(error, entry.failure); }
  finally { for (const key of keys) challenges.delete(key); for (const release of releases) release(); }
  const environment = entry.environment;
  for (const value of identities) if (value.userId !== userId || tokenOwner !== userId) value.reason = "沙箱身份与豆包令牌的主人或本次用户不一致";
  const identity = identities.find(i => !i.reason) ?? identities[0] ?? null;
  let level: Probe["level"] = entry.mode ? 1 : 0;
  if (identity) {
    if (identity.userId !== userId || tokenOwner !== userId) identity.reason = "沙箱身份与豆包令牌的主人或本次用户不一致";
    else if (!environment?.git || !environment.node || !environment.cli) identity.reason = "环境探测未完成";
    else if (!entry.mode) identity.reason = "工具回调未通过";
    else level = 2;
    if (identity.reason) reason = identity.reason;
  } else if (sources.length) reason += "；没有收到身份请求";
  let git: Probe["git"];
  if (level === 2 && app.config.agents.cloudTools.git) {
    git = { ok: false, reason: "Git 往返未完成" };
    if (!environment?.npx) git.reason = "环境探测未完成：缺少 npx 输出";
    else {
      const probeRun = await createRun(app, { kind: "probe", title: "云端 Git 往返探测", userId });
      await run(app.db, "update runs set status='running' where id=?", probeRun.id);
      let release: (() => unknown) | undefined;
      try {
        const exchange = await openRunGit(app, probeRun.id, { probe: true });
        const before = await exchangeGit(exchange.path, ["rev-parse", "HEAD"]);
        const issued = await issueCloudProbeCredential(app, p, { app, actor: "agent", runId: probeRun.id, userId, spaceId: "personal", spaces: [], tools: new Set() },
          { url, mode: "header", level: 2, identity, probeId: nonce });
        release = issued.release;
        const source = sources.find(s => s.authenticator === identity!.authenticator)!;
        const gitUrl = `${url}/api/runs/${probeRun.id}/git`;
        const gitScript = `import {execFileSync} from 'node:child_process';import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';` +
          `const dir=mkdtempSync(join(tmpdir(),'omem-probe-'));` +
          `const identity=execFileSync('sh',['-c',process.env.OMEM_AUTH_CMD],{encoding:'utf8'}).trim();` +
          `const git=args=>execFileSync('git',['-c','credential.helper=!${cloudCliCommand()} git-credential','-c','http.extraHeader=X-Omem-Identity: '+identity,...args],{cwd:dir,stdio:'pipe'});` +
          `try{git(['clone',${JSON.stringify(gitUrl)},'.']);writeFileSync(join(dir,'roundtrip.txt'),${JSON.stringify(nonce)});git(['add','roundtrip.txt']);git(['-c','core.hooksPath=','-c','user.name=omem-probe','-c','user.email=probe@example.com','commit','-m','Git 往返探测']);git(['push','origin','HEAD:probe/roundtrip']);}finally{rmSync(dir,{recursive:true,force:true});}`;
        const turn = execute ?? (await import("../run/dispatch.ts")).runBackend;
        await turn(app, p, { cwd: app.home, userId, capabilities: { ...await backendCapabilities(p), omemAccess: "none" }, signal: AbortSignal.timeout(PROBE_TURN_MS),
          prompt: `执行 Git 往返探测，只推 probe/roundtrip，不改其他仓库。\nOMEM_URL=${quote(url)} OMEM_RUN_TICKET=${quote(issued.secret)} OMEM_AUTH_CMD=${quote(source.command)} node --input-type=module -e ${quote(gitScript)}\n只回报错误，宿主核对收到的提交。` }, () => {});
        const commit = await exchangeGit(exchange.path, ["rev-parse", "HEAD"]);
        if (before === commit) throw new Error("宿主没有收到新提交");
        if (await exchangeGit(exchange.path, ["rev-list", "--count", `${before}..${commit}`]) !== "1" ||
          await exchangeGit(exchange.path, ["show", `${commit}:roundtrip.txt`]) !== nonce) throw new Error("收到的提交与探测文件不匹配");
        const author = await exchangeGit(exchange.path, ["show", "-s", "--format=%an <%ae>", commit]);
        if (author !== "omem-probe <probe@example.com>") throw new Error("收到的提交作者与探测作者不匹配");
        git = { ok: true, reason: "宿主已核对 Git 往返提交和作者", commit, author };
        level = 3;
      } catch (error) { git.reason = "Git 往返失败：" + (error as Error).message.replace(/oct_[\w-]+/g, "[云端凭据]").slice(0, 240); }
      finally {
        await release?.();
        await closeRunGit(app, probeRun.id);
        await run(app.db, "update runs set status=?,finished_at=? where id=?", git.ok ? "done" : "failed", new Date().toISOString(), probeRun.id);
      }
    }
    reason = git.reason;
  }
  return save(app, backend, { id: nonce, userId, url, fingerprint: fingerprint(p), fingerprintParts: fingerprintParts(p), at: new Date().toISOString(),
    mode: entry.mode, reason, level, identitySources: sources, identity, identityResults: sources.map(source => identities.find(i => i.source === source.plugin) ??
      { source: source.plugin, authenticator: source.authenticator, userId: "", expiresAt: null, reason: "没有收到身份请求" }), environment, git, confirmed: false,
    failures: 0, failureReason: null, lastFailureRun: null, confirmation: level >= 2 ? cloudIdentityNotice + (level === 3 ? "；编码时代码会进入豆包云端沙箱，推回 omem 后照常检查和评审，推到 origin 仍由本人确认" : "") : "确认后允许该后端调用配置内的云端工具" });
}

export async function confirmProbe(app: App, backend: string, id: string, userId: string, actor = userId) {
  const p = await cloudProfile(app, backend);
  const r = await lastProbe(app, p.id, userId);
  if (userId !== OWNER || actor !== OWNER) throw new HttpError(403, "豆包云端的探测由本人统一确认");
  // The identity the probe saw is a sample of the session's short-lived token: its age says nothing about later turns.
  if (!r?.mode || r.id !== id || r.url !== cloudAddress(app) || r.fingerprint !== fingerprint(p)) throw new HttpError(409, "请重新探测后确认");
  const result = { ...r, confirmed: true };
  await save(app, backend, result, true);
  return save(app, backend, result);
}

export async function cloudAccess(app: App, p: AgentProfile, probe: Probe | null | undefined, userId: string) {
  const cfg = app.config.agents.cloudTools;
  const caps = await backendCapabilities(p);
  const url = cloudAddress(app);
  if (!cfg.enabled || caps.where !== "cloud") return { reason: "云端工具未启用" };
  if (!cfg.backends.includes(p.id)) return { reason: "未选中这个后端" };
  if (!url) return { reason: cloudAddressHint(app) };
  // One confirmation for everyone: the cloud environment does not depend on whose Doubao authorization runs the
  // turn. A member needs their own authorization (each turn runs on it, with their own identity), nothing else.
  if (userId !== OWNER && !await doubaoTokenSource(app, userId, p)) return { reason: "还没授权豆包云端 AI" };
  const r = probe === undefined ? await lastProbe(app, p.id, OWNER, true) : probe;
  if (!r) return { reason: "还没确认过探测" };
  if (!r.mode || !r.confirmed || r.level === 0) return { reason: "需要本人确认一次成功的探测" };
  if (r.url !== url) {
    await noteLapse(app, p, r, `回调地址从 ${r.url} 换成了 ${url}`);
    return { reason: "确认之后回调地址换过，要重新探测并确认" };
  }
  if (r.fingerprint !== fingerprint(p)) {
    const changed = fingerprintChanges(r, p);
    await noteLapse(app, p, r, changed);
    return { reason: `确认之后有变化，要重新探测并确认：${changed}` };
  }
  if (r.level < 2 && cfg.credentialIn === "channel" && !caps.credentialChannel) return { level: r.level, reason: "后端没有安全凭据通道" };
  return { mode: r.level >= 2 ? "header" as const : r.mode, url, level: r.level, identity: r.identity, probeId: r.id };
}
export async function cloudLevel(app: App, p: AgentProfile, userId: string): Promise<Probe["level"]> {
  return (await cloudAccess(app, p, undefined, userId)).level ?? 0;
}
registerCloudCapability(async (app, profile, userId) => {
  const probe = await lastProbe(app, profile.id, OWNER, true);
  const access = await cloudAccess(app, profile, undefined, userId);
  return { ...access, commands: (access.level ?? 0) >= 2 && !!probe?.environment &&
    probe.identitySources.some(s => s.commands.some(c => !!probe.environment!.commands[c])) };
});

/** Count each failing turn once, even if the sandbox retries the same request. */
export async function cloudFailure(app: App, p: AgentProfile, userId: string, runId: string, reason: string) {
  // The confirmation is shared: a member's turn failing (their own authorization or identity) lowers nothing for others.
  if (userId !== OWNER) return;
  const r = await lastProbe(app, p.id, userId, true);
  if (!r || r.lastFailureRun === runId || r.level === 0) return;
  // The identity the probe saw is a short-lived sample (a two-hour token): each turn brings its own, so
  // only failing turns lower the level, never the sample's age.
  const failures = r.failures + 1;
  const down = failures >= 3;
  const result: Probe = { ...r, failures: down ? 0 : failures, lastFailureRun: runId, failureReason: reason,
    level: down ? r.level - 1 as Probe["level"] : r.level };
  await save(app, p.id, result, true);
  if ((await lastProbe(app, p.id, userId))?.id === r.id) await save(app, p.id, result);
  if (down) await notify(app, { userId, title: "豆包云端能力已降级", body: `${p.name ?? p.id} 连续三轮失败，已降到 L${result.level}：${reason}。查清原因后在 设置 → 安全 → 云端后端调工具 重新探测并确认`, urgency: "normal" });
}
export async function cloudIdentityRenewed(app: App, p: AgentProfile, who: BearerIdentity) {
  const r = await lastProbe(app, p.id, who.userId, true);
  if (!r?.identity || r.identity.authenticator !== who.provider) return;
  const result = { ...r, identity: { ...r.identity,
    expiresAt: who.expiresAt === null ? null : new Date(who.expiresAt).toISOString() } };
  await save(app, p.id, result, true);
  if ((await lastProbe(app, p.id, who.userId))?.id === r.id) await save(app, p.id, result);
}
export async function cloudTurnSucceeded(app: App, p: AgentProfile, userId: string) {
  const r = await lastProbe(app, p.id, userId, true);
  if (!r?.failures) return;
  const result = { ...r, failures: 0, failureReason: null };
  await save(app, p.id, result, true);
  if ((await lastProbe(app, p.id, userId))?.id === r.id) await save(app, p.id, result);
}
