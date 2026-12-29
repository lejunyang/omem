import { closeSync, fstatSync, openSync, writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { App } from "../../../core/app.ts";
import { sha256 } from "../../../core/util.ts";
import { peerFetch, syncPeer } from "../peers.ts";
import type { FetchOptions } from "../pull-transfer.ts";
import { recipient, type Envelope } from "./blocks.ts";
import { readSnapshot, type ReadContext } from "./import.ts";
import type { Contents } from "./produce.ts";
import { resumeCache, Stalled, type Partial } from "./resume.ts";

const mb = (n: number) => (n / 1024 ** 2).toFixed(1) + " MB";
const at = (id: string) => "/api/peer/snapshot/" + id;
class Gone extends Error {}
class Refused extends Error {}

async function check(res: Response, creating = false, offer = false) {
  if (res.ok) return res;
  const message = (await res.json().catch(() => ({})) as { error?: string }).error ?? "HTTP " + res.status;
  if (res.status === 404 && !creating) throw new Gone();
  if (offer && res.status === 400) throw new Refused("来源设备未接受文件增量请求，请核对参数并更新两端 omem。加密配对可以继续使用");
  if (creating && [404, 405, 426].includes(res.status)) throw new Refused("对方不支持加密快照，请更新后重新配对");
  if (res.status >= 400 && res.status < 500 && ![408, 429].includes(res.status)) throw new Refused(message);
  throw new Error(message);
}

function retry(opts: FetchOptions) {
  const first = opts.retryMs ?? 5000, limit = opts.stallMs ?? 15 * 60_000;
  return async <T>(what: string, send: () => Promise<T>): Promise<T> => {
    const started = Date.now();
    for (let wait = first; ; wait = Math.min(wait * 2, 60_000)) {
      try { return await send(); }
      catch (error) {
        if (error instanceof Gone || error instanceof Refused) throw error;
        const why = (error as Error).message.slice(0, 160);
        if (Date.now() - started >= limit) throw new Stalled(what + "，超过等待时间：" + why);
        opts.log?.(what + "时断了，稍后接着传（" + why + "）");
        await sleep(wait);
      }
    }
  };
}

async function receive(app: App, peer: string, state: Partial, opts: FetchOptions) {
  const request = retry(opts);
  const url = at(state.id);
  const fd = openSync(state.file, "r+");
  try {
    let offset = fstatSync(fd).size, moved = Date.now(), lastNotice = moved;
    let announced = false;
    const chunk = opts.chunkBytes ?? 32 * 1024 ** 2;
    for (;;) {
      const current = await request("查询快照进度", async () => {
        const info = await check(await peerFetch(app, peer, url, { timeoutMs: 60_000 }));
        return await info.json() as { id: string; state: string; size: number; error?: string };
      });
      if (current.state === "failed") throw new Refused(current.error ?? "加密快照生成失败");
      const size = current.size;
      if (current.id !== state.id || !Number.isSafeInteger(size) || size < offset || !["building", "ready"].includes(current.state))
        throw new Refused("加密快照进度不符，已停止接收");
      if (size && !announced) {
        opts.log?.("分块取加密快照" + (offset ? "，从 " + mb(offset) + " 接着传" : ""));
        announced = true;
      }
      // Do not count time waiting for the producer against a stalled network transfer.
      if (offset < size) moved = Date.now();
      while (offset < size) {
        const end = Math.min(size, offset + chunk) - 1;
        const before = offset;
        let problem = "";
        try {
          const res = await check(await peerFetch(app, peer, url + "/data", {
            headers: { range: "bytes=" + offset + "-" + end }, timeoutMs: 5 * 60_000,
          }));
          if (res.status !== 206 || !res.body || res.headers.get("content-type") !== "application/octet-stream"
            || !res.headers.get("content-range")?.startsWith("bytes " + offset + "-" + end + "/")) {
            await res.body?.cancel();
            throw new Refused("对方未按请求返回加密快照范围");
          }
          for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
            if (offset + part.length > end + 1) throw new Refused("加密快照超出请求范围");
            for (let i = 0; i < part.length;) {
              const written = writeSync(fd, part, i, part.length - i, offset);
              if (!written) throw new Refused("密文缓存写入失败");
              offset += written;
              i += written;
            }
            moved = Date.now();
          }
        } catch (e) {
          if (e instanceof Refused || e instanceof Gone || (e as NodeJS.ErrnoException).code === "ENOSPC") throw e;
          problem = (e as Error).message;
        }
        if (offset === end + 1) continue;
        if (Date.now() - moved > (opts.stallMs ?? 15 * 60_000))
          throw new Stalled("快照传到 " + mb(offset) + " / " + mb(size) + " 后 " + Math.round((Date.now() - moved) / 1000) + " 秒没再收到数据：" + problem);
        if (offset === before || Date.now() - lastNotice > 10_000 || before === 0) {
          opts.log?.("快照传到 " + mb(offset) + " 时断了，接着传");
          lastNotice = Date.now();
        }
        if (offset === before) await sleep(opts.retryMs ?? 5000);
      }
      if (current.state === "ready") return;
      if (Date.now() - moved > 60 * 60_000) throw new Stalled("对方一小时没有生成新的快照块");
      await sleep(opts.pollMs ?? 250);
    }
  } finally { closeSync(fd); }
}

export async function download(app: App, id: string, contents: Contents, dir: string, opts: FetchOptions, ctx: ReadContext = {}) {
  const peer = syncPeer(app, id);
  const log = opts.log ?? (() => {});
  const destination = { home: opts.destination ?? app.home };
  const cache = await resumeCache(destination, JSON.stringify([app.home, peer.pin, sha256(peer.token), contents]), !!opts.memoryOnly, log);
  const create = async () => {
    const to = await recipient();
    const selection = "selection" in contents ? { ...contents.selection, parts: contents.selection.parts.join(","), history: true, offer: contents.offer } : contents;
    const reply = await check(await peerFetch(app, id, "/api/peer/snapshot", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...selection, protocol: 2, publicKey: to.publicKey }), timeoutMs: 60_000,
    }), true, "selection" in contents && !!contents.offer);
    const envelope = await reply.json() as Envelope & { protocol: number };
    if (envelope.protocol !== 2) throw new Refused("对方没有返回加密快照，已停止接收");
    const key = await to.unwrap(envelope).catch(() => { throw new Refused("加密快照的接收密钥不匹配"); });
    try { return await cache.start(envelope.id, key); }
    catch (e) { key.fill(0); throw new Refused("无法创建密文缓存：" + (e as Error).message); }
  };
  for (let round = 0; ; round++) {
    const state = (round === 0 && await cache.previous()) || await retry(opts)("向对方要快照", create);
    let pause = false, held = false;
    const cached = state.done;
    try {
      if (cached) log("复用已验证的密文，继续拉取剩余附件");
      else await receive(app, id, state, opts);
      const result = await readSnapshot(state.file, state.id, state.key, dir, contents, ctx);
      try { held = cache.complete(state, ctx.checkpoints); }
      catch (error) { result?.db.close(); throw error; }
      return result;
    } catch (e) {
      pause = state.kept && e instanceof Stalled;
      if (!(e instanceof Gone) || round >= 2) throw e;
      log("对方的快照已清理，重新要一份");
    } finally {
      if (!held) await cache.clear(state, pause);
      if (!cached && !pause) await peerFetch(app, id, at(state.id), { method: "DELETE", timeoutMs: 10_000 })
        .then(r => r.body?.cancel(), () => {});
    }
  }
}
