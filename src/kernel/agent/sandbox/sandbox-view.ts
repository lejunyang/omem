import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { SandboxData } from "./sandbox-data.ts";
import { omemInstallDir } from "./sandbox.ts";

function directoryId(dir: string) {
  try {
    const st = lstatSync(dir, { bigint: true });
    if (st.isDirectory()) return `${st.dev}:${st.ino}:${st.ctimeNs}`;
  } catch { /* A missing or unverifiable directory must stay untouched. */ }
}

export function openDataView(view: SandboxData | { data: string; socketsHidden: true }, paths: string[], links?: {path: string; target: string}[], hostedDir?: string) {
  const mounts = paths.filter(p => p.startsWith(view.data + "/")).map(p =>
    [p.slice(view.data.length), statSync(p, { throwIfNoEntry: false })?.isFile() ? "file" : "dir"]);
  const input = JSON.stringify({ ...view, hosted: !!hostedDir, mounts, links: (links ?? []).filter(l => l.path.startsWith(view.data + "/")).map(l => [l.path.slice(view.data.length), l.target]) });
  // Linux can recycle a mount ID immediately after auto_unmount. Give this view its own source name.
  const source = "omem-view-" + randomUUID();
  const dir = hostedDir ?? mkdtempSync("/tmp/omem-data-view-");
  if (hostedDir) mkdirSync(dir, { mode: 0o700 });
  const created = directoryId(dir);
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    try {
      const point = realpathSync.native(dir).replace(/[ \t\n\\]/g, c => "\\" + c.charCodeAt(0).toString(8).padStart(3, "0"));
      const here = readFileSync("/proc/self/mountinfo", "utf8").split("\n").filter(line => line.split(" ", 5)[4] === point);
      if (here.length) {
        if (here.length !== 1 || !here[0].includes(` - fuse.sandbox-view.py ${source} `)) return;
        spawnSync("/bin/fusermount", ["-uz", dir]);
      }
      // The helper may already have unmounted it. Only remove the original, empty directory.
      if (created && directoryId(dir) === created) rmdirSync(dir);
    } catch { /* Don't mask a launch error or interrupt the other child exit handlers. */ }
  }
  try {
    const result = spawnSync("/usr/bin/python3", ["-I", join(omemInstallDir(), "scripts/sandbox-view.py"),
      "-o", "ro,nosuid,nodev,noexec,auto_unmount,subtype=sandbox-view.py,fsname=" + source, dir], {
      input, env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" }, encoding: "utf8", timeout: 10000,
    });
    if (result.status !== 0) throw result.error ?? new Error(result.stderr.trim());
    return { dir, close };
  } catch (error) {
    close();
    throw error;
  }
}
