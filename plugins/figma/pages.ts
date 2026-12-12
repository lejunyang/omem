import type { PlatformDoc, PluginConnection } from "../../src/kernel/modules/plugins/types.ts";
import { FigmaError, figmaJson, fileKey, nodeId, nodeLink } from "./api.ts";

/**
 * A Figma file read page by page (docs/v2/adapters/connectors.md): each page one source, written as its top
 * frames, each with its text in reading order (rows by position, cells joined with ` | `), the larger
 * type as headings, links kept, and the comments pinned on it. Only text, links and comments: sizes
 * and colours stay with `figma_node`.
 */
type Box = { x: number; y: number; width: number; height: number };
type Link = { type?: string; url?: string; nodeID?: string };
type Style = { fontSize?: number; hyperlink?: Link | null };
export type FigmaNode = {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  characters?: string;
  children?: FigmaNode[];
  absoluteBoundingBox?: Box | null;
  style?: Style;
  characterStyleOverrides?: number[];
  styleOverrideTable?: Record<string, Style>;
};
export type FigmaComment = { id: string; message: string; created_at: string; resolved_at?: string | null; parent_id?: string; user?: { handle?: string }; client_meta?: { node_id?: string } | null };
type FileMeta = { name: string; lastModified: string; version?: string; document: FigmaNode };

/** A page's response above this many bytes is not read; the page's source says so instead. */
export const PAGE_BYTES = 32 * 1024 * 1024;
/** Components in frames without text (icons) are named in one closing line, up to this many. */
const BARE_COMPONENTS = 300;
/** One frame's text in a page's source. */
export const FRAME_CHARS = 20_000;
/** A whole file read at once (`connect_read` of a file); a watched file is kept by page instead. */
export const FILE_CHARS = 200_000;

const FRAMES = new Set(["FRAME", "SECTION", "COMPONENT", "COMPONENT_SET", "GROUP", "INSTANCE"]);
/** Names Figma gives a new frame (`Frame 123`): they say nothing, the frame's largest text says more. */
const DEFAULT_NAME = /^(frame|group|section|component|instance|rectangle|画框|编组|分区|组件)\s*\d*$/i;
/** A page whose name is only dashes and spaces separates the page list; it holds nothing. */
const DIVIDER = /^[\s\-—–─_=·.*]*$/u;

export const isDivider = (name: string) => DIVIDER.test(name);
const visiblePages = (meta: FileMeta) => (meta.document.children ?? []).filter((p) => p.visible !== false && !isDivider(p.name));
const enc = encodeURIComponent;

// ---- reading -------------------------------------------------------------------

/**
 * The response's JSON, or null past `maxBytes`: read as a stream and given up as soon as it is too
 * large, so one huge page never sits whole in memory.
 */
