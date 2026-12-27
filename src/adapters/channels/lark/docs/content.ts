import { dbTurn } from "../../../../core/db.ts";
import type { App } from "../../../../core/app.ts";
import { larkCli } from "../lark-cli.ts";
import type { CaptureScope } from "../../../../kernel/identity/capture/rules.ts";
import { type MediaCost, downloadMedia } from "./media.ts";

const SHEET_ROWS = 200;
const DOC_PATH = /^\/(docx|wiki|docs)\/([A-Za-z0-9]+)/;
/** A Feishu or Lark address, whatever the path: what this module imports and judges by its own rules. */
export const isLarkDocUrl = (url: string) => /feishu\.cn|larksuite\.com|larkoffice\.com/.test(url);
// A bare link can touch the next sentence. Keep commas inside a query, but leave punctuation before a second URL.
export const DOC_URL = /https?:\/\/[\w.-]*(?:feishu\.cn|larksuite\.com|larkoffice\.com)\/(?:docx|docs|wiki)\/[A-Za-z0-9]+\/?(?:[?#](?:[\w%+~/.#?=&:@-]|[,;](?!https?:\/\/))+(?<![.?:,;]))?/g;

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
  /** Who that person said it is for (context/sources/intake/capture-scope.ts). */
  captureScope?: CaptureScope;
  /** `plugin`: not said by them (context/sources/filter/intake.ts). */
  scopeBy?: string;
  /** When omem last read it, when its content last changed here, Feishu's last edit, the last update check. */
  fetchedAt?: string;
  changedAt?: string;
  modifiedAt?: string;
  checkedAt?: string;
};

type Fetched = { title: string; content: string; revision: string; documentId: string };

/** Canonical form of a doc link: same host, `/docx|wiki|docs/<token>`, no query or anchor. */
export function normalizeDocUrl(url: string) {
  const u = new URL(url);
  const m = DOC_PATH.exec(u.pathname);
  if (!m) throw new Error("只支持飞书 docx / wiki 文档链接");
  return { url: `${u.protocol}//${u.host}/${m[1]}/${m[2]}`, type: m[1], token: m[2], origin: `${u.protocol}//${u.host}` };
}

export async function fetchDoc(doc: string, extra: string[] = []): Promise<Fetched> {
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

export function attrs(tag: string) {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w-]+)="([^"]*)"/g)) out[m[1]] = unescapeXml(m[2]);
  return out;
}

function unescapeXml(s: string) {
  return s.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** Text that is safe inside `[...]` / `![...]`. */
export function label(s: string) {
  return s.replace(/\s+/g, " ").replace(/[[\]]/g, "").trim();
}

function megabytes(n: number) {
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export type Ctx = {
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
    Array.from({ length: Math.min(PARALLEL_DOWNLOADS, todo.length) }, async () => dbTurn(async () => {
      while (next < todo.length) {
        const [token, type] = todo[next++];
        await media(ctx, token, type);
      }
    })),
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
export function anchor(href: string, text: string) {
  return `<a href="${attr(href)}">${text.replace(/</g, "&lt;")}</a>`;
}

/**
 * Media, sheets, synced blocks, mentions and layout blocks → what the page can show without Feishu.
 * Images, videos and links are written as HTML because they often sit inside DocxXML tables and lists.
 * Links to other docs are left for `rewriteLinks`.
 */
export async function localize(ctx: Ctx, text: string, synced = true): Promise<string> {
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
