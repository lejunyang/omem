import { spawn } from "node:child_process";
import { createWriteStream, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { recipient, type Envelope } from "./blocks.ts";
import { readSnapshot } from "./import.ts";
import type { Contents } from "./produce.ts";

const sh = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
let bundled: Promise<string> | undefined;
function exporter() {
  return bundled ??= import.meta.url.endsWith(".ts")
    ? import("./ssh-build.ts").then(m => m.sshSource())
    : Promise.resolve(readFileSync(new URL("ssh-export.js", import.meta.url), "utf8"));
}

/** Standalone SSH pull. Only the fixed program is sent on stdin. Options are data,
 * passed separately, and the returned stream is already encrypted to this pull. */
export function sshSource(host: string, remoteHome: string) {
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
      if (code === 255) throw new Error("SSH 连接失败，请检查地址、主机公钥和登录权限");
      if (code !== 0) throw new Error("SSH 导出失败，请检查远端 Node 版本、数据目录和文件权限");
    } finally { if (child.exitCode === null) child.kill(); }
  };
  return {
    async names() {
      const parts: Buffer[] = [];
      await read('if [ -d "$H/files" ]; then ls -1 "$H/files"; fi', "", async input => {
        for await (const data of input) parts.push(data);
      });
      return Buffer.concat(parts).toString("utf8").split("\n").filter(Boolean);
    },
    async download(contents: Contents, dir: string) {
      const to = await recipient();
      const args = Buffer.from(JSON.stringify(contents)).toString("base64url");
      const cmd = node + '\n"$N" --no-warnings --input-type=module - "$H" ' + to.publicKey + " " + args;
      const file = join(dir, "download.enc");
      let header = "", received = false;
      try {
        await read(cmd, await exporter(), async input => {
          await pipeline(input, async function* (chunks) {
            for await (const chunk of chunks) {
              if (received) yield chunk;
              else {
                const cut = chunk.indexOf(10);
                header += chunk.subarray(0, cut < 0 ? chunk.length : cut).toString("ascii");
                if (header.length > 1024) throw new Error("SSH 快照头过长");
                if (cut >= 0) {
                  received = true;
                  yield chunk.subarray(cut + 1);
                }
              }
            }
          }, createWriteStream(file, { flags: "wx", mode: 0o600 }));
        });
        if (!received) throw new Error("SSH 没有返回快照");
        const envelope = JSON.parse(header) as Envelope;
        const key = await to.unwrap(envelope);
        try { return await readSnapshot(file, envelope.id, key, dir, contents); }
        finally { key.fill(0); }
      } finally { rmSync(file, { force: true }); }
    },
  };
}