async function boundedJson<T>(c: PluginConnection, path: string, maxBytes: number): Promise<T | null> {
  const r = await c.fetch(path, { headers: { accept: "application/json" } });
  if (!r.ok) {
    const t = await r.text();
    throw new FigmaError(`Figma ${path.split("?")[0]}：HTTP ${r.status} ${t.slice(0, 200)}`, r.status);
  }
  if (Number(r.headers.get("content-length")) > maxBytes) {
    await r.body?.cancel().catch(() => {});
    return null;
  }
  if (!r.body) {
    const t = await r.text();
    return Buffer.byteLength(t) > maxBytes ? null : (JSON.parse(t) as T);
  }
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

/**
 * One sync reads a file's page list and its comments once, however many pages it reads: kept for a
 * short while per account and file (the comments API answers for the whole file).
 */
const TTL = 120_000;
const memo = new Map<string, { at: number; value: Promise<unknown> }>();
function remember<T>(c: PluginConnection, key: string, make: () => Promise<T>, fresh = false): Promise<T> {
  const k = `${c.account}\n${key}`;
  const at = Date.now();
  for (const [x, v] of memo) if (at - v.at >= TTL) memo.delete(x);
  const hit = memo.get(k);
  if (hit && !fresh) return hit.value as Promise<T>;
  const value = make();
  memo.set(k, { at, value });
  value.catch(() => memo.delete(k));
  return value;
}

/** The file's name, time and page list (`depth=1`: no page's content). `fresh` asks Figma again. */
export const fileMeta = (c: PluginConnection, key: string, fresh = false) => remember(c, `meta ${key}`, () => figmaJson<FileMeta>(c, `/v1/files/${enc(key)}?depth=1`), fresh);

/** The file's comments, or null without the comments scope. */
const fileComments = (c: PluginConnection, key: string, fresh = false) =>
  remember(
    c,
    `comments ${key}`,
    async () => {
      try {
        return (await figmaJson<{ comments: FigmaComment[] }>(c, `/v1/files/${enc(key)}/comments`)).comments;
      } catch (e) {
        if ((e as { status?: number }).status === 403) return null;
        throw e;
      }
    },
    fresh,
  );

type NodesReply = { name: string; lastModified: string; nodes: Record<string, { document: FigmaNode } | null> };

/**
 * One node with everything under it, or, past `maxBytes`, `tooBig`: how many nodes sit directly in it
 * (null when even that list is too large).
 */
async function loadNode(c: PluginConnection, key: string, id: string, maxBytes: number): Promise<{ file: string; lastModified: string; node: FigmaNode | null; tooBig?: number | null }> {
  const r = await boundedJson<NodesReply>(c, `/v1/files/${enc(key)}/nodes?ids=${enc(id)}`, maxBytes);
  if (r) return { file: r.name, lastModified: r.lastModified, node: r.nodes[id]?.document ?? null };
  const top = await boundedJson<NodesReply>(c, `/v1/files/${enc(key)}/nodes?ids=${enc(id)}&depth=1`, maxBytes);
  const node = top?.nodes[id]?.document;
  if (node) return { file: top.name, lastModified: top.lastModified, node: { ...node, children: [] }, tooBig: node.children?.length ?? 0 };
  const meta = await fileMeta(c, key);
  const known = (meta.document.children ?? []).find((p) => p.id === id);
  return { file: meta.name, lastModified: meta.lastModified, node: { id, name: known?.name ?? id, type: known?.type ?? "CANVAS", children: [] }, tooBig: null };
}
const tooBigText = (name: string, n: number | null) => `这一页太大，没读：${name}（${n === null ? "顶层节点太多" : `${n} 个顶层节点`}）`;

/** `<file key>:<node id>`, or a link with `node-id`. */
export function pageRef(id: string): { key: string; node: string } {
  const s = id.trim();
  let key: string;
  let node: string;
  if (/figma\.com\//.test(s)) {
    if (!/[?&]node-id=/.test(s)) throw new Error("读一个页面要给 <文件 key>:<页面 id>，或带 node-id 的链接；整个文件用 file");
    key = fileKey(s);
    node = nodeId(s);
  } else {
    const i = s.indexOf(":");
    if (i <= 0) throw new Error("读一个页面要给 <文件 key>:<页面 id>（如 K1:0:1），或带 node-id 的链接");
    key = s.slice(0, i);
    node = nodeId(s.slice(i + 1));
  }
  if (!/^I?\d+:\d+(;I?\d+:\d+)*$/.test(node)) throw new Error(`节点 id 不对：${node}（写成 0:1，或链接里的 node-id=0-1）`);
  return { key, node };
}

/** The page a node is on: itself when it is one, else the one Figma's path to it goes through (null when that is not clear). */
async function pageOf(c: PluginConnection, key: string, node: string): Promise<string | null> {
  const meta = await fileMeta(c, key);
  if ((meta.document.children ?? []).some((p) => p.id === node)) return node;
  try {
    const r = await figmaJson<FileMeta>(c, `/v1/files/${enc(key)}?ids=${enc(node)}&depth=1`);
    const pages = r.document.children ?? [];
    return pages.length === 1 ? pages[0].id : null;
  } catch (e) {
    if ((e as { status?: number }).status === 403) throw e;
    return null;
  }
}

/** A page (or, when no page can be found for it, the node itself) as one source. */
export async function readPage(c: PluginConnection, id: string, opts: { maxBytes?: number } = {}): Promise<PlatformDoc> {
  const { key, node } = pageRef(id);
  const page = (await pageOf(c, key, node)) ?? node;
  const loaded = await loadNode(c, key, page, opts.maxBytes ?? PAGE_BYTES);
  if (!loaded.node) throw new FigmaError(`Figma 文件 ${key} 里没有节点 ${page}`, 404);
  const n = loaded.node;
  const base = { id: `${key}:${page}`, title: `${loaded.file} · ${n.name}`, url: nodeLink(key, page), updatedAt: loaded.lastModified || undefined };
  if (loaded.tooBig !== undefined) return { ...base, text: tooBigText(n.name, loaded.tooBig) };
  // A node that is not a page reads as the one frame it is.
  const r = renderPage(key, n.type === "CANVAS" ? n : { ...n, id: `${n.id}#`, name: n.name, type: "CANVAS", children: [n] }, { level: 2 });
  if (!r.text) return { ...base, text: "" };
  const comments = await fileComments(c, key);
  let tail = "";
  if (comments?.length) {
    // Comments pinned to nothing go to the file's first page.
    const unpinned = comments.some((x) => !x.parent_id && !x.client_meta?.node_id) && visiblePages(await fileMeta(c, key))[0]?.id === page;
    const mine = commentsOn(comments, (at) => (at ? r.nodes.has(at) || at === page : unpinned));
    if (mine.length) tail = `\n\n## 评论\n\n${commentsText(mine, r.where)}`;
  }
  return { ...base, text: `${r.text}${tail}` };
}

/**
 * The file's visible pages as `page` items when it changed since `cursor`: its `lastModified`, then
 * how many comments it has and the latest time one was made or resolved (comments do not move
 * `lastModified`, and they are part of the pages' sources).
 */
export async function fileChanges(c: PluginConnection, id: string, cursor: string | null) {
  const key = fileKey(id);
  const meta = await fileMeta(c, key, true);
  const comments = await fileComments(c, key, true);
  const latest = (comments ?? []).reduce((m, x) => [m, x.created_at, x.resolved_at ?? ""].sort().at(-1)!, "");
  const now = comments ? `${meta.lastModified} ${comments.length} ${latest}` : meta.lastModified;
  // The whole file kept as one source before pages were: pages take its place.
  const gone = [{ kind: "file", id: key }];
  if (cursor === now) return { items: [], cursor, gone };
  return { items: visiblePages(meta).map((p) => ({ kind: "page", id: `${key}:${p.id}` })), cursor: now, gone };
}

/** A whole file at once, page after page, up to FILE_CHARS. */
export async function readFile(c: PluginConnection, id: string, opts: { maxBytes?: number; maxChars?: number } = {}): Promise<PlatformDoc> {
  const key = fileKey(id);
  const meta = await fileMeta(c, key, true);
  const cap = opts.maxChars ?? FILE_CHARS;
  const pages = visiblePages(meta);
  const parts: string[] = [];
  const where = new Map<string, string>();
  let total = 0;
  let left = 0;
  for (let i = 0; i < pages.length; i++) {
    if (total >= cap) {
      left = pages.length - i;
      break;
    }
    const p = pages[i];
    const loaded = await loadNode(c, key, p.id, opts.maxBytes ?? PAGE_BYTES);
    let part: string;
    if (loaded.tooBig !== undefined) part = `## ${p.name}\n\n${tooBigText(p.name, loaded.tooBig)}`;
    else {
      if (!loaded.node) continue;
      const r = renderPage(key, loaded.node, { level: 3 });
      if (!r.text) continue;
      part = `## ${p.name}\n\n${r.text}`;
      for (const nid of r.nodes) where.set(nid, r.where.has(nid) ? `${p.name} · ${r.where.get(nid)}` : p.name);
    }
    where.set(p.id, p.name);
    parts.push(part);
    total += part.length + 2;
  }
  let text = parts.join("\n\n");
  if (text.length > cap) text = `${text.slice(0, cap)}\n\n（已截断：超过 ${cap} 字符）`;
  if (left) text += `\n\n（还有 ${left} 个页面没列，盯着这个文件（connect_watch）可以按页面存）`;
  const comments = await fileComments(c, key, true);
  const tail = comments?.length ? `\n\n## 评论\n\n${commentsText(comments, where)}` : "";
  return { id: key, title: meta.name, text: `${text || "（文件里没有文字）"}${tail}`, url: `https://www.figma.com/design/${key}`, updatedAt: meta.lastModified };
}

// ---- writing a page ------------------------------------------------------------

type Piece = { id: string; text: string; plain: string; size: number; x: number; y: number; h: number; order: number };

function linkOf(key: string, l: Link | null | undefined): string | null {
  if (!l) return null;
  if (l.type === "NODE" || (!l.url && l.nodeID)) return l.nodeID ? nodeLink(key, l.nodeID) : null;
  return l.url || null;
}

const oneLine = (s: string) => s.replace(/\s*\n+\s*/g, " / ");
const linked = (text: string, url: string | null) => (url ? `[${text.replace(/[[\]]/g, "\\$&")}](${url})` : text);

/** A text node's characters with its links (whole, or on a stretch through `characterStyleOverrides`), on one line. */
export function richText(key: string, n: FigmaNode): string {
  const chars = n.characters ?? "";
  const base = linkOf(key, n.style?.hyperlink);
  const table = n.styleOverrideTable ?? {};
  const ov = n.characterStyleOverrides ?? [];
  if (!ov.length || !Object.values(table).some((s) => s && "hyperlink" in s)) return linked(oneLine(chars.trim()), base);
  // Overrides count characters; a string with surrogate pairs may be counted either way.
  const units = Array.from(chars).length === ov.length ? Array.from(chars) : chars.split("");
  let start = 0;
  let end = units.length;
  while (start < end && /\s/.test(units[start])) start++;
  while (end > start && /\s/.test(units[end - 1])) end--;
  const urlAt = (i: number) => {
    const s = table[String(ov[i] ?? 0)];
    return s && "hyperlink" in s ? linkOf(key, s.hyperlink) : base;
  };
  let out = "";
  let run = "";
  let url: string | null | undefined;
  for (let i = start; i < end; i++) {
    const u = urlAt(i);
    if (i > start && u !== url) {
      out += linked(oneLine(run), url ?? null);
      run = "";
    }
    url = u;
    run += units[i];
  }
  if (run) out += linked(oneLine(run), url ?? null);
  return out;
}

/** Rows top to bottom by the centre of each text; texts closer than about half their size share a row, read left to right. */
function readingRows(pieces: Piece[]): Piece[][] {
  const placed = pieces.filter((p) => Number.isFinite(p.y)).sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2) || a.x - b.x || a.order - b.order);
  const rows: { cy: number; size: number; items: Piece[] }[] = [];
  for (const p of placed) {
    const cy = p.y + p.h / 2;
    const row = rows.at(-1);
    if (row && Math.abs(cy - row.cy) <= Math.max(4, 0.6 * Math.min(p.size, row.size))) row.items.push(p);
    else rows.push({ cy, size: p.size, items: [p] });
  }
  const out = rows.map((r) => r.items.sort((a, b) => a.x - b.x || a.order - b.order));
  for (const p of pieces.filter((x) => !Number.isFinite(x.y)).sort((a, b) => a.order - b.order)) out.push([p]);
  return out;
}

