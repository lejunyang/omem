import { closeCodeImport, openCodeImport, resolveCodeRefs } from "./code/callgraph.ts";
import { directoryImport } from "./import-process.ts";
import { ensureGrammars } from "./code/treesitter.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { App } from "../../core/app.ts";
import { all, run } from "../../core/db.ts";
import { headCommit, listRepoFiles } from "../../core/git.ts";
import { getSpace, updateSpace } from "../../core/spaces.ts";
import { toolCommand } from "../../core/tools.ts";
import { execFileAsync } from "../../kernel/runs/spawner.ts";
import { HttpError, newId, now, sha256 } from "../../core/util.ts";
import { hasStoredFile, markStoredFileAdded } from "../../kernel/db/stored-files.ts";
import { spaceJobUser } from "../../kernel/identity/space-jobs.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { registeredExtensions } from "../../kernel/modules/extension-points.ts";
import { MAX_INPUT, fileParsers, pickParser, type FileParsers } from "../../kernel/modules/plugins/catalog/formats.ts";
import { classify } from "./chunk.ts";
import { sourceImporters, type SourceImportResult } from "./importers.ts";
import type { CaptureFilter } from "../../kernel/identity/capture/rules.ts";
import { bringIn } from "./filter/intake.ts";
import type { Arrived, By } from "../../kernel/identity/capture/arriving.ts";
import { deleteSource, upsertSource, type SourceKind, type UpsertInput, type UpsertResult } from "./store.ts";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", "target", ".next", ".nuxt", ".venv", "venv", "__pycache__", ".idea", ".vscode", "coverage", ".cache", ".turbo", ".gradle", "vendor", ".omem"]);
const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg", ".pdf", ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt", ".zip", ".gz", ".tgz", ".7z", ".rar", ".jar", ".war", ".class", ".so", ".dll", ".dylib", ".exe", ".bin", ".wasm", ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".mov", ".avi", ".webm", ".wav", ".flac", ".db", ".sqlite", ".lock", ".onnx", ".safetensors", ".gguf", ".pt", ".npy", ".parquet",
]);
const LOCKFILES = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|go\.sum|composer\.lock|Gemfile\.lock|osdk\.lock)$/;
const MAX_TEXT_BYTES = 1_000_000;
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const DOC_EXT = new Set([".pdf", ".docx", ".doc", ".pptx", ".ppt", ".xlsx", ".xls", ".csv", ".html", ".htm", ".epub"]);
export const needsDocumentConversion = (file: string) => DOC_EXT.has(extname(file).toLowerCase());
// Converters are started by the spawner helper, not forked from the service.
const exec = execFileAsync;

function looksBinary(buf: Buffer) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export type ImportReport = { created: number; updated: number; unchanged: number; removed: number; skipped: string[]; sourceIds: string[] };
const emptyReport = (): ImportReport => ({ created: 0, updated: 0, unchanged: 0, removed: 0, skipped: [], sourceIds: [] });
function tally(report: ImportReport, r: UpsertResult) {
  report[r.status]++;
  if (r.status !== "unchanged") report.sourceIds.push(r.id);
}

export function doclingScript(moduleUrl = import.meta.url) {
  // Source lives under src/, installed builds under dist/src/. The parser is packaged at the root.
  for (const prefix of ["../../../", "../../../../"]) {
    const script = fileURLToPath(new URL(`${prefix}scripts/document-parser/convert.py`, moduleUrl));
    if (existsSync(script)) return script;
  }
  return null;
}

/**
 * Convert supported documents to Markdown. Order: configured converter command,
 * bundled Docling script via uv, then pdftotext / pandoc when installed.
 */
