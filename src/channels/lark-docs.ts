import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App } from "../core/app.ts";
import { all, one, run, withinTx } from "../core/db.ts";
import { notify, notifyRecurring, recurringOf } from "../core/notify.ts";
import { json, now, truncate } from "../core/util.ts";
import { accessibleSpaces, activeUser, findUser, OWNER } from "../core/users.ts";
import { usableFeatures } from "../auth/connections.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { findConnection } from "../auth/vault.ts";
import { keepOriginal } from "../sources/import.ts";
import { hasStoredFile } from "../core/stored-files.ts";
import { sourceText, upsertSource, type UpsertResult } from "../sources/store.ts";
import { catalogSourceChanged } from "../sources/catalog.ts";
import { moveSource, sourceRoute } from "../sources/archive.ts";
import { kbHomeFor, noteKbRoute, pinned, type KbHome } from "../sources/kb-home.ts";
import { larkActing, larkCli } from "./lark-cli.ts";
import { clearWikiLocationCache } from "./lark-wiki.ts";
import { withExtension } from "./lark-messages.ts";

/**
 * Feishu/Lark docs as originals, read through lark-cli with the reader's identity.
 *
 * `docs +fetch --doc-format markdown` returns Markdown with leftover DocxXML for
 * blocks Markdown has no form for. Everything that would need a Feishu login to
 * view is made local:
 * - images (`![](https://…/file/<token>)`, `<img src="<token>">`), whiteboards
 *   (thumbnail) and videos/attachments up to `lark.capture.docMediaMaxMB` are downloaded into
 *   files/ and referenced as `omem-file:<name>`; downloads are cached per token in
 *   the source's meta, so a re-read only fetches new media;
 * - embedded sheets become Markdown tables; bitables stay links;
 * - synced blocks are read from their source document;
 * - linked docs (`<cite>` and plain links) are imported into the same space (a knowledge-base
 *   document into the space its knowledge base is filed under, sources/kb-home.ts) and the
 *   link becomes `src:<id>`, `lark.capture.docLinkDepth` levels deep (at most
 *   `docMaxLinked` per doc); beyond that, links point at local copies when those exist.
 *   Unreadable docs stay Feishu links. The owner hears about their own failures once.
 *   Each reader's failures are retried with their own connection; only the
 *   link in the parent is rewritten, so the parent is not understood again.
 */

const SHEET_ROWS = 200;
const LEGACY_MISSING_KEY = "lark_doc_missing";
const MISSING_PREFIX = "lark_doc_missing:reader:";
const UNATTRIBUTED_MISSING_KEY = "lark_doc_missing:unattributed";
const DOC_PATH = /^\/(docx|wiki|docs)\/([A-Za-z0-9]+)/;
const DOC_URL = /https?:\/\/[\w.-]*(?:feishu\.cn|larksuite\.com|larkoffice\.com)\/(?:docx|docs|wiki)\/[A-Za-z0-9]+[^\s)"'<>\]]*/g;

export type LarkDocMeta = {
  /** An import using a rule's member consent does not authorize ordinary background refreshes. */
  ruleCapture?: true;
  wikiSpaceName?: string;
  wikiParentTitle?: string;
  wikiPath?: string;
  wikiMetadataCheckedAt?: string;
  wikiMetadataError?: string;
  wikiSpaceId?: string;
  wikiNodeToken?: string;
  wikiParentNodeToken?: string;
  parentUrl?: string;
  url: string;
  via: "lark-cli";
  revision?: string;
  documentId?: string;
  token?: string;
  /** media token → stored file name ("" when it could not be downloaded). */
  media?: Record<string, string>;
  /** Linked docs that could not be read, by normalized URL. */
  missing?: Record<string, { title: string; error: string }>;
  /**
   * How many levels of links this doc follows: `docLinkDepth` for a doc given to omem (a link in a
   * message, an import), one less for each level of links below it. Reading it again (refresh, update
   * check) follows only this many, so links of links do not start a new two levels each time.
   */
  depth?: number;
  /** Whose Feishu it was read with; `perReader`: it carries other files' content as that person saw it. */
  capturedBy?: string;
  perReader?: boolean;
  /** When omem last read it, when its content last changed here, Feishu's last edit, the last update check. */
  fetchedAt?: string;
  changedAt?: string;
  modifiedAt?: string;
  checkedAt?: string;
};

export type LarkDocResult = UpsertResult & {
  /** Linked docs that were created or changed (to be understood as well). */
  related: string[];
  /** Linked docs that could not be read. */
  missing: { url: string; title: string; error: string }[];
};

type Fetched = { title: string; content: string; revision: string; documentId: string };

/** Canonical form of a doc link: same host, `/docx|wiki|docs/<token>`, no query or anchor. */
export function normalizeDocUrl(url: string) {
  const u = new URL(url);
  const m = DOC_PATH.exec(u.pathname);
  if (!m) throw new Error("只支持飞书 docx / wiki 文档链接");
  return { url: `${u.protocol}//${u.host}/${m[1]}/${m[2]}`, type: m[1], token: m[2], origin: `${u.protocol}//${u.host}` };
}

async function fetchDoc(doc: string, extra: string[] = []): Promise<Fetched> {
  const response = await larkCli(["docs", "+fetch", "--doc", doc, "--as", "user", "--doc-format", "markdown", ...extra], 60_000);
  const d = response.data?.document;
  if (typeof d?.content !== "string") throw new Error("飞书返回内容为空");
  const content: string = d.content;
  const title = content.match(/<title>(.*?)<\/title>/)?.[1] || content.split("\n").find((l: string) => l.trim())?.replace(/^#+\s*/, "").slice(0, 120) || "飞书文档";
  return { title: unescapeXml(title), content: content.replace(/<title>.*?<\/title>\n?/, ""), revision: String(d.revision_id ?? ""), documentId: String(d.document_id ?? "") };
}

/** Read a Feishu/Lark docx or wiki page as Markdown (no media handling). */
export async function readLarkDocument(url: string): Promise<{ title: string; markdown: string; revision: string }> {
  const d = await fetchDoc(normalizeDocUrl(url).url);
  return { title: d.title, markdown: d.content, revision: d.revision };
}

// ---- media ---------------------------------------------------------------------------

const RATE_LIMITED = /rate|limit|frequen|too many|429|99991400/i;

/** lark-cli with a few waits when Feishu says the calls come too fast. */
async function patient(args: string[], timeoutMs: number, cwd: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await larkCli(args, timeoutMs, cwd);
    } catch (e) {
      if (attempt >= 3 || !RATE_LIMITED.test((e as Error).message)) throw e;
      await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
    }
  }
}

/**
 * Media downloads running at once across all docs: each is a lark-cli process, and several docs can be
 * read at the same time (a refresh, a wiki crawl, a message's links), each with PARALLEL_DOWNLOADS workers.
 */
const DOWNLOAD_SLOTS = 4;
let downloading = 0;
const downloadQueue: (() => void)[] = [];

/**
 * What the downloads are doing, for the diagnosis (a doc that takes an hour to read shows nowhere else):
 * each one waiting or running with the doc it is for, and the docs whose media took long lately.
 */
type Flight = { token: string; doc: string; phase: "queued" | "download" | "preview"; since: number };
const flights = new Set<Flight>();
/** One doc's media as it was read: how many, how long they waited for a slot and ran, the slowest one. */
export type MediaCost = { items: number; failed: number; queuedMs: number; runMs: number; slowest: { token: string; ms: number } | null };
export const newMediaCost = (): MediaCost => ({ items: 0, failed: 0, queuedMs: 0, runMs: 0, slowest: null });
type SlowDoc = { at: string; doc: string; seconds: number; items: number; failed: number; queuedSec: number; runSec: number; slowest: { token: string; seconds: number } | null };
const slowDocs: SlowDoc[] = [];
/** A doc whose media took this long is kept for the diagnosis and said in the log. */
const SLOW_DOC_MS = 30_000;
const shortToken = (t: string) => (t.length > 10 ? `${t.slice(0, 6)}…${t.slice(-3)}` : t);

/** Note what a doc's media cost once it is read; a slow one goes to the log and the diagnosis. */
export function noteMediaCost(doc: string, elapsedMs: number, cost: MediaCost) {
  if (!cost.items || elapsedMs < SLOW_DOC_MS) return null;
  const sec = (ms: number) => Math.round(ms / 100) / 10;
  const row: SlowDoc = {
    at: new Date().toISOString(), doc, seconds: sec(elapsedMs), items: cost.items, failed: cost.failed, queuedSec: sec(cost.queuedMs), runSec: sec(cost.runMs),
    slowest: cost.slowest ? { token: shortToken(cost.slowest.token), seconds: sec(cost.slowest.ms) } : null,
  };
  slowDocs.push(row);
  if (slowDocs.length > 30) slowDocs.splice(0, slowDocs.length - 30);
  console.warn(`[omem] 飞书文档的素材读得慢：${doc} 用了 ${row.seconds} 秒，${row.items} 个素材（${row.failed} 个失败），等空位合计 ${row.queuedSec} 秒、下载合计 ${row.runSec} 秒${row.slowest ? `，最慢的 ${row.slowest.token} ${row.slowest.seconds} 秒` : ""}`);
  return row;
}

/** The media downloads now (running and waiting, oldest first) and the docs whose media took long lately. */
export function mediaDownloadState() {
  const now = Date.now();
  const list = [...flights].map((f) => ({ token: shortToken(f.token), doc: f.doc, phase: f.phase, seconds: Math.round((now - f.since) / 1000) })).sort((a, b) => b.seconds - a.seconds);
  return { slots: DOWNLOAD_SLOTS, running: list.filter((f) => f.phase !== "queued"), queued: list.filter((f) => f.phase === "queued").length, oldestQueuedSec: list.find((f) => f.phase === "queued")?.seconds ?? 0, slowDocs: slowDocs.slice(-10) };
}

