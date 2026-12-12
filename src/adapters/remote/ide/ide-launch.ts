/**
 * Run as `node ide-launch.js <spec>` by ide-process.ts, never imported: starts serve-web detached
 * (its own session and process group, output to its log file), prints its pid and exits, so
 * serve-web is not a child of omem and outlives omem's restarts. The spec is base64url JSON
 * `{ file, args, cwd, log }`; the environment is this process's own.
 */
import { spawn } from "node:child_process";
import { openSync } from "node:fs";

const spec = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64url").toString("utf8")) as { file: string; args: string[]; cwd: string; log: string };
const log = openSync(spec.log, "w", 0o600);
// resolveCommand runs a .cmd through cmd.exe itself; the arguments are omem's (paths, a hex token).
const child = spawn(spec.file, spec.args, { cwd: spec.cwd, detached: true, windowsHide: true, stdio: ["ignore", log, log] });
child.once("error", (e) => {
  process.stderr.write(e.message);
  process.exit(1);
});
child.once("spawn", () => {
  process.stdout.write(String(child.pid), () => process.exit(0));
  child.unref();
});