export async function convertDocument(app: App, file: string, signal?: AbortSignal): Promise<string> {
  const ext = extname(file).toLowerCase();
  const attempts: [string, string[], "json"?][] = [];
  const errors: string[] = [];
  const configured = app.config.documents.converter;
  if (configured) {
    // Quotes keep a path with spaces (C:\Program Files\…) in one piece.
    const parts = [...configured.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => (m[1] ?? m[2] ?? m[3]).replace("{file}", file));
    attempts.push([parts[0], parts.slice(1)]);
  }
  for (const engine of app.config.documents.engines) {
    if (engine === "docling") {
      const script = doclingScript();
      const artifacts = app.config.documents.doclingArtifacts;
      // Structured Office/HTML formats do not require the PDF layout models.
      if (script && ([".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt", ".csv", ".html", ".htm"].includes(ext) || (ext === ".pdf" && artifacts && existsSync(artifacts)))) {
        const uv = toolCommand("uv");
        if (uv) attempts.push([uv[0], [...uv.slice(1), "run", "--project", resolve(script, ".."), "--quiet", "python", script, file, artifacts ?? ""], "json"]);
        else errors.push("docling: 没有 uv（运行 omem setup 选择文档解析，会经 osdk 安装）");
      }
    } else if (engine === "pdftotext" && ext === ".pdf") attempts.push(["pdftotext", ["-layout", file, "-"]]);
    else if (engine === "pandoc" && ![".pdf", ".doc", ".ppt", ".xls"].includes(ext)) attempts.push(["pandoc", [file, "-t", "gfm", "--wrap=none"]]);
  }
  for (const [cmd, args, format] of attempts) {
    signal?.throwIfAborted();
    try {
      const r = await exec(cmd, args, { encoding: "utf8", maxBuffer: 200 * 1024 * 1024, windowsHide: true, timeout: 10 * 60_000, signal });
      // Toolchain launchers may print setup status. The bundled parser emits one final JSON line.
      const out = format === "json" ? r.stdout.trim().split("\n").at(-1)!.trim() : r.stdout.trim();
      if (!out) throw new Error("没有可读正文");
      if (format === "json" || out.startsWith("{")) {
        const parsed = JSON.parse(out) as { markdown?: unknown };
        if (typeof parsed.markdown !== "string" || !parsed.markdown.trim()) throw new Error("解析器未返回 Markdown 正文");
        return parsed.markdown;
      }
      return out;
    } catch (e) {
      signal?.throwIfAborted();
      errors.push(`${cmd}: ${String((e as { stderr?: string }).stderr || (e as Error).message).trim().slice(0, 300)}`);
    }
  }
  throw new HttpError(422, `无法解析 ${basename(file)}。运行 omem setup 选择文档解析方式（Docling / pdftotext / pandoc），或配置转换命令。\n${errors.join("\n")}`);
}

function builtinFile(file: string) {
  const ext = extname(file).toLowerCase();
  return DOC_EXT.has(ext) || IMAGE_EXT.has(ext) || classify(file) !== "doc" || /\.(md|mdx|markdown|txt|rst|adoc)$/i.test(file);
}

export function fileParser(app: App, parsers: FileParsers, file: string, mime?: string) {
  if (parsers.list.length) return pickParser(parsers.list, app.config.documents.parserOrder ?? [], file, builtinFile(file), mime);
}

/** A baseline import supplies Git bytes here, even if the working-tree file differs. */
export async function parseFileBytes(app: App, parsers: FileParsers, key: string, file: string, bytes: Buffer, mimeType?: string) {
  const parsed = await parsers.parse(key, { name: basename(file), mimeType, bytes });
  return { kind: "doc" as const, title: parsed.title ?? basename(file), text: parsed.text, mime: mimeType,
    meta: { parser: parsed.parser, fields: parsed.meta, display: parsed.display, original: await keepOriginal(app, file, bytes) } };
}

type FileImportOptions = {
  uri?: string; mime?: string; directoryRoot?: string; signal?: AbortSignal; archive?: boolean;
} & ({ user: string; /** 仅私下 for now, without waiting for a plugin that does not answer. */ unseen?: boolean } | { parsers: FileParsers; bring?: (source: UpsertInput) => Promise<UpsertResult> });

/** Like automatic ingest, an attachment captured in the background belongs to its destination space. */
export async function importCapturedFile(app: App, spaceId: string, file: string, uri: string, archive = false) {
  const user = await spaceJobUser(app, spaceId);
  if (!user || !await can(app, user, "space.read", spaceId) || !await can(app, user, "sources.edit", spaceId))
    throw new HttpError(403, "采集空间没有可导入材料的负责人");
  return importFile(app, spaceId, file, { user, uri, archive });
}

/** Import one file into a space. Binary documents are converted; originals are kept in files/. */
export async function importFile(app: App, spaceId: string, file: string, options: FileImportOptions): Promise<Arrived | null> {
  const source = await prepareFileImport(app, spaceId, file, options);
  if (!source) return null;
  if ("user" in options) return bringIn(app, source, { userId: options.user, unseen: options.unseen });
  // In the import process: a repository's own files as they are, a folder of material by whoever may look at it.
  return options.bring ? options.bring(source) : await upsertSource(app, source);
}