async function downloadMedia(app: App, token: string, type: "media" | "whiteboard", doc = "", cost?: MediaCost): Promise<string> {
  const flight: Flight = { token, doc, phase: "queued", since: Date.now() };
  flights.add(flight);
  if (downloading >= DOWNLOAD_SLOTS) await new Promise<void>((r) => downloadQueue.push(r));
  else downloading++;
  const started = Date.now();
  if (cost) cost.queuedMs += started - flight.since;
  flight.phase = "download";
  flight.since = started;
  try {
    return await downloadMediaNow(app, token, type, flight);
  } finally {
    flights.delete(flight);
    const ms = Date.now() - started;
    if (cost) {
      cost.runMs += ms;
      if (!cost.slowest || ms > cost.slowest.ms) cost.slowest = { token, ms };
    }
    // The slot passes straight to the next waiter, so the count never drops below what is running.
    const next = downloadQueue.shift();
    if (next) next();
    else downloading--;
  }
}

async function downloadMediaNow(app: App, token: string, type: "media" | "whiteboard", flight?: Flight): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "omem-doc-"));
  try {
    try {
      await patient(["docs", "+media-download", "--token", token, "--type", type, "--output", `./${token}`, "--as", "user"], 600_000, dir);
    } catch (e) {
      // Media the owner may view but not download (e.g. copied from a doc without download permission): the preview still works.
      if (type !== "media") throw e;
      if (flight) flight.phase = "preview";
      await patient(["docs", "+media-preview", "--token", token, "--output", `./${token}`, "--as", "user"], 600_000, dir).catch((p) => {
        throw new Error(`${(e as Error).message}；预览也失败：${(p as Error).message}`);
      });
    }
    const name = readdirSync(dir).find((n) => n.startsWith(token));
    if (!name) throw new Error("没有下载到文件");
    return keepOriginal(app, withExtension(join(dir, name)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function attrs(tag: string) {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w-]+)="([^"]*)"/g)) out[m[1]] = unescapeXml(m[2]);
  return out;
}

function unescapeXml(s: string) {
  return s.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** Text that is safe inside `[...]` / `![...]`. */
function label(s: string) {
  return s.replace(/\s+/g, " ").replace(/[[\]]/g, "").trim();
}

function megabytes(n: number) {
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

type Ctx = {
  app: App;
  origin: string;
  /** The doc's own link (for media too large to keep). */
  docUrl: string;
  media: Record<string, string>;
  /** Tokens seen in this version, so the cache only keeps what the doc still uses. */
  used: Set<string>;
  /** Videos and attachments larger than this stay in Feishu. */
  maxBytes: number;
  /** Tokens already attempted in this read (a failure is not retried within it). */
  tried: Set<string>;
  /** Content of other files written into this one (sheet tables, synced blocks): what the reader could see of them. */
  embeds: number;
  /** What this read's media cost (noteMediaCost). */
  cost?: MediaCost;
};

const PARALLEL_DOWNLOADS = 4;

/**
 * Download a doc's media a few at a time before the text is rewritten (one lark-cli call per item, each
 * about a second; one at a time made a doc with dozens of images take minutes). Rate limits back off in `patient`.
 */
async function prefetchMedia(ctx: Ctx, text: string) {
  const jobs: [string, "media" | "whiteboard"][] = [];
  for (const m of text.matchAll(/!\[(?:\\.|[^\]\\])*\]\(https?:\/\/[\w.-]+\/file\/([A-Za-z0-9]+)/g)) jobs.push([m[1], "media"]);
  for (const m of text.matchAll(/<img\b[^>]*?\/?>/g)) {
    const a = attrs(m[0]);
    const token = a.token ?? (a.src && /^[A-Za-z0-9]+$/.test(a.src) ? a.src : "");
    if (token) jobs.push([token, "media"]);
  }
  for (const m of text.matchAll(/<whiteboard\b[^>]*>/g)) if (attrs(m[0]).token) jobs.push([attrs(m[0]).token, "whiteboard"]);
  for (const m of text.matchAll(/<(?:source|file)\b[^>]*\btoken="[^"]+"[^>]*>/g)) {
    const a = attrs(m[0]);
    if (Number(a.size ?? 0) <= ctx.maxBytes) jobs.push([a.token, "media"]);
  }
  const todo = [...new Map(jobs.filter(([t]) => !ctx.media[t]).map((j) => [j[0], j])).values()];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL_DOWNLOADS, todo.length) }, async () => {
      while (next < todo.length) {
        const [token, type] = todo[next++];
        await media(ctx, token, type);
      }
    }),
  );
}

async function media(ctx: Ctx, token: string, type: "media" | "whiteboard") {
  ctx.used.add(token);
  if (ctx.media[token] || ctx.tried.has(token)) return ctx.media[token] ?? "";
  ctx.tried.add(token);
  if (ctx.cost) ctx.cost.items++;
  try {
    ctx.media[token] = await downloadMedia(ctx.app, token, type, ctx.docUrl, ctx.cost);
  } catch (e) {
    console.warn(`[omem] 下载飞书文档素材失败 ${token}：${(e as Error).message}`);
    ctx.media[token] = "";
    if (ctx.cost) ctx.cost.failed++;
  }
  return ctx.media[token];
}

/** Replace every match of `re` with the result of an async function, one at a time (lark-cli calls are rate limited). */
async function replaceAsync(text: string, re: RegExp, fn: (m: RegExpExecArray) => Promise<string>) {
  let out = "";
  let last = 0;
  for (const m of [...text.matchAll(re)]) {
    out += text.slice(last, m.index) + (await fn(m as RegExpExecArray));
    last = m.index! + m[0].length;
  }
  return out + text.slice(last);
}

/** `keepEmpty`: keep blank rows, so a row's index is its place in the sheet. */
export function csvRows(csv: string, keepEmpty = false) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (quoted) {
      if (c === '"' && csv[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") row.push(cell), (cell = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && csv[i + 1] === "\n") i++;
      row.push(cell), rows.push(row), (row = []), (cell = "");
    } else cell += c;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  return keepEmpty ? rows : rows.filter((r) => r.some((x) => x.trim()));
}

export function csvToTable(csv: string, maxRows = SHEET_ROWS) {
  const rows = csvRows(csv);
  if (!rows.length) return "";
  const width = Math.max(...rows.map((r) => r.length));
  const cell = (s = "") => s.replace(/\|/g, "\\|").replace(/\n/g, " ").trim();
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => cell(r[i])).join(" | ")} |`;
  const body = rows.slice(1, maxRows + 1).map(line);
  const more = rows.length - 1 > maxRows ? `\n\n（另有 ${rows.length - 1 - maxRows} 行未展开）` : "";
  return [line(rows[0]), `| ${Array(width).fill("---").join(" | ")} |`, ...body].join("\n") + more;
}

/** One worksheet as CSV, read with the owner's lark-cli (read only). */
export async function sheetCsv(token: string, sheetId: string, maxChars = 200_000) {
  const v = await larkCli(["sheets", "+csv-get", "--spreadsheet-token", token, "--sheet-id", sheetId, "--include-row-prefix=false", "--max-chars", String(maxChars), "--as", "user"], 60_000);
  const d = v.data ?? v;
  const csv = [d.annotated_csv, d.csv, d.content, d.text].find((x) => typeof x === "string");
  if (typeof csv !== "string") throw new Error("表格内容为空");
  return csv;
}

async function sheetTable(token: string, sheetId: string) {
  return csvToTable(await sheetCsv(token, sheetId));
}

function attr(s: string) {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** An HTML link: most of these sit inside tables, lists and other HTML, where Markdown is not parsed. */
function anchor(href: string, text: string) {
  return `<a href="${attr(href)}">${text.replace(/</g, "&lt;")}</a>`;
}

/**
 * Media, sheets, synced blocks, mentions and layout blocks → what the page can show without Feishu.
 * Images, videos and links are written as HTML because they often sit inside DocxXML tables and lists.
 * Links to other docs are left for `rewriteLinks`.
 */
async function localize(ctx: Ctx, text: string, synced = true): Promise<string> {
  await prefetchMedia(ctx, text);
  let out = text;
  // Markdown images pointing at Feishu file tokens; the alt text may contain escaped brackets (\[i\]).
  out = await replaceAsync(out, /!\[((?:\\.|[^\]\\])*)\]\(https?:\/\/[\w.-]+\/file\/([A-Za-z0-9]+)[^)]*\)/g, async (m) => {
    const file = await media(ctx, m[2], "media");
    return file ? `![${m[1].replace(/\s+/g, " ").trim()}](omem-file:${file})` : m[0];
  });
  // DocxXML images: <img name alt mime src="<token>"/> (or token="…").
  out = await replaceAsync(out, /<img\b[^>]*?\/?>/g, async (m) => {
    const a = attrs(m[0]);
    const token = a.token ?? (a.src && /^[A-Za-z0-9]+$/.test(a.src) ? a.src : "");
    if (!token) return m[0];
    const file = await media(ctx, token, "media");
    const alt = label(a.alt || a.name || "图片");
    return file ? `<img src="omem-file:${file}" alt="${attr(alt)}" />` : `［图片：${alt}］`;
  });
  out = await replaceAsync(out, /<whiteboard\b[^>]*?(?:\/>|>\s*<\/whiteboard>)/g, async (m) => {
    const token = attrs(m[0]).token;
    if (!token) return "";
    const file = await media(ctx, token, "whiteboard");
    return file ? `<img src="omem-file:${file}" alt="画板" />` : "［画板，未能下载缩略图］";
  });
  // Videos and attachments: <source …/> (usually inside <figure>) and <file …/>.
  out = await replaceAsync(out, /<(source|file)\b[^>]*\btoken="[^"]+"[^>]*?(?:\/>|>\s*<\/\1>)/g, async (m) => {
    const a = attrs(m[0]);
    const size = Number(a.size ?? 0);
    const isVideo = (a.mime ?? "").startsWith("video/");
    const name = label(a.name || (isVideo ? "视频" : "附件"));
    const kind = isVideo ? "视频" : "附件";
    if (size > ctx.maxBytes) return anchor(ctx.docUrl, `${kind}：${name}（${megabytes(size)}，未下载，在飞书中查看）`);
    const file = await media(ctx, a.token, "media");
    if (!file) return `［${kind}：${name}，未能下载］`;
    return isVideo ? `<video src="omem-file:${file}" controls preload="metadata" title="${attr(name)}"></video>` : anchor(`omem-file:${file}`, `${kind}：${name}`);
  });
  out = out.replace(/<\/?figure[^>]*>/g, "");
  out = await replaceAsync(out, /<sheet\b[^>]*?(?:\/>|>\s*<\/sheet>)/g, async (m) => {
    const a = attrs(m[0]);
    const link = `${ctx.origin}/sheets/${a.token}${a["sheet-id"] ? `?sheet=${a["sheet-id"]}` : ""}`;
    try {
      const table = a["sheet-id"] ? await sheetTable(a.token, a["sheet-id"]) : "";
      if (table) {
        ctx.embeds++;
        return `\n\n${table}\n\n${anchor(link, "在飞书中打开表格")}\n\n`;
      }
    } catch (e) {
      console.warn(`[omem] 读取飞书文档内嵌表格失败 ${a.token}：${(e as Error).message}`);
    }
    return anchor(link, "电子表格");
  });
  out = out.replace(/<bitable\b[^>]*?(?:\/>|>\s*<\/bitable>)/g, (tag) => {
    const a = attrs(tag);
    return anchor(`${ctx.origin}/base/${a.token}${a["table-id"] ? `?table=${a["table-id"]}` : ""}`, "多维表格");
  });
  if (synced)
    out = await replaceAsync(out, /<synced_reference\b[^>]*?(?:\/>|>\s*<\/synced_reference>)/g, async (m) => {
      const a = attrs(m[0]);
      const token = a["src-token"];
      const block = a["src-block-id"];
      if (!token || !block) return "";
      try {
        const d = await fetchDoc(token, ["--scope", "range", "--start-block-id", block, "--end-block-id", block]);
        ctx.embeds++;
        return await localize(ctx, d.content.replace(/<\/?fragment[^>]*>/g, ""), false);
      } catch (e) {
        console.warn(`[omem] 读取飞书同步块失败 ${token}#${block}：${(e as Error).message}`);
        return anchor(`${ctx.origin}/docx/${token}`, "同步块（来自另一篇文档）");
      }
    });
  out = out.replace(/<synced-source>|<\/synced-source>/g, "");
  out = out.replace(/<cite\b[^>]*\btype="user"[^>]*>\s*<\/cite>/g, (tag) => {
    const name = attrs(tag)["user-name"];
    return name ? `@${name}` : "";
  });
  return layout(out);
}

