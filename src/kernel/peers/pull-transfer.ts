import { recordIncident } from "../base/diagnostics/incidents.ts";
import { lstatSync } from "node:fs";
import { fields } from "./assets/io.ts";
import { FILE_NAME } from "./secure/file-paths.ts";
import { BaseChanged, inventory, type Inventory } from "./assets/delta.ts";
import type { StagedFiles } from "./assets/store.ts";
import type { ReadContext } from "./secure/import.ts";
import { importArea, Stalled, type Checkpoints } from "./secure/resume.ts";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import type { ReceivedDatabase } from "./pull-snapshot.ts";
import type { PullManifest } from "./pull-repos.ts";
import type { Contents } from "./secure/produce.ts";

export { FILE_NAME } from "./secure/file-paths.ts";
export type ReceivedSnapshot = ReceivedDatabase & { manifest: PullManifest; assets: StagedFiles; inventory?: Inventory; origin?: string };

/** `parts`: what was asked for (none: everything); `reused`: attachments the other side has that were not transferred because this machine has them. */
export type Fetched = { release?: () => void; database?: ReceivedSnapshot; dbDir: string; libraryDir: string; filesDir: string; fetchedFiles: string[]; parts?: PullPart[]; reused?: string[] };

/**
 * What a pull takes besides the database (always: sources, memories, items, runs and the rest).
 * `library`: Wiki pages, agent profiles and skills (Git); `files`: attachments and images, only the
 * ones this machine lacks; `repos`: the repository spaces' checkouts; `runs`: coding workspaces and
 * run artifacts.
 */
export const PULL_PARTS = ["library", "files", "repos", "runs"] as const;
export type PullPart = (typeof PULL_PARTS)[number];
export const PULL_PART_LABELS: Record<PullPart, string> = {
  library: "知识库（Wiki、Agent 档案、技能）",
  files: "附件与图片（只拉本机没有的）",
  repos: "代码仓库",
  runs: "编码工作区与运行产物",
};
/** `strip`: leave out what a merge rebuilds itself (search chunks, code outline). */
/** `since` (with `strip`): only the sources and run events changed after this moment (the other side's clock); the puller has the rest from its last complete pull. */
/** `own`: also what stays with a device otherwise and a backup of it should have (pull-own.ts). */
export type PullSelection = { parts: PullPart[]; strip?: boolean; since?: string; own?: boolean; preview?: boolean };
/**
 * `stallMs`: how long a pull from a device keeps asking again when nothing gets through (default a
 * quarter of an hour); `chunkBytes`: the size of a piece of the snapshot; `retryMs` / `pollMs`: the
 * first wait before asking again, and between looks at a snapshot being made (tests shorten them).
 */
export type FetchOptions = { destination?: string; memoryOnly?: boolean; selection?: PullSelection; log?: (s: string) => void; dryRun?: boolean; haveFile?: (name: string) => boolean; stallMs?: number; chunkBytes?: number; retryMs?: number; pollMs?: number };

export function parseParts(value: string | undefined | null): PullPart[] {
  if (value == null) return [...PULL_PARTS];
  const parts = value.split(",").map((p) => p.trim()).filter(Boolean);
  const bad = parts.filter((p) => !(PULL_PARTS as readonly string[]).includes(p));
  if (bad.length) throw new Error(`不认识的拉取内容：${bad.join("、")}（可选 ${PULL_PARTS.join(", ")}）`);
  return [...new Set(parts)] as PullPart[];
}

export function fileBatches(missing: string[], size = 500) {
  return Array.from({ length: Math.ceil(missing.length / size) }, (_, i) => missing.slice(i * size, i * size + size));
}

type Source = {
  identity: string;
  download(contents: Contents, dir: string, ctx: ReadContext): Promise<ReceivedSnapshot | undefined>;
};

/** The import area is created by the recipient. The working database is encrypted.
 * Files are materialized only after the entire corresponding stream has authenticated. */