/** Convert before opening a transaction. Deferred imports check their originating
 * record and permissions again before committing the material and its links. */
export async function prepareFileImport(app: App, spaceId: string, file: string, options: FileImportOptions): Promise<UpsertInput | null> {
  const path = resolve(file);
  await ensureGrammars([path]);
  const ext = extname(path).toLowerCase();
  const { uri: id = basename(path), signal, archive = false } = options;
  const parsers = "parsers" in options ? options.parsers : fileParsers(app, spaceId, options.user, signal);
  const parser = fileParser(app, parsers, path, options.mime);
  if (parser) {
    if (statSync(path).size > MAX_INPUT) throw new HttpError(413, "解析输入超过 200 MiB");
    const source = await parseFileBytes(app, parsers, parser.id, path, readFileSync(path), options.mime);
    return { ...source, archive, spaceId, uri: id, meta: { ...source.meta, directoryRoot: options.directoryRoot } };
  }
  if (DOC_EXT.has(ext)) {
    const stored = await keepOriginal(app, path);
    const text = await convertDocument(app, path, signal);
    return { archive, spaceId, kind: "doc", uri: id, title: basename(path, ext), text, mime: ext.slice(1), meta: { original: stored } };
  }
  if (IMAGE_EXT.has(ext)) {
    const stored = await keepOriginal(app, path);
    return {
      archive, spaceId,
      kind: "image",
      uri: id,
      title: basename(path),
      text: `![${basename(path)}](omem-file:${stored})`,
      mime: `image/${ext.slice(1)}`,
      meta: { original: stored },
    };
  }
  const buf = readFileSync(path);
  if (buf.length > MAX_TEXT_BYTES || looksBinary(buf)) return null;
  const kind: SourceKind = classify(path) === "doc" ? "doc" : "code";
  return { archive, spaceId, kind, uri: id, title: basename(path), text: buf.toString("utf8") };
}

export async function keepOriginal(app: App, path: string, buf: Buffer = readFileSync(path)) {
  const name = `${sha256(buf).slice(0, 16)}${extname(path).toLowerCase()}`;
  mkdirSync(app.filesDir, { recursive: true });
  // A compressed copy (core/media.ts) stands in for the original: do not bring the large file back.
  if (!await hasStoredFile(app, name)) {
    writeFileSync(join(app.filesDir, name), buf);
    markStoredFileAdded(name);
  }
  return name;
}

function walk(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") && entry.name !== ".github") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) visit(full);
      } else if (entry.isFile()) out.push(relative(root, full).split(sep).join("/"));
    }
  };
  visit(root);
  return out;
}

export function repoFiles(root: string, readBinary?: (file: string) => boolean): string[] {
  const listed = listRepoFiles(root) ?? walk(root);
  return listed.filter((p) => {
    const parts = p.split("/");
    if (parts.some((s) => SKIP_DIRS.has(s))) return false;
    if (LOCKFILES.test(p)) return false;
    const ext = extname(p).toLowerCase();
    if (BINARY_EXT.has(ext) && !readBinary?.(p)) return false;
    if (/\.min\.(js|css)$/.test(p) || /\.map$/.test(p)) return false;
    return true;
  });
}

function globToRegex(pattern: string) {
  const p = pattern.replace(/^\.\//, "").replace(/\/$/, "/**");
  const re = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\u0000/g, ".*");
  return new RegExp(`^${re}${p.includes("*") ? "" : "(/.*)?"}$`);
}

/**
 * Bring a repo/directory space up to date with its working tree. Only changed
 * files are re-chunked; files that disappeared become tombstones.
 */
export async function syncDirectorySpace(app: App, spaceId: string, onProgress: ((done: number, total: number) => void) | undefined, user: string): Promise<ImportReport> {
  await getSpace(app, spaceId);
  return directoryImport(app, { kind: "sync", spaceId, user }, onProgress);
}