/** A callout's Feishu background colour (light-orange, red, …) as one the page draws (web/src/styles.css). */
function calloutColor(name: string | undefined) {
  const c = /red|orange|yellow|green|blue|purple|gr[ae]y/.exec(name ?? "")?.[0];
  return c ? ` data-color="${c === "grey" ? "gray" : c}"` : "";
}

/**
 * DocxXML layout blocks → HTML. Markdown inside an HTML block is only parsed after a blank line,
 * so grids, columns and callouts get blank lines around their tags.
 */
function layout(text: string) {
  return boldAsHtml(text)
    .replace(/<grid\b[^>]*>/g, '\n\n<div class="doc-grid">\n\n')
    .replace(/<\/grid>/g, "\n\n</div>\n\n")
    .replace(/<column\b[^>]*>/g, (tag) => {
      const ratio = Number(attrs(tag)["width-ratio"]);
      return `\n\n<div class="doc-col"${ratio > 0 ? ` style="flex-grow: ${Math.round(ratio * 100)}"` : ""}>\n\n`;
    })
    .replace(/<\/column>/g, "\n\n</div>\n\n")
    .replace(/<callout\b[^>]*>/g, (tag) => `\n\n<blockquote class="doc-callout"${calloutColor(attrs(tag)["background-color"])}>\n\n${attrs(tag).emoji ? `${attrs(tag).emoji} ` : ""}`)
    .replace(/<\/callout>/g, "\n\n</blockquote>\n\n")
    .replace(/<button\b[^>]*?\bsrc="([^"]*)"[^>]*>/g, '<a href="$1">')
    .replace(/<\/button>/g, "</a>")
    .replace(/<bookmark\b[^>]*?\/?>(?:\s*<\/bookmark>)?/g, (tag) => {
      const a = attrs(tag);
      return a.href ? anchor(a.href, a.name || a.href) : "";
    })
    .replace(/<readonly-block\b[^>]*>/g, (tag) => (attrs(tag).href ? anchor(attrs(tag).href, "嵌入内容") : ""))
    .replace(/<\/readonly-block>/g, "")
    .replace(/<html5-block\b[^>]*>/g, (tag) => `［网页组件：${attrs(tag).alt || "未命名"}］`)
    .replace(/<\/html5-block>/g, "")
    .replace(/<chat_card\b[^>]*>/g, (tag) => `［群：${attrs(tag).name || "飞书群"}］`)
    .replace(/<\/chat_card>/g, "")
    .replace(/<checkbox\b[^>]*>/g, (tag) => (attrs(tag).done === "true" ? "☑ " : "☐ "))
    .replace(/<\/checkbox>/g, "")
    .replace(/<task\b[^>]*>/g, (tag) => (attrs(tag).status === "success" ? "☑ " : "☐ "))
    .replace(/<\/task>/g, "")
    // Sub-page lists: each page is a doc link, imported like any other.
    .replace(/<sub-page\b([^>]*?)\/?>(?:\s*<\/sub-page>)?/g, (_, rest: string) => `\n- <cite${rest}></cite>`)
    .replace(/<\/?sub-page-list[^>]*>/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
}

// ---- linked docs ---------------------------------------------------------------------

type Link = { url: string; title: string };

/** `<cite doc-id … file-type="wiki|docx|doc">` and plain doc links, by normalized URL. */
function docLinks(text: string, origin: string, self: string) {
  const links = new Map<string, Link>();
  for (const m of text.matchAll(/<cite\b[^>]*?>\s*<\/cite>/g)) {
    const a = attrs(m[0]);
    const type = { wiki: "wiki", docx: "docx", doc: "docs" }[a["file-type"] ?? ""];
    if (!type || !a["doc-id"]) continue;
    const url = `${origin}/${type}/${a["doc-id"]}`;
    if (url !== self && !links.has(url)) links.set(url, { url, title: a.title || "飞书文档" });
  }
  for (const m of text.matchAll(DOC_URL)) {
    try {
      const url = normalizeDocUrl(m[0]).url;
      if (url !== self && !links.has(url)) links.set(url, { url, title: "" });
    } catch {}
  }
  return links;
}

/** A wiki page's child pages that are docs (other kinds stay where they are); errors leave the page without them. */
async function childPages(app: App, url: string, origin: string, max: number, node: import("./lark-wiki.ts").WikiNode | null): Promise<Link[]> {
  try {
    const { wikiChildren, nodeUrl, isReadableNode } = await import("./lark-wiki.ts");
    if (!node?.hasChild || node.nodeType === "shortcut") return [];
    const { nodes } = await wikiChildren(app, node, max);
    return nodes.filter(isReadableNode).map((n) => ({ url: nodeUrl(origin, n), title: n.title }));
  } catch (e) {
    console.warn(`[omem] 读取飞书知识库子页面失败 ${url}：${(e as Error).message}`);
    return [];
  }
}

/** A doc already in the space, found by its link, its token or its document id. */
export function findLarkDoc(app: App, spaceId: string, url: string, includeMoved = false) {
  const { token, type } = normalizeDocUrl(url);
  return one<{ id: string; title: string; updated_at: string; meta: string }>(
    app.db,
    `select id, title, updated_at, meta from sources where (space_id = ? or id in (select source_id from source_locations where origin_space = ?)) and deleted_at is null and kind = 'doc'
       and (uri like ? or uri like ? or uri like ? or json_extract(meta, '$.token') = ? or json_extract(meta, '$.documentId') = ?) order by updated_at desc limit 1`,
    spaceId,
    includeMoved ? spaceId : "",
    `%/${type}/${token}`,
    `%/${type}/${token}?%`,
    `%/${type}/${token}#%`,
    token,
    token,
  );
}

/** Rewrite cites and doc links: local copies become `src:` links, the rest stay Feishu links. */
function rewriteLinks(text: string, origin: string, local: Map<string, { id: string; title: string }>) {
  const linkFor = (url: string, title: string) => {
    const l = local.get(url);
    return l ? anchor(`src:${l.id}`, label(title || l.title)) : anchor(url, label(title || "飞书文档"));
  };
  let out = text.replace(/<cite\b[^>]*?>\s*<\/cite>/g, (tag) => {
    const a = attrs(tag);
    const type = { wiki: "wiki", docx: "docx", doc: "docs" }[a["file-type"] ?? ""];
    if (type && a["doc-id"]) return linkFor(`${origin}/${type}/${a["doc-id"]}`, a.title ?? "");
    const kind = { sheets: "sheets", sheet: "sheets", bitable: "base", mindnote: "mindnotes", file: "file", slides: "slides" }[a["file-type"] ?? ""];
    if (kind && a["doc-id"]) return anchor(`${origin}/${kind}/${a["doc-id"]}`, label(a.title || "飞书文件"));
    return a.title ? label(a.title) : "";
  });
  // <a href="feishu doc url"> → <a href="src:id">.
  out = out.replace(/(<a\b[^>]*\bhref=")([^"]+)"/g, (whole, pre: string, href: string) => {
    try {
      const l = local.get(normalizeDocUrl(href.replace(/&amp;/g, "&")).url);
      return l ? `${pre}src:${l.id}"` : whole;
    } catch {
      return whole;
    }
  });
  // [text](feishu doc url) → [text](src:id); bare URLs → [title](src:id).
  out = out.replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (whole, text: string, href: string) => {
    try {
      const l = local.get(normalizeDocUrl(href).url);
      return l ? `[${text || l.title}](src:${l.id})` : whole;
    } catch {
      return whole;
    }
  });
  out = out.replace(new RegExp(`(?<![(\\[<"])${DOC_URL.source}`, "g"), (href) => {
    try {
      const l = local.get(normalizeDocUrl(href).url);
      return l ? `[${label(l.title)}](src:${l.id})` : href;
    } catch {
      return href;
    }
  });
  return out;
}

