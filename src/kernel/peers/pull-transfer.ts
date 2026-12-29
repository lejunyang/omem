import { recordIncident } from "../base/diagnostics/incidents.ts";
import { mkdirSync, readdirSync } from "node:fs";
import { importArea } from "./secure/resume.ts";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import type { ReceivedDatabase } from "./pull-snapshot.ts";
import type { PullManifest } from "./pull-repos.ts";
import type { Contents } from "./secure/produce.ts";

type ReceivedSnapshot = ReceivedDatabase & { manifest: PullManifest };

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

/** Stored attachment names (content-addressed); anything else in a request is refused. */
export const FILE_NAME = /^[a-f0-9]{16}\.[a-z0-9]+$/;

export function fileBatches(missing: string[], size = 500) {
  return Array.from({ length: Math.ceil(missing.length / size) }, (_, i) => missing.slice(i * size, i * size + size));
}

type Source = {
  names(): Promise<string[]>;
  download(contents: Contents, dir: string): Promise<ReceivedSnapshot | undefined>;
};

/** The import area is created by the recipient. The database is attached in memory.
 * Files are materialized only after the entire corresponding stream has authenticated. */
async function pullFrom(app: App, source: Source, opts: FetchOptions, code: string): Promise<Fetched> {
  const selection = opts.selection ?? { parts: [...PULL_PARTS] };
  const { dir, release } = importArea({ home: opts.destination ?? app.home });
  const fetched: Fetched = { release, dbDir: dir, filesDir: join(dir, "files"), libraryDir: join(dir, "library"), parts: selection.parts, fetchedFiles: [] };
  try {
    fetched.database = await source.download({ selection: opts.dryRun ? { ...selection, preview: true } : selection }, dir);
    if (!fetched.database) throw new Error("加密快照里没有数据库");
    mkdirSync(fetched.filesDir, { recursive: true, mode: 0o700 });
    if (!selection.parts.includes("files")) return fetched;
    const names = [...new Set((await source.names()).filter(name => FILE_NAME.test(name)))];
    const missing: string[] = [], reused: string[] = [];
    for (const name of names) (opts.haveFile?.(name) ? reused : missing).push(name);
    fetched.reused = reused;
    opts.log?.("附件：对方 " + names.length + " 个，本机缺 " + missing.length + " 个" + (opts.dryRun ? "（预览，不下载）" : ""));
    if (opts.dryRun || !missing.length) return fetched;
    let done = 0;
    for (const files of fileBatches(missing)) {
      await source.download({ files }, dir);
      done += files.length;
      if (missing.length > files.length) opts.log?.("  已拉 " + done + "/" + missing.length);
    }
    fetched.fetchedFiles = readdirSync(fetched.filesDir);
    const got = new Set(fetched.fetchedFiles);
    const absent = missing.filter(name => !got.has(name));
    if (absent.length) throw new Error("附件没有传全，缺少 " + absent.length + " 个，请重新拉取");
    return fetched;
  } catch (e) {
    fetched.database?.db.close();
    release();
    await recordIncident(app, { area: "sync", code, severity: "error", message: String(e) });
    throw e;
  }
}

export async function fetchRemote(app: App, host: string, remoteHome = "~/.omem", opts: FetchOptions = {}) {
  const { sshSource } = await import("./secure/ssh.ts");
  opts.log?.("经 SSH 从 " + host + " 流式拉取加密快照");
  return pullFrom(app, sshSource(host, remoteHome), opts, "fetch-remote-failed");
}

/** Missing upgrade or snapshot routes must never result in a plaintext download. */
export async function fetchPeer(app: App, peerId: string, opts: FetchOptions = {}) {
  const { download, attachmentNames } = await import("./secure/download.ts");
  return pullFrom(app, {
    download: (contents, dir) => download(app, peerId, contents, dir, opts),
    names: () => attachmentNames(app, peerId, opts),
  }, opts, "fetch-peer-failed");
}
