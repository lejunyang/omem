// Read the host installation once per launch. Wrappers and the local Git binary are
// read-only mounts; private credentials remain masked independently of these entry points.
import { accessSync, closeSync, constants, openSync, readSync, existsSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { commandMountHandlers } from "./channel-points.ts";

function entryHeader(file: string) {
  const fd = openSync(file, "r");
  try {
    const bytes = Buffer.alloc(2048);
    return bytes.subarray(0, readSync(fd, bytes, 0, bytes.length, 0)).toString();
  } finally { closeSync(fd); }
}

function pythonPackages(file: string, module: string) {
  const lib = join(dirname(dirname(file)), "lib");
  if (!existsSync(lib)) return [];
  return readdirSync(lib).filter(dir => /^python3(?:\.\d+)?$/.test(dir)).flatMap(dir =>
    ["site-packages", "dist-packages"].map(folder => join(lib, dir, folder, module))).filter(root =>
    existsSync(join(root, "__main__.py")));
}

export const sandboxGate = (dir?: string): dir is string => !!dir?.endsWith("/bin/sandbox/bin/guarded");

/**
 * The paths `commandMounts` mounts over (a bind's destination, a hidden package directory). A read-only data
 * view (sandbox-view.ts) must list the ones under the data directory, or bubblewrap has no mount point there.
 */
export function mountTargets(args: string[]) {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--tmpfs") out.push(args[++i]);
    else if (args[i] === "--ro-bind") out.push(args[(i += 2)]);
  }
  return out;
}

/**
 * `visible`: whether a folder is there in the sandbox at all (not under a hidden one, or mounted back). A
 * PATH folder rebuilt by `relinkMultiName` is only rebuilt where the run would see it anyway.
 */
export function commandMounts(guarded: string | undefined, path: string | undefined, visible: (dir: string) => boolean = () => true) {
  if (!sandboxGate(guarded)) return [];
  const binds = new Map<string, string>([["/tmp/.omem-programs/node", process.execPath]]);
  const packages = new Set<string>();
  const names = readdirSync(guarded);
  /** A program that answers to many names, moved aside for dispatch.mjs: its real path → where its copy runs. */
  const multiName = new Map<string, string>();
  const inPlace = new Map<string, { dispatcher: boolean }>();
  for (const name of names) {
    const wrapper = join(guarded, name);
    if (name === "lark-cli") {
      const handler = commandMountHandlers().find(entry => entry.command === name);
      if (!handler) throw new Error("未安装 @larksuite/cli；请重新安装 omem 依赖");
      const { root, binary, script } = handler.installation();
      packages.add(root);
      binds.set(binary, wrapper);
      binds.set(script, wrapper);
    }
    for (const dir of (path ?? "").split(":").filter(isAbsolute)) {
      const link = join(dir, name);
      if (!existsSync(link)) continue;
      const target = realpathSync(link);
      if (target === realpathSync(wrapper) || !statSync(target).isFile()) continue;
      try { accessSync(target, constants.X_OK); } catch { continue; }
      const header = entryHeader(target);
      const dispatcher = !header.startsWith("#!") && basename(target) !== name;
      // Run in place when the gate allows it: local git, aad on a display the run started itself (wrapper.ts).
      // The program itself, not a tool manager's shim: the shim would exec the program's own path, the gate's here.
      if ((name === "git" || name === "aad") && (!inPlace.has(name) || inPlace.get(name)!.dispatcher && !dispatcher)) {
        inPlace.set(name, { dispatcher });
        binds.set("/tmp/.omem-programs/" + name, target);
      }
      if (target.endsWith(".py") || /^#![^\n]*python/.test(header)) {
        const stub = join(guarded, "..", name + ".py");
        binds.set(target, stub);
        const entry = /\nfrom ([a-zA-Z_]\w*)(?:\.\w+)* import main\b/.exec(header);
        for (const root of pythonPackages(target, entry?.[1] ?? name.replaceAll("-", "_"))) {
          packages.add(root);
          binds.set(join(root, "__main__.py"), stub);
        }
      } else if (dispatcher) {
        // A single executable may dispatch many PATH names (a tool manager or BusyBox).
        const key = createHash("sha256").update(target).digest("hex");
        binds.set("/tmp/.omem-programs/native/" + key, target);
        binds.set(target, join(guarded, "..", "dispatch.mjs"));
        multiName.set(target, "/tmp/.omem-programs/native/" + key);
      } else binds.set(target, wrapper);
      if (!target.includes("/node_modules/")) continue;
      // Only hide the owning package if its manifest identifies this very entry point.
      for (let root = dirname(target); root.includes("/node_modules/"); root = dirname(root)) {
        const manifest = join(root, "package.json");
        if (!existsSync(manifest)) continue;
        if (statSync(manifest).size > 1024 * 1024) break;
        const info = JSON.parse(readFileSync(manifest, "utf8"));
        const entry = typeof info.bin === "string" ? info.bin : info.bin?.[name];
        if (typeof entry === "string" && existsSync(join(root, entry)) && realpathSync(join(root, entry)) === target) packages.add(root);
        break;
      }
    }
  }
  // The rebuilt folders go first: a bind below may land inside one of them.
  return [...relinkMultiName(path, multiName, new Set(names), visible), ...[...packages].flatMap(root => ["--tmpfs", root]),
    ...[...binds].flatMap(([dest, source]) => ["--ro-bind", source, dest])];
}

/**
 * A program that answers to many names (a tool manager's shims, BusyBox) runs, for a name that is not
 * guarded, as its copy under /tmp/.omem-programs/native: its own path holds dispatch.mjs. Such a program
 * often looks on PATH for the next program of the same name and skips itself by comparing paths; through
 * the dispatcher every link of that name still leads to the dispatcher, so it found "another" one, ran it,
 * and looped until the call timed out. So each PATH folder with such links is rebuilt: the names that are
 * not guarded link straight to the copy (which then is itself), the guarded ones and everything else stay
 * as they are. Worked out from the guarded names and PATH at each launch: nothing to list by hand.
 */
function relinkMultiName(path: string | undefined, multiName: Map<string, string>, guarded: Set<string>, visible: (dir: string) => boolean) {
  if (!multiName.size) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const dir of (path ?? "").split(":").filter(isAbsolute)) {
    let real: string;
    try { real = realpathSync(dir); } catch { continue; }
    if (seen.has(real) || !visible(real)) continue;
    seen.add(real);
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(real, { withFileTypes: true }); } catch { continue; }
    // A system folder of thousands of programs is left alone.
    if (entries.length > 2000) continue;
    const ops: string[] = [];
    let relinked = false;
    for (const entry of entries) {
      const file = join(real, entry.name);
      if (!entry.isSymbolicLink()) { ops.push("--ro-bind", file, file); continue; }
      let copy: string | undefined;
      try { copy = multiName.get(realpathSync(file)); } catch { /* a broken link stays broken */ }
      if (copy && !guarded.has(entry.name)) { relinked = true; ops.push("--symlink", copy, file); }
      else ops.push("--symlink", readlinkSync(file), file);
    }
    if (relinked) out.push("--tmpfs", real, ...ops);
  }
  return out;
}