// ---- import ----------------------------------------------------------------------------

type ImportOpts = {
  /** How many levels of linked docs to import (default `lark.capture.docLinkDepth`; 0 = none). */
  depth?: number;
  /** Docs being imported further up this chain (a link back to one of them is not followed). */
  chain?: Set<string>;
  /** Unreadable docs first seen in the owner's import chain, for one summary. */
  unreadable?: Missing[];
  /** A linked doc read within this many ms is not read again. */
  freshMs?: number;
  /** Automatic collection may follow a previously moved original. */
  archive?: boolean;
  /** Re-process even when the revision did not change (e.g. to fetch media for old copies). */
  force?: boolean;
  /** A wiki page's child nodes count as its links (default); a crawl queues them itself. */
  wikiChildren?: boolean;
  /** Automatic capture: linked documents the person left out (lark-doc-filter.ts) are not followed. */
  skip?: (url: string) => Promise<string | null>;
  /** Docs this whole import may still read (`docMaxPerImport`), shared down the chain. */
  budget?: { left: number };
};

async function readWikiMetadata(app: App, url: string, previous: Partial<LarkDocMeta> = {}) {
  const empty = { wikiSpaceName: undefined, wikiParentTitle: undefined, wikiPath: undefined, wikiMetadataCheckedAt: new Date().toISOString(), wikiMetadataError: undefined };
  try {
    const wiki = await import("./lark-wiki.ts");
    const location = await wiki.wikiLocation(app, url);
    const node = location.node;
    // The node and every ancestor read on the way go into the tree (sources/catalog.ts).
    if (node) wiki.recordWikiNodes(app, [node, ...(location.ancestors ?? [])], { spaceName: location.spaceName, error: location.errors.find((e) => /上级|层级|权限|permission/i.test(e)) ?? null });
    return { node, meta: { ...empty, wikiSpaceId: node?.spaceId || undefined, wikiNodeToken: node?.nodeToken || undefined, wikiParentNodeToken: node?.parentNodeToken || undefined,
      wikiSpaceName: location.spaceName, wikiParentTitle: location.parentTitle, wikiPath: location.path, wikiMetadataError: location.errors.join("；") || undefined } };
  } catch (e) {
    const error = (e as Error).message;
    console.warn(`[omem] 读取飞书知识库目录失败 ${url}：${error}`);
    return { node: null, meta: { ...empty, wikiSpaceId: previous.wikiSpaceId, wikiNodeToken: previous.wikiNodeToken, wikiParentNodeToken: previous.wikiParentNodeToken, wikiMetadataError: error } };
  }
}

/** The omem copy of a knowledge-base node (a /wiki/ copy is preferred over a /docx/ one of the same doc). */
function linkWikiSource(app: App, token: string, id: string) {
  if (!token) return;
  run(app.db, `update wiki_nodes set source_id = ? where token = ? and (source_id is null or source_id = ? or not exists (select 1 from sources where id = wiki_nodes.source_id and deleted_at is null)
    or (select uri from sources where id = ?) like '%/wiki/%')`, id, token, id, id);
}

/** Refresh directory names only: never download media, follow linked documents or rewrite evidence. */
export async function refreshLarkWikiLocation(app: App, id: string) {
  const row = one<{ uri: string; meta: string }>(app.db, "select uri,meta from sources where id=? and kind='doc' and deleted_at is null", id);
  if (!row) throw new Error("文档不存在");
  const previous = json<Partial<LarkDocMeta>>(row.meta, {});
  const { url } = normalizeDocUrl(previous.url ?? row.uri);
  const { meta, node } = await readWikiMetadata(app, url, previous);
  const current = one<{ meta: string }>(app.db, "select meta from sources where id=? and uri=? and deleted_at is null", id, row.uri);
  if (!current) throw new Error("文档已变化，请重新读取目录");
  run(app.db, "update sources set meta=? where id=?", JSON.stringify({ ...json(current.meta, {}), ...meta }), id);
  // Its place in the knowledge base is in meta, written without an event: the trees take it (sources/catalog.ts).
  catalogSourceChanged(app, id);
  if (node) linkWikiSource(app, node.nodeToken, id);
  if (meta.wikiMetadataError) throw new Error(meta.wikiMetadataError);
  return meta;
}

