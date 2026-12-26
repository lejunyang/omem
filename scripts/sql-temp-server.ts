import { execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, rmSync, renameSync, cpSync, mkdirSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

/** Asks the OS for a currently unused loopback port; the start loop retries if another process takes it first. */
export async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(0, "127.0.0.1", done); });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(done => server.close(() => done()));
  return port;
}
/**
 * Windows has no catchable SIGTERM: a hard-killed parent would leave the server running.
 * This detached watcher stops the cluster and removes its directory once the owning process is gone;
 * it exits on its own when normal cleanup removes the directory.
 */
const WATCHDOG = `const {existsSync}=require("node:fs"),{execFileSync}=require("node:child_process");
const [parent,dir,raw]=process.argv.slice(1),command=JSON.parse(raw);
const alive=()=>{try{process.kill(Number(parent),0);return true;}catch(e){return e.code==="EPERM";}};
const timer=setInterval(()=>{
  if(!existsSync(dir)){clearInterval(timer);return;}
  if(alive())return;
  clearInterval(timer);
  try{if(existsSync(dir+"/"+command.pid)){
    execFileSync(command.exe,command.args,{stdio:"ignore",timeout:20000,windowsHide:true});
  }else if(command.starting && existsSync(dir+"/"+command.starting)){
    process.kill(Number(require("node:fs").readFileSync(dir+"/"+command.starting,"utf8")));
  }}catch{}
  require("node:fs").rm(dir,{recursive:true,force:true,maxRetries:20,retryDelay:100},()=>{});
},250);`;
/**
 * Starts the watchdog through a short-lived intermediate process, so it is no longer a descendant once
 * the intermediate exits and `taskkill /T` on the test runner cannot take it down with the rest of the tree.
 */
const LAUNCHER = `const {spawn}=require("node:child_process");
const [code,...args]=process.argv.slice(1);
const child=spawn(process.execPath,["-e",code,...args],{detached:true,stdio:"ignore",windowsHide:true});
child.unref();`;

/** Windows 初始化慢。模板只含刚初始化的数据，密码在副本上设置。 */
export function copyTemplate(dir: string, kind: string, exe: string, initialize: (dest: string) => void) {
  const root = join(tmpdir(), `omem-${kind}-template-${createHash("sha256").update(resolve(exe)).digest("hex").slice(0, 16)}`);
  const build = join(dir, "build");
  if (!existsSync(root)) {
    mkdirSync(build);
    initialize(join(build, "data"));
    try { renameSync(build, root); } catch (error) { if (!existsSync(root)) throw error; }
  }
  cpSync(join(root, "data"), join(dir, "data"), { recursive: true });
}

interface Shutdown { pid: string; exe: string; args: string[]; starting?: string }
export function ownServer(dir: string, command: Shutdown, env: NodeJS.ProcessEnv = process.env, remove: typeof rmSync | typeof import("node:fs/promises").rm = rmSync) {
  const children = new Set<ChildProcess>();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let stopped = false;
  const handlers = signals.map((signal, n) => {
    const handler = async () => { try { await stop(); } finally { process.exit([130, 143, 129][n]); } };
    process.on(signal, handler);
    return handler;
  });
  function stop() {
    if (stopped) return;
    stopped = true;
    signals.forEach((signal, n) => process.off(signal, handlers[n]));
    for (const child of children) child.kill("SIGTERM");
    const pid = join(dir, command.pid);
    if (existsSync(pid)) execFileSync(command.exe, command.args, { stdio: "pipe", timeout: 20000, windowsHide: true, env });
    return remove(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
  if (process.platform === "win32") {
    try {
      execFileSync(process.execPath, ["-e", LAUNCHER, WATCHDOG, String(process.pid), dir, JSON.stringify(command)], { stdio: "ignore", windowsHide: true, env, timeout: 15000 });
    } catch (error) { stop(); throw error; }
  }
  return { children, stop };
}