/** Runs only in the import process: parsing, indexing and reference resolution may be expensive. */
export async function syncDirectoryLocally(app: App, spaceId: string, parsers: FileParsers, onProgress?: (done: number, total: number) => Promise<void>): Promise<ImportReport> {
  let space = await getSpace(app, spaceId);
  if (!space.rootPath) throw new HttpError(400, "这个空间没有关联目录");
  // A repository indexed from its baseline commit, not the working tree (code-baseline.ts, docs/v2/context/code-index.md).
  const baseline = await import("./code/code-baseline.ts");
  if (baseline.usesBaseline(space)) {
    if (!baseline.codeIndexConfig(space).mode) space = await updateSpace(app, spaceId, { settings: { ...space.settings, codeIndex: { ...baseline.codeIndexConfig(space), mode: "baseline" } } });
    return baseline.syncBaselineLocally(app, spaceId, { parsers }, onProgress);
  }
  const report = emptyReport();
  // Space settings may exclude paths (archives, vendored docs): prefixes or simple globs.
  const exclude = ((space.settings.exclude as string[] | undefined) ?? []).map(globToRegex);
  const files = repoFiles(space.rootPath, file => !!fileParser(app, parsers, file)).filter((f) => !exclude.some((re) => re.test(f)));
  await ensureGrammars(files);
  const interrupted = await openCodeImport(app, spaceId);
  const present = new Set(files);
  const seen = new Set<string>();
  for (const [i, rel] of files.entries()) {
    const full = join(space.rootPath!, rel);
    try {
      if (fileParser(app, parsers, rel)) {
        seen.add(rel);
        const result = await importFile(app, spaceId, full, { parsers, uri: rel, directoryRoot: space.rootPath! });
        if (result) tally(report, result);
      } else {
        const st = statSync(full);
        if (st.size > MAX_TEXT_BYTES) { report.skipped.push(rel); continue; }
        const buf = readFileSync(full);
        if (looksBinary(buf)) { report.skipped.push(rel); continue; }
        seen.add(rel);
        const kind: SourceKind = /\.(md|markdown|mdx|txt|rst|adoc)$/i.test(rel) ? "doc" : "code";
        const result = await upsertSource(app, { spaceId, kind, uri: rel, title: rel, text: buf.toString("utf8"), meta: { directoryRoot: space.rootPath } });
        // Unchanged files imported before directory ownership was recorded: adopt them (once, not on every sync).
        if (result.status === "unchanged")
          await run(app.db, "update sources set meta=json_set(meta, '$.directoryRoot', ?) where id=? and json_extract(meta, '$.directoryRoot') is not ?", space.rootPath, result.id, space.rootPath);
        tally(report, result);
      }
    } catch (e) {
      report.skipped.push(rel + "：" + (e as Error).message);
    }
    if (onProgress && i % 50 === 0) await onProgress(i, files.length);
  }
  for (const row of await all<{ id: string; uri: string; kind: string; meta: string }>(app.db, "select id, uri, kind, meta from sources where space_id = ? and deleted_at is null and kind in ('code','doc')", spaceId)) {
    // Only prune files that came from the directory; other project materials belong to the same space.
    // Code files from before ownership was recorded carry no directoryRoot: in a repo space a relative
    // path is a directory file too, otherwise files deleted from the repo would never go away.
    const meta = JSON.parse(row.meta || "{}") as { directoryRoot?: string };
    const legacy = meta.directoryRoot === undefined && space.kind === "repo" && row.kind === "code" && !/^[a-z][a-z\d+.-]*:/i.test(row.uri) && !isAbsolute(row.uri);
    const managed = meta.directoryRoot === space.rootPath || legacy;
    if (managed && !seen.has(row.uri)) {
      // A parser may have been disabled while its binary original is still in this directory.
      if ("parser" in meta && !exclude.some(re => re.test(row.uri)) && existsSync(join(space.rootPath, row.uri))) {
        if (!present.has(row.uri)) report.skipped.push(row.uri + "：没有能读这种格式的解析器");
        continue;
      }
      await deleteSource(app, row.id);
      report.removed++;
    }
  }
  if (report.created || report.updated || report.removed || interrupted || !space.settings.lastSync) await resolveCodeRefs(app, spaceId);
  else await closeCodeImport(app, spaceId);
  await updateSpace(app, spaceId, { settings: { ...(await getSpace(app, spaceId)).settings, lastSync: new Date().toISOString(), commit: headCommit(space.rootPath) } });
  await baseline.recordDirectoryState(app, spaceId);
  return report;
}

/** Import an arbitrary directory into a non-repo space (uri = path relative to that directory). */
export async function importDirectory(app: App, spaceId: string, dir: string, user: string): Promise<ImportReport> {
  await getSpace(app, spaceId);
  return directoryImport(app, { kind: "directory", spaceId, user, dir: resolve(dir) });
}