export async function importLarkDocument(app: App, spaceId: string, input: string, opts: ImportOpts = {}): Promise<LarkDocResult> {
  const cfg = app.config.lark.capture;
  const given = opts.depth ?? cfg.docLinkDepth;
  const { url, origin, token, type } = normalizeDocUrl(input);
  const chain = new Set(opts.chain ?? []).add(url);
  const unreadable = opts.unreadable ?? [];
  const budget = opts.budget ?? { left: cfg.docMaxPerImport };
  let existing = findLarkDoc(app, spaceId, url, !!opts.archive);
  let prev = json<Partial<LarkDocMeta>>(existing?.meta, {});
  const doc = await fetchDoc(url);
  const { node: wiki, meta: wikiMeta } = await readWikiMetadata(app, url, prev);
  // One copy per document (sources/duplicates.ts): a knowledge-base page is kept under its /wiki/ link,
  // whichever link came first — a docx link finds the wiki copy, a wiki link finds an older docx copy.
  const wikiUrl = wiki?.nodeToken && wiki.nodeType !== "shortcut" ? `${origin}/wiki/${wiki.nodeToken}` : null;
  // A knowledge-base document lives where its knowledge base (or its directory) is filed, whichever
  // space asked for it — a link followed from a document of another space, a link in a chat
  // (sources/kb-home.ts). A copy the owner moved by hand stays where they put it.
  const asked = spaceId;
  const home = kbHomeFor(app, wikiMeta, spaceId, larkActing()?.userId);
  let redirected: KbHome | null = null;
  if (home && home.space !== spaceId) {
    const here = existing ?? (wikiUrl ? findLarkDoc(app, spaceId, wikiUrl, !!opts.archive) : undefined);
    const hereSpace = here ? one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", here.id)?.space_id : null;
    if (!(here && hereSpace !== home.space && pinned(sourceRoute(app, here.id)))) {
      const there = hereSpace === home.space ? here
        : findLarkDoc(app, home.space, url) ?? (wikiUrl ? findLarkDoc(app, home.space, wikiUrl) : undefined) ?? (doc.documentId ? findLarkDoc(app, home.space, `${origin}/docx/${doc.documentId}`) : undefined);
      // No copy at home yet: the one here moves there (a copy at home takes over; the stray one is merged by the nightly pass).
      if (!there && here) moveSource(app, here.id, home.space, home.why, "binding");
      existing = there ?? here;
      prev = json<Partial<LarkDocMeta>>(existing?.meta, {});
      spaceId = home.space;
      redirected = home;
    }
  }
  if (!existing && wikiUrl) {
    existing = findLarkDoc(app, spaceId, wikiUrl, !!opts.archive) ?? (doc.documentId ? findLarkDoc(app, spaceId, `${origin}/docx/${doc.documentId}`, !!opts.archive) : undefined);
    prev = json<Partial<LarkDocMeta>>(existing?.meta, {});
  }
  // Reached by several routes (given directly and as someone's link): the deepest reach wins.
  const depth = Math.max(given, prev.depth ?? -1);
  let uri = existing ? (one<{ uri: string }>(app.db, "select uri from sources where id = ?", existing.id)?.uri ?? url) : (wikiUrl ?? url);
  if (existing && wikiUrl && uri.includes("/docx/") && !one(app.db, "select 1 from sources where space_id = (select space_id from sources where id = ?) and uri = ?", existing.id, wikiUrl)) {
    run(app.db, "update sources set uri = ? where id = ?", wikiUrl, existing.id);
    uri = wikiUrl;
  }
  const fetchedAt = new Date().toISOString();
  // Refresh routing metadata even when the document body has not changed.
  const deeper = given > (prev.depth ?? -1);
  if (existing && !opts.force && !deeper && prev.revision && prev.revision === doc.revision && prev.media && !Object.keys(prev.missing ?? {}).length) {
    const meta = { ...prev, ...wikiMeta, fetchedAt, depth, ...(uri === wikiUrl ? { url: wikiUrl } : {}) };
    if (opts.archive) upsertSource(app, { archive: true, spaceId, kind: "doc", uri, title: existing.title, text: sourceText(app, existing.id), meta });
    run(app.db, "update sources set meta = ? where id = ?", JSON.stringify(meta), existing.id);
    // The address and the knowledge-base place may have changed without an event: the trees take them.
    catalogSourceChanged(app, existing.id);
    if (wiki) linkWikiSource(app, wiki.nodeToken, existing.id);
    if (redirected) noteKbRoute(app, existing.id, asked, uri, redirected);
    return { id: existing.id, status: "unchanged", related: [], missing: [] };
  }

  const ctx: Ctx = { app, origin, docUrl: url, media: { ...(prev.media ?? {}) }, used: new Set(), maxBytes: cfg.docMediaMaxMB * 1024 * 1024, tried: new Set(), embeds: 0, cost: newMediaCost() };
  const localizing = Date.now();
  let text = await localize(ctx, doc.content);
  noteMediaCost(`${doc.title || "（无标题）"}（${url}）`, Date.now() - localizing, ctx.cost!);

  const related: string[] = [];
  const missing: LarkDocResult["missing"] = [];
  const nestedMissing: LarkDocResult["missing"] = [];
  const local = new Map<string, { id: string; title: string }>();
  const links = docLinks(text, origin, url);
  // Child pages of a wiki page, as links of the same level; those the text does not link get a list at the end.
  const children = type === "wiki" && depth > 0 && opts.wikiChildren !== false && cfg.docWikiChildren > 0 ? await childPages(app, url, origin, cfg.docWikiChildren, wiki) : [];
  const listed = children.filter((c) => !links.has(c.url));
  if (listed.length) text += `\n\n---\n\n**知识库子页面**\n\n${listed.map((c) => `- [${label(c.title) || "子页面"}](${c.url})`).join("\n")}\n`;
  for (const c of listed) links.set(c.url, c);
  let followed = 0;
  const childUrls = new Set(children.map((c) => c.url));
  for (const link of links.values()) {
    // A linked document may live in its knowledge base's space: found through where it was asked for.
    const have = findLarkDoc(app, spaceId, link.url, true);
    const fresh = have && Date.now() - Date.parse(have.updated_at) < (opts.freshMs ?? 86400_000);
    if (have && (fresh || depth <= 0)) {
      local.set(link.url, { id: have.id, title: have.title });
      continue;
    }
    // A link back up the chain is filled in once that doc is saved (see below).
    if (depth <= 0 || chain.has(link.url) || budget.left <= 0) continue;
    // Children have their own cap (docWikiChildren, applied when listing them); links share docMaxLinked.
    if (!childUrls.has(link.url) && followed++ >= cfg.docMaxLinked) continue;
    if (opts.skip && (await opts.skip(link.url).catch(() => null))) continue;
    budget.left--;
    try {
      const r = await importLarkDocument(app, spaceId, link.url, { depth: depth - 1, chain, unreadable, budget, archive: opts.archive, skip: opts.skip });
      const row = one<{ title: string }>(app.db, "select title from sources where id = ?", r.id);
      local.set(link.url, { id: r.id, title: row?.title ?? link.title });
      if (r.status !== "unchanged") related.push(r.id);
      related.push(...r.related);
      nestedMissing.push(...r.missing);
    } catch (e) {
      if (have) local.set(link.url, { id: have.id, title: have.title });
      else missing.push({ url: link.url, title: link.title, error: (e as Error).message.slice(0, 200) });
    }
  }
  text = rewriteLinks(text, origin, local);

  const keptMedia = Object.fromEntries(Object.entries(ctx.media).filter(([t]) => ctx.used.has(t)));
  const acting = larkActing();
  const meta: LarkDocMeta = {
    ...wikiMeta,
    url: uri === wikiUrl ? wikiUrl : url,
    ...(prev.parentUrl || opts.chain?.size ? { parentUrl: prev.parentUrl ?? [...opts.chain!].at(-1) } : {}),
    via: "lark-cli",
    fetchedAt,
    depth,
    changedAt: prev.revision && prev.revision === doc.revision ? (prev.changedAt ?? fetchedAt) : fetchedAt,
    ...(prev.modifiedAt ? { modifiedAt: prev.modifiedAt } : {}),
    ...(prev.checkedAt ? { checkedAt: prev.checkedAt } : {}),
    revision: doc.revision,
    documentId: doc.documentId || undefined,
    token,
    media: keptMedia,
    // Who read it, and whether parts of other files are in it as that person saw them: then it is that
    // person's copy (sources/store.ts originKeyOf), never handed to someone else as theirs.
    capturedBy: acting?.userId ?? "owner",
    ...(acting?.ruleId ? { ruleCapture: true } : {}),
    ...(ctx.embeds ? { perReader: true } : {}),
    ...(missing.length ? { missing: Object.fromEntries(missing.map((m) => [m.url, { title: m.title, error: m.error }])) } : {}),
  };
  // Someone else's capture of a document already kept in a shared space they read: one copy, and a note
  // that they can see it (docs/v2/multi-user.md, “采集前先查”). The same revision reads the same for everyone.
  if (acting && doc.documentId && !one(app.db, "select 1 from sources where space_id = ? and uri = ?", spaceId, uri)) {
    const readable = accessibleSpaces(app, acting.userId) ?? [];
    // A copy carrying other files as its reader saw them (perReader) has its own key: not reused here.
    const copy = all<{ id: string; space_id: string }>(app.db, "select id, space_id from sources where origin_key = ? and deleted_at is null", `lark:doc:${doc.documentId}`).find((c) => c.space_id !== spaceId && readable.includes(c.space_id) && !c.space_id.startsWith("personal"));
    if (copy) {
      run(app.db, "insert into source_viewers(source_id,user_id,evidence,at) values(?,?,?,?) on conflict(source_id,user_id) do update set at = excluded.at", copy.id, acting.userId, "doc-import", now());
      return { id: copy.id, status: "unchanged" as const, related: [...new Set(related)], missing: [] };
    }
  }
  const r = upsertSource(app, { archive: opts.archive, spaceId, kind: "doc", uri, title: doc.title, text, meta });
  if (r.status === "unchanged") {
    run(app.db, "update sources set meta = ? where id = ?", JSON.stringify(meta), r.id);
    catalogSourceChanged(app, r.id);
  }
  if (wiki) linkWikiSource(app, wiki.nodeToken, r.id);
  if (redirected) noteKbRoute(app, r.id, asked, uri, redirected);
  if (missing.length && !acting?.ruleId) {
    const fresh = recordMissing(app, acting?.userId ?? OWNER, spaceId, r.id, doc.title, missing);
    if (!acting) unreadable.push(...fresh);
  }
  // Linked docs that link back were saved before this one existed.
  if (r.status === "created") for (const id of related) relinkParent(app, id, url, r.id, doc.title);
  if (!opts.unreadable && unreadable.length) tellUnreadable(app, `《${doc.title}》`, url, unreadable);
  const every = [...missing, ...nestedMissing].filter((m, i, list) => list.findIndex((x) => x.url === m.url) === i);
  return { ...r, related: [...new Set(related)], missing: every };
}

// ---- docs that could not be read --------------------------------------------------------

type Missing = {
  url: string;
  title: string;
  error: string;
  spaceId: string;
  parents: string[];
  parentTitle?: string;
  since: string;
  tries: number;
  lastTry: number;
  /** No more automatic retries, or a legacy entry with no provable reader. */
  gaveUp?: "tries" | "owner" | "gone" | "reader";
};

/**
 * Failures that retrying cannot fix: the doc was deleted or does not exist, or the link is not a docx
 * (a sheet or bitable inside the wiki, an old-style /docs/ link lark-cli cannot read). Codes from lark-cli.
 */
export function isPermanent(error: string) {
  return /\b338000[23]\b|deleted|not found|Unsupported document type|unsupported --doc input/i.test(error);
}

function missingList(app: App, key: string): Missing[] {
  return json(one<{ value: string }>(app.db, "select value from kv where key = ?", key)?.value, []);
}
function saveMissing(app: App, key: string, list: Missing[]) {
  if (!list.length) run(app.db, "delete from kv where key = ?", key);
  else run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", key, JSON.stringify(list));
}

/** Move old entries out of the shared queue before any retries. An ambiguous entry stays on file. */
export function migrateMissingDocReaders(app: App) {
  if (!one(app.db, "select 1 from kv where key = ?", LEGACY_MISSING_KEY)) return;
  withinTx(app.db, () => {
    const groups = new Map<string, Missing[]>();
    const parent = (id: string) => one<{ reader: string | null; fetchedAt: string | null }>(app.db,
      "select json_extract(meta, '$.capturedBy') reader, json_extract(meta, '$.fetchedAt') fetchedAt from sources where id = ? and deleted_at is null", id);
    for (const m of missingList(app, LEGACY_MISSING_KEY)) {
      const first = m.parents[0] ? parent(m.parents[0]) : undefined;
      // A later fetch can replace capturedBy, so it cannot identify the reader who first queued the link.
      const reader = first?.reader && (!first.fetchedAt || first.fetchedAt <= m.since)
        && m.parents.slice(1).every((id) => parent(id)?.reader === first.reader) ? first.reader : null;
      const key = reader ? MISSING_PREFIX + reader : UNATTRIBUTED_MISSING_KEY;
      const list = groups.get(key) ?? missingList(app, key);
      const existing = list.find((d) => d.spaceId === m.spaceId && d.url === m.url);
      if (existing) existing.parents = [...new Set([...existing.parents, ...m.parents])];
      else list.push(reader ? m : { ...m, gaveUp: m.gaveUp ?? "reader" });
      groups.set(key, list);
    }
    for (const [key, list] of groups) saveMissing(app, key, list);
    run(app.db, "delete from kv where key = ?", LEGACY_MISSING_KEY);
  });
}

function missingQueues(app: App) {
  migrateMissingDocReaders(app);
  return all<{ key: string; value: string }>(app.db, "select key,value from kv where key glob ? or key = ?", MISSING_PREFIX + "*", UNATTRIBUTED_MISSING_KEY);
}

export function missingDocs(app: App, opts: { all?: boolean } = {}) {
  return missingQueues(app).flatMap((q) => json<Missing[]>(q.value, [])).filter((m) => opts.all || !m.gaveUp);
}

/** Stop retrying some (or all) unreadable docs; they stay Feishu links and are not reported again. */
export function ignoreMissingDocs(app: App, urls: string[] | "all") {
  return withinTx(app.db, () => {
    let n = 0;
    for (const q of missingQueues(app)) {
      const list = json<Missing[]>(q.value, []);
      const matches = list.filter((m) => !m.gaveUp && (urls === "all" || urls.includes(m.url)));
      if (!matches.length) continue;
      for (const m of matches) m.gaveUp = "owner";
      saveMissing(app, q.key, list);
      n += matches.length;
    }
    return n;
  });
}