async function pullFrom(app: App, source: Source, opts: FetchOptions, code: string): Promise<Fetched> {
  const selection = opts.selection ?? { parts: [...PULL_PARTS] };
  const { dir, release } = importArea({ home: opts.destination ?? app.home });
  const checkpoints: Checkpoints | undefined = !opts.dryRun && selection.parts.includes("files") ? [] : undefined;
  let paused = false;
  const fetched: Fetched = { release, dbDir: dir, filesDir: join(dir, "files"), libraryDir: join(dir, "library"), parts: selection.parts, fetchedFiles: [] };
  try {
    const request = opts.dryRun ? { ...selection, preview: true } : selection;
    const negotiate = request.parts.includes("files") || !request.preview && (request.own || request.parts.length > 0);
    for (let attempt = 0; ; attempt++) {
      const local = negotiate ? await inventory(opts.destination ?? app.home, request, !!attempt) : undefined;
      try {
        fetched.database = await source.download({ selection: request, ...(local && { offer: local.offer }) }, dir, { inventory: local, checkpoints });
        break;
      } catch (error) {
        if (!(error instanceof BaseChanged) || attempt) throw error;
        opts.log?.("本地副本已变化，重新拉取完整文件");
      }
    }
    if (!fetched.database) throw new Error("加密快照里没有数据库");
    fetched.database.origin = source.identity;
    const { assets } = fetched.database;
    if (negotiate && !request.preview) opts.log?.("文件复用 " + assets.stats.blocks + " 块，共 " + assets.stats.reused + " 字节");
    if (!selection.parts.includes("files")) return fetched;
    const needed = new Map<string, number>(), reused: string[] = [];
    for await (const line of fields(assets.read("attachment-list"), 10)) {
      const [name, length, extra] = line.split(" "), size = Number(length);
      if (!FILE_NAME.test(name) || !Number.isSafeInteger(size) || size < 0 || extra !== undefined)
        throw new Error("附件清单不合法");
      const entry = lstatSync(join(opts.destination ?? app.home, "files", name), { throwIfNoEntry: false });
      const present = opts.haveFile?.(name) ?? !!entry;
      if (present && (!entry || entry.isFile() && entry.size === size)) reused.push(name);
      else needed.set(name, size);
    }
    const missing = [...needed.keys()];
    fetched.reused = reused;
    opts.log?.("附件：对方 " + (missing.length + reused.length) + " 个，本机缺 " + missing.length + " 个" + (opts.dryRun ? "（预览，不下载）" : ""));
    if (opts.dryRun || !missing.length) return fetched;
    let done = 0;
    for (const files of fileBatches(missing)) {
      await source.download({ files }, dir, { assets, checkpoints });
      done += files.length;
      if (missing.length > files.length) opts.log?.("  已拉 " + done + "/" + missing.length);
    }
    for await (const file of assets.entries("files")) {
      const name = file.name.slice("files/".length);
      if (needed.get(name) !== file.size) throw new Error("附件大小与清单不符，请重新拉取");
      fetched.fetchedFiles.push(name);
    }
    const got = new Set(fetched.fetchedFiles);
    const absent = missing.filter(name => !got.has(name));
    if (absent.length) throw new Error("附件没有传全，缺少 " + absent.length + " 个，请重新拉取");
    return fetched;
  } catch (e) {
    paused = e instanceof Stalled;
    fetched.database?.db.close();
    release();
    await recordIncident(app, { area: "sync", code, severity: "error", message: String(e) });
    throw e;
  } finally {
    for (const clear of checkpoints ?? []) await clear(paused).catch(() => opts.log?.("密文缓存暂未清理，将在下次拉取时重试"));
  }
}

export async function fetchRemote(app: App, host: string, remoteHome = "~/.omem", opts: FetchOptions = {}) {
  const { sshSource } = await import("./secure/ssh.ts");
  opts.log?.("经 SSH 从 " + host + " 流式拉取加密快照");
  return pullFrom(app, { ...sshSource(host, remoteHome, opts.destination ?? app.home, opts), identity: "ssh/" + host }, opts, "fetch-remote-failed");
}

/** Missing upgrade or snapshot routes must never result in a plaintext download. */
export async function fetchPeer(app: App, peerId: string, opts: FetchOptions = {}) {
  const { download } = await import("./secure/download.ts");
  return pullFrom(app, {
    identity: "peer/" + peerId,
    download: (contents, dir, ctx) => download(app, peerId, contents, dir, opts, ctx),
  }, opts, "fetch-peer-failed");
}