export async function importDirectoryLocally(app: App, spaceId: string, dir: string, parsers: FileParsers, bring: (source: UpsertInput) => Promise<UpsertResult>, onProgress?: (done: number, total: number) => Promise<void>): Promise<ImportReport> {
  const root = resolve(dir);
  const report = emptyReport();
  const files = repoFiles(root, file => !!fileParser(app, parsers, file));
  await ensureGrammars(files);
  await openCodeImport(app, spaceId);
  for (const [i, rel] of files.entries()) {
    try {
      const r = await importFile(app, spaceId, join(root, rel), { parsers, bring, uri: `${basename(root)}/${rel}` });
      if (r) tally(report, r);
      else report.skipped.push(rel);
    } catch (e) {
      report.skipped.push(rel + "：" + (e as Error).message);
    }
    if (onProgress && i % 50 === 0) await onProgress(i, files.length);
  }
  await resolveCodeRefs(app, spaceId);
  return report;
}

type TextInput = { title?: string; text: string; kind?: SourceKind; uri?: string; meta?: Record<string, unknown> };
function textSource(spaceId: string, input: TextInput): UpsertInput {
  const title = input.title?.trim() || input.text.trim().split("\n")[0].slice(0, 60) || "笔记";
  return { spaceId, kind: input.kind ?? "note", uri: input.uri ?? `note/${newId()}`, title, text: input.text, meta: input.meta };
}
/** Text omem made itself. */
export const importText = (app: App, spaceId: string, input: TextInput) => upsertSource(app, textSource(spaceId, input));
/** Text someone pasted, or asked to have kept. */
export const bringText = (app: App, spaceId: string, input: TextInput, by: By): Promise<Arrived> => bringIn(app, textSource(spaceId, input), by);

export function htmlToText(html: string) {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? "";
  const body = html
    .replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, "")
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, t) => `\n\n${"#".repeat(Number(n))} ${t.replace(/<[^>]+>/g, "").trim()}\n\n`)
    .replace(/<(p|div|section|article|li|tr|br|pre|blockquote)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, body };
}

/** An enabled channel importer handles this URL. */
export const isLarkImportUrl = (url: string) => sourceImporters().some((importer) => importer.match(url));

/** Import a web page or channel document, including any linked documents the importer reads. */
export async function importUrl(app: App, spaceId: string, url: string, opts: { depth?: number; archive?: boolean; user: string; unseen?: boolean } & Partial<CaptureFilter>): Promise<SourceImportResult> {
  const importer = sourceImporters().find((entry) => entry.match(url)), by = { userId: opts.user, unseen: opts.unseen };
  const parsers = fileParsers(app, spaceId, opts.user);
  const order = app.config.documents.parserOrder ?? [];
  const name = basename(new URL(url).pathname);
  const parser = pickParser(parsers.list, order, name, !!importer || builtinFile(name), undefined, url);
  if (!parser) {
    if (importer) return importer.import(app, spaceId, url, { userId: opts.user, depth: opts.depth, archive: opts.archive, skip: opts.skip, scope: opts.scope, judge: opts.judge });
    // A document link needs the module's authenticated reader. A plain fetch can return a sign-in page.
    const disabled = registeredExtensions("sourceImporters").find(({ handler }) => handler.match(url));
    if (disabled) throw new HttpError(400, `这个地址需要启用 ${disabled.module} 模块`);
  }
  const res = await fetch(url, { headers: { "user-agent": "omem/0.2 (+personal knowledge capture)" }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new HttpError(502, `抓取失败：HTTP ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  if (parser && (!type.includes("html") || order.includes(parser.id))) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (res.body) for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_INPUT) throw new HttpError(413, "解析输入超过 200 MiB");
      chunks.push(chunk);
    }
    const parsed = await parsers.parse(parser.id, { name: name || url, url, mimeType: type, bytes: Buffer.concat(chunks) });
    return bringIn(app, { archive: opts.archive, spaceId, kind: "web", uri: url, title: parsed.title ?? url, text: parsed.text,
      meta: { url, parser: parsed.parser, fields: parsed.meta, display: parsed.display } }, by);
  }
  const raw = await res.text();
  const { title, body } = type.includes("html") ? htmlToText(raw) : { title: url, body: raw };
  return bringIn(app, { archive: opts.archive, spaceId, kind: "web", uri: url, title: title || url, text: body, meta: { url } }, by);
}

export async function recordImport(app: App, spaceId: string, label: string, report: ImportReport) {
  await run(app.db, "update spaces set updated_at = ? where id = ?", now(), spaceId);
  return { label, ...report };
}