/** Heading tiers: the largest one or two sizes clearly above the body size (the commonest); one size means no headings. */
function headingSizes(pieces: Piece[]): number[] {
  const count = new Map<number, number>();
  for (const p of pieces) count.set(p.size, (count.get(p.size) ?? 0) + 1);
  if (count.size < 2) return [];
  const body = [...count].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
  return [...count.keys()].filter((s) => s >= body * 1.2).sort((a, b) => b - a).slice(0, 2);
}

function writeRows(pieces: Piece[], level: number): string[] {
  const heads = headingSizes(pieces);
  const lines: string[] = [];
  for (const row of readingRows(pieces)) {
    const tiers = row.map((p) => heads.indexOf(p.size));
    const tier = tiers.every((t) => t >= 0) ? Math.max(...tiers) : -1;
    const text = row.map((p) => p.text).join(" | ");
    if (tier >= 0) {
      if (lines.length && lines.at(-1) !== "") lines.push("");
      lines.push(`${"#".repeat(level + tier)} ${text}`, "");
    } else lines.push(`- ${text}`);
  }
  while (lines.at(-1) === "") lines.pop();
  return lines;
}

function capped(text: string, cap: number) {
  if (text.length <= cap) return text;
  const cut = text.lastIndexOf("\n", cap);
  return `${text.slice(0, cut > 0 ? cut : cap)}\n\n（这个画框的文字超过 ${cap} 字符，后面的没列）`;
}

