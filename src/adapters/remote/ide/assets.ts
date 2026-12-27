import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { App } from "../../../core/app.ts";
import { workbenchNls } from "./ide-locale.ts";
import { IDE_BASE, deny } from "./workbench.ts";

/** The waiting page's own route under /ide: the download's progress (GET), a retry (POST). */
export const DOWNLOAD_ROUTE = "/__omem/server-download";

/**
 * Shown while there is no server build to run: omem's download with its progress (or, with omem's
 * download turned off, serve-web's own, which shows none), entered by itself once ready.
 */
export function ideWaitingPage() {
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>准备 VS Code</title>
<style>body{font:15px/1.7 system-ui;margin:24px;max-width:680px;overflow-wrap:anywhere;color-scheme:light dark}button{font:inherit;padding:6px 16px;cursor:pointer}pre{white-space:pre-wrap}progress{width:100%;height:10px}</style>
<h1 style="font-size:22px">正在准备网页版 VS Code</h1>
<p>首次使用需要下载服务端；所有项目共用，已有完整版本会直接复用，新版本以后在后台下载。准备好了会自动进入。</p>
<progress id="bar" hidden></progress>
<p id="status" role="status">正在检查……</p><pre id="error" hidden></pre><button id="retry" hidden>重新下载</button>
<script>
const route = '${IDE_BASE}${DOWNLOAD_ROUTE}';
const status = document.getElementById('status');
const error = document.getElementById('error');
const retry = document.getElementById('retry');
const bar = document.getElementById('bar');
let started = Date.now();
let timer;
let last = null;
const mb = (n) => (n / 1048576).toFixed(n >= 10485760 ? 0 : 1) + ' MB';
const waited = () => Math.floor((Date.now() - started) / 1000);
function stop(message, detail = '') {
  clearTimeout(timer);
  bar.hidden = true;
  status.textContent = message;
  error.textContent = detail;
  error.hidden = !detail;
  retry.hidden = false;
}
function show(d) {
  const version = d.version ? ' ' + d.version : '';
  if (d.state === 'checking') { bar.hidden = false; bar.removeAttribute('value'); return '正在查询最新的服务端版本……'; }
  if (d.state === 'extracting') { bar.hidden = false; bar.removeAttribute('value'); return '已下载' + version + '（' + mb(d.received) + '），正在解压……'; }
  bar.hidden = false;
  const now = Date.now();
  const speed = last && now > last.at ? (d.received - last.received) / ((now - last.at) / 1000) : 0;
  last = { at: now, received: d.received };
  const rate = speed > 0 ? '，' + mb(speed) + '/s' : '';
  if (!d.total) { bar.removeAttribute('value'); return '正在下载服务端' + version + '：已下载 ' + mb(d.received) + rate; }
  bar.max = d.total; bar.value = d.received;
  const left = speed > 0 ? '，约 ' + Math.max(1, Math.round((d.total - d.received) / speed)) + ' 秒' : '';
  return '正在下载服务端' + version + '：' + mb(d.received) + ' / ' + mb(d.total) + '（' + Math.floor(d.received * 100 / d.total) + '%' + rate + left + '）';
}
async function check() {
  if (waited() >= 1800) return stop('准备超过 30 分钟。下载可能较慢或已中断，可稍后重新检查。');
  try {
    const state = await (await fetch(route, {cache: 'no-store', signal: AbortSignal.timeout(15000)})).json();
    const d = state.download;
    if (!state.ready && d && d.purpose === 'first' && d.state === 'error') return stop('下载 VS Code 服务端失败。', d.error || '');
    if (!state.ready && d && d.purpose === 'first' && d.state !== 'ready') {
      status.textContent = show(d);
      timer = setTimeout(check, 1000);
      return;
    }
    // A build is here, or serve-web downloads one itself (no progress to show then).
    const response = await fetch(location.href, {cache: 'no-store', headers: {accept: 'text/html'}, signal: AbortSignal.timeout(30000)});
    if (response.status === 200) { location.reload(); return; }
    if (response.status !== 202) return stop('准备失败（HTTP ' + response.status + '）', await response.text());
    bar.hidden = false; bar.removeAttribute('value');
    status.textContent = '已等待 ' + waited() + ' 秒，服务端仍在准备中……';
    timer = setTimeout(check, 3000);
  } catch (e) { stop('检查连接失败，请重新检查。', e.message); }
}
retry.onclick = async () => {
  started = Date.now(); last = null; retry.hidden = true; error.hidden = true;
  status.textContent = '正在重新下载……';
  await fetch(route, {method: 'POST', cache: 'no-store'}).catch(() => {});
  check();
};
timer = setTimeout(check, 300);
</script></html>`;
}

/** The interface strings omem built for a server build and language; null (English) when it cannot. */
export function safeNls(app: App, commit: string, locale: string) {
  try {
    return workbenchNls(join(app.home, "ide"), commit, locale);
  } catch {
    return null;
  }
}

export async function serveNls(app: App, commit: string, locale: string, req: IncomingMessage, res: import("node:http").ServerResponse) {
  const built = safeNls(app, commit, decodeURIComponent(locale));
  if (!built) return deny(res, 404, "没有这一版的界面翻译");
  // Rebuilt when the language pack changes: asked again each time, sent again only when it did.
  const st = statSync(built.file);
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const head = { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", etag, vary: "accept-encoding" };
  if (req.headers["if-none-match"] === etag) return void res.writeHead(304, head).end();
  const body = readFileSync(built.file);
  if (!acceptsGzip(req)) return void res.writeHead(200, head).end(body);
  const packed = await gzipAsync(body);
  res.writeHead(200, { ...head, "content-encoding": "gzip", "content-length": String(packed.length) });
  res.end(packed);
}

// ---- serve-web's static files: compressed once, kept for the build ---------------------------
// serve-web sends them uncompressed (workbench.js alone is over 20 MB), slow through `omem peer
// open` and a middle node. Under /ide/stable-<commit>/static/ a file never changes within a build:
// gzipped once into <home>/ide/gzip/<commit>/ and served from there, `immutable` for the browser.
export const STATIC = /^\/stable-([0-9a-f]{40})\/static\/[^?#]+$/;
export const PACKABLE = /^(text\/|application\/(javascript|json|xml|wasm)|image\/svg)/;
export const IMMUTABLE = "public, max-age=31536000, immutable";
export const gzipAsync = promisify(gzip);

/** 只有客户端接受 gzip 才能用压缩缓存。显式权重优先于通配符，q=0 表示拒绝。 */
export function acceptsGzip(req: IncomingMessage) {
  let gzipWeight: number | undefined;
  let wildcard = 0, identity = 0;
  for (const item of (req.headers["accept-encoding"] ?? "").split(",")) {
    const match = /^((?:x-)?gzip|identity|\*)(?:\s*;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(item.trim());
    if (!match) continue;
    const weight = Number(match[2] ?? 1);
    if (match[1] === "*") wildcard = weight;
    else if (match[1].toLowerCase() === "identity") identity = weight;
    else gzipWeight = weight;
  }
  const weight = gzipWeight ?? wildcard;
  return weight > 0 && weight >= identity;
}

export const packedPath = (app: App, commit: string, url: string) => join(app.home, "ide", "gzip", commit, createHash("sha1").update(url).digest("hex"));
let prunedFor = "";

export function servePacked(file: string, res: import("node:http").ServerResponse) {
  let type: string;
  let body: Buffer;
  try {
    type = (JSON.parse(readFileSync(`${file}.json`, "utf8")) as { type: string }).type;
    body = readFileSync(`${file}.gz`);
  } catch {
    return false;
  }
  res.writeHead(200, { "content-type": type, "content-encoding": "gzip", "content-length": String(body.length), "cache-control": IMMUTABLE, vary: "accept-encoding" });
  res.end(body);
  return true;
}

/** The body first, its type last: a file with a type is complete. Other builds' files go. */
export function storePacked(commit: string, file: string, body: Buffer, type: string) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.gz.tmp`, body);
    renameSync(`${file}.gz.tmp`, `${file}.gz`);
    writeFileSync(`${file}.json`, JSON.stringify({ type }));
    if (prunedFor === commit) return;
    prunedFor = commit;
    const root = dirname(dirname(file));
    for (const d of readdirSync(root)) if (d !== commit) rmSync(join(root, d), { recursive: true, force: true });
  } catch { /* served uncached next time */ }
}
