import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { execFileAsync } from "../../runs/spawner.ts";
import { omemInstallDir, sandboxSupport, type WorkspaceMounts } from "./sandbox.ts";
import { canonical, type OwnSandbox } from "./own-sandbox.ts";

/** `identity`: whose layer and for which session (sandbox-tmp.ts keptFor). `discard`: what the run writes is dropped when it ends, whatever ends it. */
export type HomeStore = { root: string; identity: string; home: string; discard?: boolean; privateWork?: boolean };
/**
 * HOME's layer. With a mount point below HOME, `sources` starts with a stub of HOME's entries instead of
 * HOME, and `parts` layers or binds each entry on top (openHomeLayer).
 */
export type HomeOverlay = { home: string; sources: string[]; upper: string; work: string; parts?: HomePart[]; workspace?: { upper: string; work: string } };
/** A layer of its own on one entry below HOME, or a read-only bind of the real entry (a mount point, a big file). */
export type HomePart = { path: string; sources: string[]; upper: string; work: string } | { path: string; bind: string };

export function homeStore(data: string, home: string, identity: string): HomeStore {
  // The upper and work directories must be outside the lower (also when data lives in HOME).
  if (data !== home && !data.startsWith(home + "/")) return { root: join(data, "sandbox-home"), identity, home };
  const base = join("/var/tmp", "omem-home-" + process.getuid?.());
  return { root: join(base, createHash("sha256").update(data).digest("hex")), identity, home };
}

/** The store of this installation, for what concerns all its layers. */
export const layerStore = (home: string) => homeStore(canonical(home), canonical(homedir()), "");

const script = () => ["-I", join(omemInstallDir(), "scripts/sandbox-home.py")];
function call<T>(root: string, action: string, input: object = {}): T {
  const r = spawnSync("/usr/bin/python3", script(), {
    input: JSON.stringify({ root, action, ...input }), encoding: "utf8", timeout: action === "probe" ? 8000 : undefined,
  });
  if (r.status !== 0) throw new Error(r.error?.message ?? (r.stderr.trim() || "身份层操作失败"));
  return JSON.parse(r.stdout) as T;
}

/**
 * Mount points below HOME (a remote desktop's drive folder, a FUSE mount). Inside the sandbox's user
 * namespace they are locked, and the kernel refuses an overlay whose lower layer has one (EINVAL), so
 * HOME's layer is then split around them (openHomeLayer). They come and go: checked on every run. Paths
 * are relative to HOME.
 */
export function homeSubmounts(home: string, mountinfo = "/proc/self/mountinfo"): string[] {
  let text: string;
  try { text = readFileSync(mountinfo, "utf8"); } catch { return []; }
  const roots = [...new Set([home, existsSync(home) ? realpathSync(home) : home])].map(h => h.replace(/\/+$/, ""));
  const unescape = (p: string) => p.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
  const below = new Set<string>();
  for (const point of text.split("\n").map(line => line.split(" ")[4]).filter(Boolean).map(unescape)) {
    const root = roots.find(r => point.startsWith(r + "/"));
    if (root) below.add(relative(root, point));
  }
  return [...below];
}

/**
 * What a run's HOME looks like with mount points below it, for its opening note: the mount points stay
 * read-only, and the directories holding them (HOME itself among them) are layered entry by entry.
 */
export function splitHomeNote(home: string, hidden: string[] = []) {
  const all = homeSubmounts(home);
  if (!all.length) return null;
  const below = hidden.filter(h => h.startsWith(home + "/"));
  const shown = (rel: string) => !below.some(h => join(home, rel) === h || join(home, rel).startsWith(h + "/"));
  // One inside another is bound with it.
  const mounts = all.filter(m => shown(m) && !all.some(o => m.startsWith(o + "/"))).sort();
  const list = (paths: string[]) => paths.slice(0, 3).join("、") + (paths.length > 3 ? ` 等 ${paths.length} 处` : "");
  const dirs = [...new Set(["", ...mounts.flatMap(m => m.split("/").map((_, i, segs) => segs.slice(0, i).join("/")))])]
    .filter(rel => !rel || shown(rel)).map(rel => rel ? "~/" + rel : "~");
  return (mounts.length ? `HOME 下有挂载点（${list(mounts.map(p => "~/" + p))}），挂载点保持只读；` : "HOME 下的隐藏目录里有挂载点；")
    + `所在目录（${list(dirs)}）逐项分层：其中已有的子目录不能删除或改名，超过 1 MiB 的已有文件只读。`;
}

type OverlaySupport = { ok: boolean; reason?: string; privateWork?: boolean };
const support = new Map<string, OverlaySupport>();
/** Whether a layer can be mounted on this machine at all (probed once per store); mount points below HOME split it instead. */
export function overlaySupport(store: HomeStore): OverlaySupport {
  const box = sandboxSupport();
  if (!box.ok || !box.bwrap) return { ok: false, reason: box.reason ?? "缺少 bubblewrap" };
  const key = box.bwrap + ":" + store.root;
  let known = support.get(key);
  if (!known) {
    try {
      if (store.root.startsWith(store.home + "/")) throw new Error("身份层目录位于 HOME 内");
      const probe = call<{ privateWork: boolean }>(store.root, "probe", { bwrap: box.bwrap });
      known = { ok: true, ...(probe.privateWork && { privateWork: true }) };
    } catch (error) { known = { ok: false, reason: (error as Error).message }; }
    support.set(key, known);
  }
  return known;
}