/** Remember unreadable linked docs; returns the ones not known before (only those are reported). */
function recordMissing(app: App, reader: string, spaceId: string, parentId: string, parentTitle: string, found: LarkDocResult["missing"]) {
  return withinTx(app.db, () => {
    migrateMissingDocReaders(app);
    const key = MISSING_PREFIX + reader;
    const list = missingList(app, key);
    const fresh: Missing[] = [];
    for (const f of found) {
      const m = list.find((x) => x.url === f.url && x.spaceId === spaceId);
      if (m) {
        if (!m.parents.includes(parentId)) m.parents.push(parentId);
        m.error = f.error;
        continue;
      }
      const gone = isPermanent(f.error);
      const added: Missing = { ...f, spaceId, parents: [parentId], parentTitle, since: now(), tries: 0, lastTry: Date.now(), ...(gone ? { gaveUp: "gone" as const } : {}) };
      list.push(added);
      if (!gone) fresh.push(added);
    }
    saveMissing(app, key, list);
    return fresh;
  });
}

function retryNote(app: App) {
  const { docRetryHours, docRetryMax } = app.config.lark.capture;
  return docRetryMax > 0
    ? `omem 会每 ${docRetryHours} 小时重试，最多 ${docRetryMax} 次。`
    : "自动重试已关闭。";
}

/** Why a doc could not be read, in a few words: the same long lark-cli error repeated per doc said nothing more. */
export function unreadableReason(error: string) {
  if (/3380004|no permission|lacks view|forbidden|permission denied|没有权限|无权限/i.test(error)) return "没有权限";
  if (/not ?found|deleted|已删除|不存在/i.test(error)) return "文档不存在或已删除";
  if (/network|transport|timeout|ECONN|EOF|调用失败|登录|token_missing|authorization/i.test(error)) return "读取失败（网络或 lark-cli 登录），会再试";
  return truncate(error.replace(/^飞书 CLI：/, ""), 60);
}

const DENIED = "没有权限";

/**
 * Linked docs that could not be read. What happened to each document is a record on the web only:
 * there is nothing for the owner to do about a network failure, a lost login has its own reminder,
 * and both are retried. Docs he has no permission for are the one kind he can act on (ask for access
 * in Feishu): those are told, all of a day's in one notification (tellDenied).
 */
function tellUnreadable(app: App, title: string, url: string | null, docs: Missing[]) {
  const shown = docs.slice(0, 30);
  // Grouped by reason, each doc one short line: a link and where it was linked from.
  const groups = new Map<string, Missing[]>();
  for (const f of shown) {
    const why = unreadableReason(f.error);
    groups.set(why, [...(groups.get(why) ?? []), f]);
  }
  const line = (f: Missing) => `- ${docLine(f, title)}`;
  const body = [...groups].map(([why, list]) => `${groups.size > 1 ? `**${why}**（${list.length} 篇）：` : `${why}：`}\n${list.map(line).join("\n")}`).join("\n\n");
  const apply = groups.has(DENIED) ? "如需阅读，可打开对应的飞书链接申请权限。" : "";
  notify(app, {
    title: `${title}：链接的飞书文档中有 ${docs.length} 篇读不到`,
    body: `${body}${docs.length > shown.length ? `\n- ……另有 ${docs.length - shown.length} 篇` : ""}\n\n${apply}${retryNote(app)}`,
    link: url,
    urgency: "silent",
  });
  const denied = docs.filter((f) => unreadableReason(f.error) === DENIED);
  if (denied.length) tellDenied(app, denied);
}

const docLine = (f: Missing, under = "") => `[${(f.title || "无标题").replace(/[[\]]/g, "")}](${f.url})${f.parentTitle && !under.includes(f.parentTitle) ? `（在《${f.parentTitle}》里）` : ""}`;

const DENIED_CAUSE = "lark-docs:no-permission";
/** The day's list names this many; the rest are a count. */
const DENIED_LISTED = 20;

/**
 * Docs the owner has no permission to read, once a day: the first of the day waits for the next set
 * time of day (`later`), and more found within 24 hours become the newer state of that same
 * notification (notifyRecurring) with the whole list so far, instead of one message per parent document.
 */
function tellDenied(app: App, fresh: Missing[]) {
  const since = recurringOf(app, DENIED_CAUSE, OWNER, 24)?.since ?? fresh.map((f) => f.since).sort()[0];
  // Everything still unread since the day's first: read from the queue, so one that was read meanwhile drops out.
  const waiting = missingList(app, MISSING_PREFIX + OWNER).filter((m) => !m.gaveUp && m.since >= since && unreadableReason(m.error) === DENIED);
  const list = [...waiting, ...fresh.filter((f) => !waiting.some((w) => w.url === f.url && w.spaceId === f.spaceId))];
  const { docRetryHours, docRetryMax } = app.config.lark.capture;
  const text = {
    title: `有 ${list.length} 篇链接的飞书文档没有权限读`,
    body: [
      `想读的打开链接申请权限${docRetryMax > 0 ? `，申请下来后 omem 会自己读进来（每 ${docRetryHours} 小时重试，最多 ${docRetryMax} 次）` : "，申请下来后让助手再读一次那篇文档（自动重试已关闭）"}；不需要的不用管。`,
      "",
      ...list.slice(0, DENIED_LISTED).map((f) => `- ${docLine(f)}`),
      ...(list.length > DENIED_LISTED ? [`- ……另有 ${list.length - DENIED_LISTED} 篇`] : []),
    ].join("\n"),
  };
  notifyRecurring(app, DENIED_CAUSE, { ...text, urgency: "later", since }, { hours: 24, again: () => text });
}

function canReadAs(app: App, reader: string, spaceId: string) {
  if (reader === OWNER) return true;
  if (!activeUser(findUser(app, reader)) || accessibleSpaces(app, reader)?.includes(spaceId) === false) return false;
  const connection = findConnection(app, reader, "lark");
  return connection?.status === "active" && usableFeatures(app, connection).includes("docs");
}

function readAs<T>(app: App, reader: string, read: () => Promise<T>) {
  // Leave background owner reads outside a user run so the login reminder keeps its normal cadence.
  return reader === OWNER && !larkActing() ? read() : asLarkUser(app, reader, read);
}

export function withLarkDocReader<T>(app: App, spaceId: string, meta: Pick<LarkDocMeta, "capturedBy" | "ruleCapture">, read: () => Promise<T>) {
  if (meta.ruleCapture) return null;
  const reader = meta.capturedBy ?? OWNER;
  if (canReadAs(app, reader, spaceId)) return readAs(app, reader, read);
  return null;
}

/**
 * Try the linked docs that could not be read before (every `docRetryHours`, at most `docRetryMax`
 * times; then they are given up quietly). A doc that can be read now is imported (and returned for
 * understanding); in each parent only the Feishu link is replaced by the local one, without marking
 * the parent for understanding again.
 */
export async function retryMissingDocs(app: App, opts: { force?: boolean } = {}) {
  const { docRetryHours, docRetryMax, docLinkDepth } = app.config.lark.capture;
  const imported: { spaceId: string; id: string }[] = [];
  let tried = 0;
  const due = (m: Missing) => m.gaveUp !== "owner" && (opts.force
    || (!m.gaveUp && !isPermanent(m.error) && m.tries < docRetryMax && Date.now() - (m.lastTry ?? 0) >= docRetryHours * 3600_000));
  for (const q of missingQueues(app)) {
    if (q.key === UNATTRIBUTED_MISSING_KEY) continue;
    const reader = q.key.slice(MISSING_PREFIX.length);
    for (const m of json<Missing[]>(q.value, [])) {
      if (!due(m) || !canReadAs(app, reader, m.spaceId)) continue;
      const matches = (d: Missing) => d.spaceId === m.spaceId && d.url === m.url;
      // Claim before calling Feishu. Reload before saving to keep links added by concurrent imports.
      const claimedAt = withinTx(app.db, () => {
        const list = missingList(app, q.key);
        const current = list.find(matches);
        if (!current || current.lastTry !== m.lastTry || !due(current)) return null;
        current.lastTry = Math.max(Date.now(), (current.lastTry ?? 0) + 1);
        saveMissing(app, q.key, list);
        return current.lastTry;
      });
      if (claimedAt === null) continue;
      tried++;
      let error: string | undefined;
      try {
        const r = await readAs(app, reader, () => importLarkDocument(app, m.spaceId, m.url, { depth: Math.max(0, docLinkDepth - 1), force: true, unreadable: [] }));
        const current = missingList(app, q.key).find(matches);
        const row = one<{ title: string }>(app.db, "select title from sources where id = ?", r.id);
        if (current?.gaveUp !== "owner") {
          for (const parent of current?.parents ?? []) {
            const p = one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", parent);
            if (p && (reader === OWNER || accessibleSpaces(app, reader)?.includes(p.space_id) !== false)) relinkParent(app, parent, m.url, r.id, row?.title ?? m.title);
          }
        }
        imported.push({ spaceId: m.spaceId, id: r.id });
      } catch (e) {
        error = (e as Error).message.slice(0, 200);
      }
      withinTx(app.db, () => {
        const list = missingList(app, q.key);
        const index = list.findIndex(matches);
        const current = list[index];
        if (!current || current.lastTry !== claimedAt || current.gaveUp === "owner") return;
        if (error === undefined) list.splice(index, 1);
        else {
          current.error = error;
          current.tries++;
          current.gaveUp = isPermanent(error) ? "gone" : current.tries >= docRetryMax ? "tries" : undefined;
        }
        saveMissing(app, q.key, list);
      });
    }
  }
  return { tried, imported };
}

export function relinkParent(app: App, parentId: string, url: string, id: string, title: string) {
  const p = one<{ space_id: string; uri: string; title: string; kind: string; text: string; meta: string; deleted_at: string | null }>(
    app.db,
    "select space_id, uri, title, kind, text, meta, deleted_at from sources where id = ?",
    parentId,
  );
  if (!p || p.deleted_at) return;
  const esc = url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const text = p.text
    .replace(new RegExp(`\\[([^\\]]*)\\]\\(${esc}[^)\\s]*\\)`, "g"), (_, t: string) => `[${t || label(title)}](src:${id})`)
    .replace(new RegExp(`(?<![(\\[<"])${esc}[^\\s)"'<>\\]]*`, "g"), () => `[${label(title)}](src:${id})`);
  const linked = text.replace(new RegExp(`href="${esc}[^"]*"`, "g"), `href="src:${id}"`);
  if (linked === p.text) return;
  const meta = json<LarkDocMeta>(p.meta, {} as LarkDocMeta);
  if (meta.missing) delete meta.missing[url];
  upsertSource(app, { spaceId: p.space_id, kind: p.kind as "doc", uri: p.uri, title: p.title, text: linked, meta });
}