/**
 * A page's text: `level` is its frames' heading level (2 in a page's own source, 3 inside a whole
 * file). `where` names, for every node in a frame, the frame's heading (comments are placed with it);
 * `nodes` is every node read on the page.
 */
export function renderPage(key: string, page: FigmaNode, opts: { level: number; frameChars?: number }) {
  const cap = opts.frameChars ?? FRAME_CHARS;
  const where = new Map<string, string>();
  const nodes = new Set<string>();
  let order = 0;
  const collect = (n: FigmaNode, pieces: Piece[], components: string[], ids: string[], inSet: boolean) => {
    if (n.visible === false) return;
    nodes.add(n.id);
    ids.push(n.id);
    if (n.type === "TEXT" && n.characters?.trim()) {
      const b = n.absoluteBoundingBox;
      const size = Math.round(n.style?.fontSize ?? 0);
      pieces.push({ id: n.id, text: richText(key, n), plain: oneLine(n.characters.trim()), size, x: b?.x ?? NaN, y: b?.y ?? NaN, h: b?.height ?? size, order: order++ });
    }
    // A component set's variants are its own; the set is listed, not each of them.
    if (n.type === "COMPONENT_SET" || (n.type === "COMPONENT" && !inSet)) components.push(n.name);
    for (const ch of n.children ?? []) collect(ch, pieces, components, ids, inSet || n.type === "COMPONENT_SET");
  };
  const h = "#".repeat(opts.level);
  const sections: string[] = [];
  const loose: Piece[] = [];
  const bare: string[] = [];
  for (const n of page.children ?? []) {
    if (n.visible === false) continue;
    if (!FRAMES.has(n.type)) {
      collect(n, loose, [], [], false);
      continue;
    }
    const pieces: Piece[] = [];
    const components: string[] = [];
    const ids: string[] = [];
    collect(n, pieces, components, ids, false);
    if (!pieces.length) {
      // A frame without text (an icon, a drawing) gets no section of its own: an icon page has thousands.
      bare.push(...components);
      continue;
    }
    let title = n.name.trim();
    let body = pieces;
    if (!title || DEFAULT_NAME.test(title)) {
      const top = [...pieces].sort((a, b) => b.size - a.size || a.y - b.y || a.order - b.order)[0];
      title = top ? top.plain.slice(0, 80) : `画框 ${n.id}`;
      if (top) body = pieces.filter((p) => p !== top);
    }
    for (const id of ids) where.set(id, title);
    const lines = writeRows(body, opts.level + 1);
    if (components.length) lines.push(`- 组件：${components.join("、")}`);
    const text = capped(lines.join("\n"), cap);
    sections.push(`${h} ${title}\n\n[在 Figma 打开](${nodeLink(key, n.id)})${text ? `\n\n${text}` : ""}`);
  }
  if (loose.length) sections.push(`${h} （画框以外的文字）\n\n${capped(writeRows(loose, opts.level + 1).join("\n"), cap)}`);
  if (bare.length) {
    const names = [...new Set(bare)];
    sections.push(`${h} （没有文字的组件）\n\n- 组件：${names.slice(0, BARE_COMPONENTS).join("、")}${names.length > BARE_COMPONENTS ? ` 等 ${names.length} 个` : ""}`);
  }
  return { text: sections.join("\n\n"), where, nodes };
}

/** The top comments `on` keeps, with their replies. */
function commentsOn(comments: FigmaComment[], on: (node: string | undefined) => boolean) {
  const tops = comments.filter((c) => !c.parent_id && on(c.client_meta?.node_id));
  const ids = new Set(tops.map((c) => c.id));
  return [...tops, ...comments.filter((c) => c.parent_id && ids.has(c.parent_id))];
}

export function commentsText(comments: FigmaComment[], where: Map<string, string>) {
  const top = comments.filter((c) => !c.parent_id).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const replies = (id: string) => comments.filter((c) => c.parent_id === id).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const line = (c: FigmaComment) => `${c.user?.handle ?? "某人"} · ${c.created_at.slice(0, 16).replace("T", " ")}：${c.message.trim().replace(/\n+/g, " ")}`;
  return top
    .map((c) => {
      const at = c.client_meta?.node_id ? where.get(c.client_meta.node_id) : undefined;
      return [`- ${line(c)}${at ? `（在“${at}”）` : ""}${c.resolved_at ? "（已解决）" : ""}`, ...replies(c.id).map((r) => `  - ${line(r)}`)].join("\n");
    })
    .join("\n");
}