/** The same probe: a read-only workspace gets a throwaway layer whenever layers work, with or without HOME's (own-run.ts). */
export const layersWork = (store: HomeStore) => overlaySupport(store).ok;

/** The store of runs that may write HOME and keep nothing of it (a lent command, a guest's turn): apart from every session's own layer. */
export const throwawayStore = (store: HomeStore): HomeStore => ({ ...store, root: join(store.root, "throwaway"), discard: true });

/**
 * Package managers' caches, for a backend that puts each command in a sandbox of its own and lets it write only
 * what it is told of. With a layer on HOME, what is written there never reaches the real one.
 */
export const layeredCaches = (box?: { home: string; homeStore?: HomeStore }) =>
  box?.homeStore ? [".npm", ".cache"].map(rel => join(box.home, rel)).filter(path => existsSync(path)) : [];

/** After preflight, the plan is authoritative. A run id alone gives the owner an inbox
 * path, even for a turn that never mounted it. A member's run dirs come from the launch env. */
export function backendWriteDirs(box?: OwnSandbox, workspace?: WorkspaceMounts, env?: NodeJS.ProcessEnv) {
  if (!box) return [...(workspace?.rw ?? []), env?.OMEM_ARTIFACTS, env?.OMEM_RUN_DIR];
  const { rw, runDirs } = box.plan.work;
  return [...rw, runDirs?.runDir, runDirs?.artifactDir, ...layeredCaches(box)];
}

/** What goes over all layers measures and deletes folders: not in the service's own process. */
async function overAll<T>(store: HomeStore, action: string, input: object, none: T): Promise<T> {
  if (!existsSync(store.root)) return none;
  const { stdout } = await execFileAsync("/usr/bin/python3", script(), { input: JSON.stringify({ root: store.root, action, ...input }) });
  return JSON.parse(stdout) as T;
}

/** What each person's sessions keep in HOME, added up. */
export async function homeLayers(store: HomeStore) {
  const people = new Map<string, { identity: string; sessions: number; bytes: number }>();
  for (const { scope, bytes } of await overAll<{ scope: string[]; bytes: number }[]>(store, "list", {}, [])) {
    const sum = people.get(scope[0]) ?? { identity: scope[0], sessions: 0, bytes: 0 };
    people.set(scope[0], { ...sum, sessions: sum.sessions + 1, bytes: sum.bytes + bytes });
  }
  return [...people.values()];
}

/** A person's layers, or those of one session whoever took part in it. A run going on there writes nothing back. */
export const clearHomeLayers = (store: HomeStore, which: { user: string } | { session: [kind: string, id: string] }) =>
  overAll(store, "clear", which, true);

/** As the sessions' private /tmp (sandbox-tmp.ts), with more room: package managers keep their downloads here. */
export const pruneHomeLayers = (store: HomeStore, room = 10 * 1024 ** 3, ageMs = 7 * 86400_000) =>
  overAll(store, "prune", { room, age: ageMs / 1000 }, true);

/**
 * Opens one run's layer over HOME. `view` replaces the real HOME as the lowest layer (a view without sockets).
 * With mount points below HOME the layer is split (scripts/sandbox-home.py split_home): everything hidden
 * or mounted by the plan is left to the plan, the rest of HOME is writable into the same session's layer.
 */
export function openHomeLayer(store: HomeStore, hidden: string[], mounts: string[], ownerDir?: string, view?: string) {
  const inside = (p: string) => p.startsWith(store.home + "/");
  const roots = [...new Set(hidden.filter(inside))].sort((a, b) => a.length - b.length);
  const masks = roots.filter(p => !roots.some(q => p.startsWith(q + "/"))).map(p =>
    [relative(store.home, p), !!statSync(p, { throwIfNoEntry: false })?.isDirectory() || mounts.some(q => q.startsWith(p + "/"))]);
  // Real directories in this highest lower layer prevent an old symlink from redirecting a grant.
  const parents = [...new Set(mounts.filter(inside).map(p => relative(store.home, dirname(p))).filter(Boolean))];
  const real = realpathSync(store.home), lower = view ?? real;
  if (store.discard) mkdirSync(dirname(store.root), { recursive: true, mode: 0o700 });
  const covered = [...masks.map(([rel]) => rel as string), ...mounts.filter(inside).map(p => relative(store.home, p))];
  type Part = { path: string; bind?: true; real?: boolean; sources?: string[]; upper?: string; work?: string };
  const { run, base, split, parts } = call<{ run: string; base?: string; split: boolean; parts: Part[] }>(store.root, "begin",
    { identity: store.identity, masks, parents, ownerDir, discard: store.discard, privateWork: store.privateWork, home: real, submounts: homeSubmounts(store.home), covered, socketsHidden: !!view });
  const at = (rel: string) => join(store.home, rel);
  return { overlay: { home: store.home, sources: [split ? join(run, "skel") : lower, ...(base ? [base] : []), join(run, "mask")],
    ...(store.privateWork && { workspace: { upper: join(run, "workspace-upper"), work: join(run, "workspace-work") } }),
    upper: join(run, "upper"), work: join(run, "work"), parts: parts.map((p): HomePart => p.bind ? { path: at(p.path), bind: join(lower, p.path) }
      : { path: at(p.path), sources: [...(p.real ? [join(lower, p.path)] : []), ...p.sources!], upper: p.upper!, work: p.work! }) },
  close: (discard = false) => call<boolean>(store.root, "finish", { identity: store.identity, run, discard }) };
}