// ---- reading all docs again -------------------------------------------------------------

/** Docs captured before omem followed links were all given to it directly. */
const LINKS_FOLLOWED_SINCE = "2026-10-18T12:00:00Z";

/**
 * How many levels a doc follows when read again: what it was imported with. Docs from before that was
 * recorded: given directly if captured before links were followed at all, else reached as a link (0).
 */
function storedDepth(app: App, id: string) {
  const r = one<{ meta: string; captured_at: string }>(app.db, "select meta, captured_at from sources where id = ?", id);
  const d = json<Partial<LarkDocMeta>>(r?.meta, {}).depth;
  if (typeof d === "number") return d;
  return r && r.captured_at < LINKS_FOLLOWED_SINCE ? app.config.lark.capture.docLinkDepth : 0;
}

const REFRESH_KEY = "lark_docs_refresh";

/** A refresh in progress, kept in the database so a restart picks it up where it stopped. */
type RefreshState = {
  metadataOnly?: boolean;
  startedAt: string;
  space?: string;
  total: number;
  /** Source ids still to read, in order. */
  todo: string[];
  done: number;
  failed: number;
  skipped: number;
  /** Space → ids that need understanding. */
  changed: Record<string, string[]>;
  errors: string[];
  unreadable: Missing[];
};

function refreshState(app: App): RefreshState | null {
  return json(one<{ value: string }>(app.db, "select value from kv where key = ?", REFRESH_KEY)?.value, null);
}
function saveRefresh(app: App, s: RefreshState | null) {
  if (!s) run(app.db, "delete from kv where key = ?", REFRESH_KEY);
  else run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", REFRESH_KEY, JSON.stringify(s));
}

/**
 * Docs whose place in a knowledge base was never read, or was read before the tree kept nodes
 * (`wiki_nodes.checked_at` null: only what the old meta had, without the ancestors).
 */
export const UNCHECKED_SQL = `(json_extract(meta, '$.wikiMetadataCheckedAt') is null or (coalesce(json_extract(meta, '$.wikiNodeToken'), '') != ''
  and not exists (select 1 from wiki_nodes n where n.token = json_extract(sources.meta, '$.wikiNodeToken') and n.checked_at is not null)))`;

export function startRefresh(app: App, opts: { space?: string; limit?: number; metadataOnly?: boolean; ids?: string[]; unchecked?: boolean } = {}): RefreshState {
  const rows = all<{ id: string }>(
    app.db,
    `select id from sources where kind = 'doc' and deleted_at is null and json_extract(meta, '$.via') = 'lark-cli'
       ${opts.space ? "and space_id = ?" : ""} ${opts.ids?.length ? `and id in (${opts.ids.map(() => "?").join(",")})` : ""} ${opts.unchecked ? `and ${UNCHECKED_SQL}` : ""} order by updated_at desc limit ?`,
    ...(opts.space ? [opts.space] : []),
    ...(opts.ids?.length ? opts.ids : []),
    opts.limit ?? 100_000,
  );
  if (opts.metadataOnly) clearWikiLocationCache(app);
  const s: RefreshState = { metadataOnly: opts.metadataOnly, startedAt: new Date().toISOString(), space: opts.space, total: rows.length, todo: rows.map((r) => r.id), done: 0, failed: 0, skipped: 0, changed: {}, errors: [], unreadable: [] };
  saveRefresh(app, s);
  return s;
}

/**
 * Read the docs of a refresh one by one (old copies have Feishu image links; this makes them local).
 * Progress is saved after every doc. A doc already read during this refresh — imported as a link of an
 * earlier one — is skipped. What needs understanding: docs whose content changed in Feishu and newly
 * linked docs, not docs that only changed because their media became local.
 */
export async function continueRefresh(app: App, opts: { log?: (s: string) => void; stop?: () => boolean } = {}) {
  const s = refreshState(app);
  if (!s) return null;
  while (s.todo.length) {
    if (opts.stop?.()) return s;
    const id = s.todo[0];
    const row = one<{ space_id: string; uri: string; meta: string; deleted_at: string | null }>(app.db, "select space_id, uri, meta, deleted_at from sources where id = ?", id);
    const meta = json<Partial<LarkDocMeta>>(row?.meta, {});
    const reader = meta.capturedBy ?? OWNER;
    if (!row || row.deleted_at || !canReadAs(app, reader, row.space_id)
      || ((s.metadataOnly ? meta.wikiMetadataCheckedAt : meta.fetchedAt) ?? "") >= s.startedAt) s.skipped++;
    else {
      try {
        if (s.metadataOnly) await readAs(app, reader, () => refreshLarkWikiLocation(app, id));
        else {
          const r = await readAs(app, reader, () => importLarkDocument(app, row.space_id, meta.url ?? row.uri,
            { force: true, unreadable: s.unreadable, depth: storedDepth(app, id) }));
          const after = json<Partial<LarkDocMeta>>(one<{ meta: string }>(app.db, "select meta from sources where id = ?", r.id)?.meta, {}).revision;
          const ids = new Set(s.changed[row.space_id] ?? []);
          if (r.status !== "unchanged" && meta.revision && meta.revision !== after) ids.add(r.id);
          for (const x of r.related) ids.add(x);
          s.changed[row.space_id] = [...ids];
        }
        s.done++;
      } catch (e) {
        s.failed++;
        if (s.errors.length < 50) s.errors.push(`${row.uri}：${(e as Error).message}`);
        opts.log?.(`读取失败 ${row.uri}：${(e as Error).message}`);
      }
    }
    s.todo.shift();
    saveRefresh(app, s);
    opts.log?.(`${s.total - s.todo.length}/${s.total}`);
  }
  saveRefresh(app, null);
  return s;
}

/** Synchronous form for the CLI: start and read everything. */
export async function refreshLarkDocs(app: App, opts: { space?: string; limit?: number; log?: (s: string) => void } = {}) {
  startRefresh(app, opts);
  const s = (await continueRefresh(app, { log: opts.log }))!;
  if (s.unreadable.length) tellUnreadable(app, "重新读取飞书文档", null, s.unreadable);
  return { total: s.total, done: s.done, failed: s.failed, skipped: s.skipped, changed: Object.entries(s.changed).filter(([, ids]) => ids.length).map(([spaceId, ids]) => ({ spaceId, ids })) };
}

let refreshing: Promise<unknown> | null = null;
let stopRequested = false;

/**
 * Run (or resume) a refresh without waiting; the owner gets one notification when it is done,
 * including the linked docs that could not be read. `stop` cancels it after the current doc.
 */
export function refreshInBackground(app: App, opts: { space?: string; limit?: number; stop?: boolean; resume?: boolean; metadataOnly?: boolean; ids?: string[]; unchecked?: boolean } = {}) {
  if (opts.stop) {
    stopRequested = !!refreshing;
    if (!refreshing) saveRefresh(app, null);
    return { stopping: stopRequested };
  }
  if (refreshing) return { started: false, reason: "上一次刷新还没结束", progress: refreshProgress(app) };
  if (!opts.resume || !refreshState(app)) startRefresh(app, opts);
  stopRequested = false;
  refreshing = continueRefresh(app, { stop: () => stopRequested })
    .then(async (s) => {
      if (!s) return;
      if (stopRequested) return saveRefresh(app, null);
      const { scheduleIngest } = await import("../agents/jobs.ts");
      const changed = Object.entries(s.changed).filter(([, ids]) => ids.length);
      for (const [spaceId, ids] of changed) scheduleIngest(app, spaceId, ids, "飞书文档有新内容或新链接的文档");
      lastResult = { ...s, todo: [], finishedAt: new Date().toISOString() };
      const n = changed.reduce((k, [, ids]) => k + ids.length, 0);
      notify(app, { title: `${s.metadataOnly ? "飞书目录更新" : "飞书文档重新读取"}完成：${s.done}/${s.total}`, body: s.metadataOnly ? `已更新 ${s.done} 篇目录，${s.failed} 篇未能完整读取。正文和附件保持不变，可重新预览归档。` : `${s.failed ? `${s.failed} 篇读取失败。` : ""}${s.skipped ? `${s.skipped} 篇在本次已作为链接读过，跳过。` : ""}有新内容或新导入的 ${n} 篇已交给整理。`, urgency: "later" });
      if (s.unreadable.length) tellUnreadable(app, "重新读取飞书文档", null, s.unreadable);
    })
    .catch((e) => console.warn("[omem] 刷新飞书文档失败：", (e as Error).message))
    .finally(() => (refreshing = null));
  return { started: true, progress: refreshProgress(app) };
}

let lastResult: (RefreshState & { finishedAt: string }) | null = null;

export function refreshProgress(app: App) {
  const s = refreshState(app);
  if (s) return { metadataOnly: s.metadataOnly, space: s.space, running: !!refreshing, startedAt: s.startedAt, at: `${s.total - s.todo.length}/${s.total}`, done: s.done, failed: s.failed, skipped: s.skipped, errors: s.errors.slice(-10) };
  return lastResult ? { metadataOnly: lastResult.metadataOnly, space: lastResult.space, running: false, startedAt: lastResult.startedAt, finishedAt: lastResult.finishedAt, at: `${lastResult.total}/${lastResult.total}`, done: lastResult.done, failed: lastResult.failed, skipped: lastResult.skipped, errors: lastResult.errors.slice(-10) } : null;
}

