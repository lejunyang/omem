import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { SshRequest } from "./ssh-worker.ts";
import type { FetchOptions } from "../pull-transfer.ts";
import { resumeCache, Stalled, type Partial } from "./resume.ts";
import { recipient, type Envelope } from "./blocks.ts";
import { readSnapshot, type ReadContext } from "./import.ts";
import type { Contents } from "./produce.ts";

class Lost extends Error {}
class Gone extends Error {}

const sh = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
let bundled: Promise<string> | undefined;
function exporter() {
  return bundled ??= import.meta.url.endsWith(".ts")
    ? import("./ssh-build.ts").then(m => m.sshSource())
    : Promise.resolve(readFileSync(new URL("ssh-export.js", import.meta.url), "utf8"));
}

/** Standalone SSH pull. Only the fixed program is sent on stdin. Options are data,
 * passed separately, and the returned stream is already encrypted to this pull. */
export function sshSource(host: string, remoteHome: string, destination: string, opts: FetchOptions) {
  if (!/^[A-Za-z0-9_.@:-]+$/.test(host) || host.startsWith("-")) throw new Error("主机名不合法");
  const home = remoteHome === "~/.omem" ? "$HOME/.omem" : sh(remoteHome);
  const prelude = 'set -eu\nH=' + home + '; test -f "$H/omem.db" || exit 3\n';
  const node = String.raw`N=$(sed -n 's/.*"interpreter": *"\([^"]*\)".*/\1/p' "$H/service/ecosystem.json" 2>/dev/null | head -1); [ -x "$N" ] || N=node`;
  const read = async (command: string, text: string, consume: (input: AsyncIterable<Buffer>) => Promise<void>) => {
    const child = spawn("ssh", ["-o", "BatchMode=yes", host, prelude + command], { stdio: ["pipe", "pipe", "ignore"] });
    child.stdin.on("error", () => child.kill());
    const exited = new Promise<number | null>(resolve => {
      child.on("error", () => resolve(null));
      child.on("close", resolve);
    });
    child.stdin.end(text);
    try {
      await consume(child.stdout);
      const code = await exited;
      if (code === 3) throw new Error("SSH 对端没有 omem 数据库");
      if (code === 255) throw new Lost("SSH 连接失败，请检查地址、主机公钥和登录权限");
      if (code !== 0) throw new Error("SSH 导出失败，请检查远端 Node 版本、数据目录和文件权限");
    } finally { if (child.exitCode === null) child.kill(); }
  };
  const ask = async (request: SshRequest, consume: (input: AsyncIterable<Buffer>) => Promise<void>) => {
    // Inventories go through stdin, never argv. The remote command is fixed.
    const args = Buffer.from(JSON.stringify(request)).toString("base64url");
    const cmd = node + '\n"$N" --no-warnings --input-type=module - "$H"';
    return read(cmd, "process.argv.push(" + JSON.stringify(args) + ");\n" + await exporter(), consume);
  };
  return {
    async download(contents: Contents, dir: string, ctx: ReadContext) {
      const log = opts.log ?? (() => {});
      const cache = await resumeCache({ home: destination }, JSON.stringify(["ssh", host, remoteHome, contents]), !!opts.memoryOnly, log);
      let state: Partial | null = await cache.previous();
      let pause = false, held = false, resumable = true, lastProgress = Date.now(), lost = 0;
      const receive = async (previous: Partial | null) => {
        const offset = previous ? statSync(previous.file).size : 0;
        const to = previous ? null : await recipient();
        const request: SshRequest = previous ? { op: "continue", id: previous.id, offset }
          : { op: "new", publicKey: to!.publicKey, contents };
        let header = "", started = false, size: number | null = null, bytes = offset;
        let fd: number | undefined;
        try {
          await ask(request, async input => {
            for await (let chunk of input) {
              if (!started) {
                const cut = chunk.indexOf(10);
                header += chunk.subarray(0, cut < 0 ? chunk.length : cut).toString("ascii");
                if (header.length > 1024) throw new Error("SSH 快照头过长");
                if (cut < 0) continue;
                const info = JSON.parse(header) as Envelope & { gone?: boolean; size: number | null; offset: number };
                if (previous && info.gone) throw new Gone();
                if (info.offset !== offset || previous && (info.id !== previous.id || info.size == null)
                  || info.size !== null && (!Number.isSafeInteger(info.size) || info.size < offset)) throw new Error("SSH 快照范围不符");
                resumable = info.size !== null;
                size = info.size;
                if (!resumable) log("SSH 来源目录不可写或只做预览，本次使用加密流，断线后从头下载");
                if (to) {
                  const key = await to.unwrap(info);
                  try { state = await cache.start(info.id, key); }
                  catch (e) { key.fill(0); throw e; }
                }
                fd = openSync(state!.file, "r+");
                if (offset) log("SSH 从密文第 " + offset + " 字节继续");
                started = true;
                chunk = chunk.subarray(cut + 1);
              }
              if (size !== null && bytes + chunk.length > size) throw new Error("SSH 快照超出范围");
              for (let i = 0; i < chunk.length;) {
                const n = writeSync(fd!, chunk, i, chunk.length - i, bytes);
                if (!n) throw new Error("SSH 密文写入失败");
                i += n;
                bytes += n;
                lastProgress = Date.now();
              }
            }
          });
          if (!started) throw new Lost("SSH 没有返回快照头");
          if (size !== null && bytes !== size) throw new Lost("SSH 快照未传完");
        } finally { if (fd !== undefined) closeSync(fd); }
      };
      const saved = state?.done;
      try {
        if (!saved) for (;;) {
          try { await receive(state); break; }
          catch (error) {
            if (error instanceof Gone && state && lost++ < 2) {
              await cache.clear(state);
              state = null;
              log("SSH 断点过期，重新取加密快照");
              continue;
            }
            if (!(error instanceof Lost) || !state || !resumable) throw error;
            if (Date.now() - lastProgress >= (opts.stallMs ?? 15 * 60_000)) {
              pause = state.kept;
              throw new Stalled("SSH 快照长时间没有进展，已停止本次拉取");
            }
            log("SSH 连接中断，稍后从已收到的字节继续");
            await sleep(opts.retryMs ?? 5000);
          }
        }
        if (!state) throw new Error("SSH 没有返回快照");
        const result = await readSnapshot(state.file, state.id, state.key, dir, contents, ctx);
        try { held = cache.complete(state, ctx.checkpoints); }
        catch (error) { result?.db.close(); throw error; }
        return result;
      } finally {
        if (state && !held) await cache.clear(state, pause);
        if (state && !pause && resumable && !saved)
          await ask({ op: "done", id: state.id }, async input => { for await (const _ of input) { /* drain */ } })
            .catch(() => log("SSH 来源端暂时连不上，密文将在过期后清理"));
      }
    },
  };
}
