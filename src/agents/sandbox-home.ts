import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { omemInstallDir, sandboxSupport } from "./sandbox.ts";

export type HomeStore = { root: string; identity: string; home: string };
export type HomeOverlay = { home: string; sources: string[]; upper: string; work: string };

export function homeStore(data: string, home: string, identity: string): HomeStore {
  // The upper and work directories must be outside the lower (also when data lives in HOME).
  if (data !== home && !data.startsWith(home + "/")) return { root: join(data, "sandbox-home"), identity, home };
  const base = join("/var/tmp", "omem-home-" + process.getuid?.());
  return { root: join(base, createHash("sha256").update(data).digest("hex")), identity, home };
}

function call<T>(root: string, action: string, input: object = {}): T {
  const r = spawnSync("/usr/bin/python3", ["-I", join(omemInstallDir(), "scripts/sandbox-home.py")], {
    input: JSON.stringify({ root, action, ...input }), encoding: "utf8", timeout: action === "probe" ? 8000 : undefined,
  });
  if (r.status !== 0) throw new Error(r.error?.message ?? (r.stderr.trim() || "身份层操作失败"));
  return JSON.parse(r.stdout) as T;
}

/**
 * Mount points below HOME (a remote desktop's drive folder, a FUSE mount). Inside the sandbox's user
 * namespace they are locked, and the kernel refuses an overlay whose lower layer has one (EINVAL),
 * so HOME is mounted read-only while one is there. They come and go: checked on every run. Paths are
 * relative to HOME.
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

function submountReason(home: string) {
  const mounts = homeSubmounts(home);
  if (!mounts.length) return null;
  return `HOME 下有别的挂载点（${mounts.slice(0, 3).map(p => "~/" + p).join("、")}${mounts.length > 3 ? " 等" : ""}），内核不允许拿它做身份层的底层`;
}

const support = new Map<string, { ok: boolean; reason?: string }>();
export function overlaySupport(store: HomeStore) {
  const box = sandboxSupport();
  if (!box.ok || !box.bwrap) return { ok: false, reason: box.reason ?? "缺少 bubblewrap" };
  const key = box.bwrap + ":" + store.root;
  const known = support.get(key);
  const mounted = known?.ok === false ? null : submountReason(store.home);
  if (mounted) return { ok: false, reason: mounted };
  if (known) return known;
  let result;
  try {
    if (store.root.startsWith(store.home + "/")) throw new Error("身份层目录位于 HOME 内");
    call(store.root, "probe", { bwrap: box.bwrap });
    result = { ok: true };
  } catch (error) { result = { ok: false, reason: (error as Error).message }; }
  support.set(key, result);
  return result;
}

/**
 * Whether a layer can be mounted on this machine at all (the same probe, kept), whatever sits below HOME:
 * a read-only workspace still gets a throwaway one when HOME itself cannot be layered (own-run.ts).
 */
export function layersWork(store: HomeStore) {
  const box = sandboxSupport();
  if (!box.ok || !box.bwrap) return false;
  const key = box.bwrap + ":" + store.root;
  let known = support.get(key);
  if (!known) {
    try {
      if (store.root.startsWith(store.home + "/")) throw new Error("身份层目录位于 HOME 内");
      call(store.root, "probe", { bwrap: box.bwrap });
      known = { ok: true };
    } catch (error) { known = { ok: false, reason: (error as Error).message }; }
    support.set(key, known);
  }
  return known.ok;
}

export function homeLayers(store: HomeStore) {
  return existsSync(store.root) ? call<{ identity: string; bytes: number }[]>(store.root, "list") : [];
}
export function clearHomeLayer(store: HomeStore) {
  if (existsSync(store.root)) call(store.root, "clear", { identity: store.identity });
}

export function openHomeLayer(store: HomeStore, hidden: string[], mounts: string[], ownerDir?: string) {
  const mounted = submountReason(store.home);
  if (mounted) throw new Error(mounted);
  const inside = (p: string) => p.startsWith(store.home + "/");
  const roots = [...new Set(hidden.filter(inside))].sort((a, b) => a.length - b.length);
  const masks = roots.filter(p => !roots.some(q => p.startsWith(q + "/"))).map(p =>
    [relative(store.home, p), !!statSync(p, { throwIfNoEntry: false })?.isDirectory() || mounts.some(q => q.startsWith(p + "/"))]);
  // Real directories in this highest lower layer prevent an old symlink from redirecting a grant.
  const parents = [...new Set(mounts.filter(inside).map(p => relative(store.home, dirname(p))).filter(Boolean))];
  const { run, base } = call<{ run: string; base?: string }>(store.root, "begin", { identity: store.identity, masks, parents, ownerDir });
  return { overlay: { home: store.home, sources: [realpathSync(store.home), ...(base ? [base] : []), join(run, "mask")],
    upper: join(run, "upper"), work: join(run, "work") }, close: () => call<boolean>(store.root, "finish", { identity: store.identity, run }) };
}