/** At startup: a refresh interrupted by a restart carries on. */
export function resumeRefresh(app: App) {
  const s = refreshState(app);
  if (!s) return false;
  console.log(`[omem] 继续重新读取飞书文档：${s.total - s.todo.length}/${s.total}`);
  refreshInBackground(app, { resume: true });
  return true;
}

// ---- checking for updates -----------------------------------------------------------------

const DAY = 86400_000;

/**
 * Feishu's own last-edit time (and who made it, an open_id in the acting app), 200 docs per call.
 * Keyed by token.
 */
export async function docMetas(tokens: { token: string; type: string }[]) {
  const out = new Map<string, { modifiedMs: number; modifier?: string }>();
  for (let i = 0; i < tokens.length; i += 200) {
    const batch = tokens.slice(i, i + 200);
    const v = await larkCli(["drive", "metas", "batch_query", "--data", JSON.stringify({ request_docs: batch.map((t) => ({ doc_token: t.token, doc_type: t.type === "docs" ? "doc" : t.type })) }), "--as", "user"], 60_000);
    for (const m of (v.data?.metas ?? []) as { doc_token?: string; latest_modify_time?: string; latest_modify_user?: string; request_doc_info?: { doc_token?: string } }[]) {
      const t = Number(m.latest_modify_time) * 1000;
      if (!t) continue;
      for (const k of [m.doc_token, m.request_doc_info?.doc_token]) if (k) out.set(k, { modifiedMs: t, ...(m.latest_modify_user ? { modifier: m.latest_modify_user } : {}) });
    }
  }
  return out;
}
async function lastEdits(tokens: { token: string; type: string }[]) {
  return new Map([...(await docMetas(tokens))].map(([k, v]) => [k, v.modifiedMs]));
}

/**
 * When a doc is due for a check: at each of `docRecheckDays` after its last change (7 days, a month, …),
 * once. A doc not changed for longer than the last step is no longer checked. Docs never checked are due.
 */
export function docDue(meta: Partial<LarkDocMeta>, now: number, steps: number[]) {
  const last = Date.parse(meta.modifiedAt ?? meta.changedAt ?? meta.fetchedAt ?? "");
  if (!meta.checkedAt || !last) return true;
  const checked = Date.parse(meta.checkedAt);
  return steps.some((d) => last + d * DAY <= now && checked < last + d * DAY);
}

/**
 * Check docs for updates: ask Feishu for the last-edit time of the docs that are due, and read again only
 * those edited since they were read. Returns what changed, for understanding.
 */
export async function checkLarkDocs(app: App, opts: { force?: boolean; log?: (s: string) => void; progress?: (p: { checked: number; edited: number; read: number }) => void } = {}) {
  const steps = [...app.config.lark.capture.docRecheckDays].sort((a, b) => a - b);
  const now = Date.now();
  const rows = all<{ id: string; space_id: string; uri: string; meta: string; updated_at: string }>(
    app.db,
    "select id, space_id, uri, meta, updated_at from sources where kind = 'doc' and deleted_at is null and json_extract(meta, '$.via') = 'lark-cli'",
  );
  // Documents whose changes arrive as events (lark-doc-events.ts) are read when they change, once
  // events have been seen to arrive at all (the app may not subscribe to them yet).
  const { subscribedSourceIds, docEventsArrive } = await import("./lark-doc-events.ts");
  const byEvent = docEventsArrive(app) ? subscribedSourceIds(app) : new Set<string>();
  const due = rows
    .map((r) => ({ ...r, m: json<Partial<LarkDocMeta>>(r.meta, {}) }))
    .filter((r) => !r.m.ruleCapture)
    .map((r) => ({ ...r, reader: r.m.capturedBy ?? OWNER }))
    .filter((r) => opts.force || (!byEvent.has(r.id) && docDue(r.m, now, steps)))
    .filter((r) => canReadAs(app, r.reader, r.space_id))
    .map((r) => ({ ...r, ...normalizeDocUrl(r.m.url ?? r.uri) }));
  if (!due.length) return { checked: 0, edited: 0, changed: [] as { spaceId: string; ids: string[] }[] };
  const groups = new Map<string, typeof due>();
  for (const d of due) {
    const group = groups.get(d.reader) ?? [];
    group.push(d);
    groups.set(d.reader, group);
  }
  const edits = new Map<string, Map<string, number>>();
  for (const [reader, docs] of groups) {
    try {
      edits.set(reader, await readAs(app, reader, () => lastEdits(docs)));
    } catch (e) {
      if (reader === OWNER) throw e;
      opts.log?.(`成员的飞书文档检查失败：${(e as Error).message}`);
    }
  }
  const stampOf = (d: (typeof due)[number]) => {
    const at = edits.get(d.reader)?.get(d.token);
    return { checkedAt: new Date().toISOString(), ...(at ? { modifiedAt: new Date(at).toISOString() } : {}) };
  };
  const stamp = (d: (typeof due)[number]) => {
    const cur = json<Partial<LarkDocMeta>>(one<{ meta: string }>(app.db, "select meta from sources where id = ?", d.id)?.meta, {});
    run(app.db, "update sources set meta = ? where id = ?", JSON.stringify({ ...cur, ...stampOf(d) }), d.id);
  };
  // Not edited since it was read: just note the check. Edited ones are read again below, one by one.
  const edited = due.filter((d) => {
    const checked = edits.get(d.reader);
    if (!checked) return false;
    const at = checked.get(d.token);
    if (at && at > Date.parse(d.m.modifiedAt ?? d.m.fetchedAt ?? d.updated_at)) return true;
    stamp(d);
    return false;
  });
  opts.progress?.({ checked: due.length, edited: edited.length, read: 0 });
  const changed = new Map<string, Set<string>>();
  let read = 0;
  for (const d of edited) {
    try {
      const r = await withLarkDocReader(app, d.space_id, d.m, () => importLarkDocument(app, d.space_id, d.url, { depth: storedDepth(app, d.id) }));
      if (!r) continue;
      const ids = changed.get(d.space_id) ?? new Set();
      if (r.status !== "unchanged") ids.add(r.id);
      for (const x of r.related) ids.add(x);
      changed.set(d.space_id, ids);
      stamp(d);
      opts.log?.(`有更新：${d.uri}`);
    } catch (e) {
      // Left unstamped: tried again next time.
      opts.log?.(`读取失败 ${d.uri}：${(e as Error).message}`);
    }
    opts.progress?.({ checked: due.length, edited: edited.length, read: ++read });
  }
  return { checked: due.length, edited: edited.length, changed: [...changed].filter(([, ids]) => ids.size).map(([spaceId, ids]) => ({ spaceId, ids: [...ids] })) };
}

let checking: Promise<unknown> | null = null;
let checkProgress: { startedAt: string; finishedAt?: string; checked?: number; edited?: number; read?: number; error?: string } | null = null;

/** `checkLarkDocs` without waiting; what changed goes to understanding. */
export function checkInBackground(app: App, opts: { force?: boolean } = {}) {
  if (checking) return { started: false, reason: "上一次检查还没结束", progress: checkProgress };
  const p: NonNullable<typeof checkProgress> = { startedAt: new Date().toISOString() };
  checkProgress = p;
  checking = checkLarkDocs(app, { ...opts, progress: (x) => Object.assign(p, x) })
    .then(async (r) => {
      if (!r.changed.length) return;
      const { scheduleIngest } = await import("../agents/jobs.ts");
      for (const c of r.changed) scheduleIngest(app, c.spaceId, c.ids, "飞书文档有更新");
    })
    .catch((e) => {
      p.error = (e as Error).message;
      console.warn("[omem] 检查飞书文档更新失败：", p.error);
    })
    .finally(() => {
      p.finishedAt = new Date().toISOString();
      checking = null;
    });
  return { started: true };
}

/** Where Feishu docs stand: refresh progress, docs still pointing at Feishu media, local media, unreadable links, checks. */
export function larkDocsStatus(app: App) {
  const docs = all<{ text: string; meta: string }>(app.db, "select text, meta from sources where kind = 'doc' and deleted_at is null and json_extract(meta, '$.via') = 'lark-cli'");
  const remote = /\]\(https?:\/\/[\w.-]+\/file\/|<img\s(?![^>]*omem-file:)|<(?:whiteboard|source|sheet)\b/;
  const media = new Set<string>();
  let failedMedia = 0;
  const metas = docs.map((d) => json<Partial<LarkDocMeta>>(d.meta, {}));
  for (const m of metas) for (const f of Object.values(m.media ?? {})) f ? media.add(f) : failedMedia++;
  const steps = app.config.lark.capture.docRecheckDays;
  const missing = missingDocs(app, { all: true });
  return {
    docs: docs.length,
    withoutLocalMedia: docs.filter((d) => remote.test(d.text)).length,
    neverLocalized: metas.filter((m) => !m.media).length,
    mediaFiles: media.size,
    missingMediaFiles: [...media].filter((f) => !hasStoredFile(app, f)).length,
    failedMedia,
    unreadableLinks: {
      retrying: missing.filter((m) => !m.gaveUp).length,
      gaveUpAfterTries: missing.filter((m) => m.gaveUp === "tries").length,
      dismissed: missing.filter((m) => m.gaveUp === "owner").length,
      deletedOrNotDocx: missing.filter((m) => m.gaveUp === "gone").length,
      readerUnknown: missing.filter((m) => m.gaveUp === "reader").length,
    },
    updateChecks: { dueNow: metas.filter((m) => docDue(m, Date.now(), steps)).length, neverChecked: metas.filter((m) => !m.checkedAt).length },
    refresh: refreshProgress(app),
    check: checkProgress ? { running: !!checking, ...checkProgress } : null,
  };
}

/**
 * `**AI：**为…` is not bold in CommonMark (the closing `**` follows punctuation and precedes a letter), and
 * Feishu writes bold that way all the time. Outside code, bold becomes `<b>`.
 */
export function boldAsHtml(text: string) {
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, i) => (i % 2 ? part : part.replace(/\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*/g, "<b>$1</b>")))
    .join("");
}
