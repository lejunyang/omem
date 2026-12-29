import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Duplex } from "node:stream";
import type { App } from "../../../core/app.ts";
import { findPeer, listPeers, savePeers, type Peer } from "../peers.ts";
import { authenticate, IdentityError, LINK, PROTOCOL } from "./link.ts";

export type BoundPeer = Peer & { pin: string };

function upgrade(path: string, timeout: number, via?: { stream: Duplex; handle?: string }): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const u = new URL(path);
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) throw new Error("设备地址不支持");
    const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, {
      headers: { connection: "Upgrade", upgrade: PROTOCOL, ...(via?.handle ? { authorization: "Bearer " + via.handle } : {}) },
      ...(via ? { createConnection: () => via.stream } : { agent: false }),
    });
    const timer = setTimeout(() => req.destroy(new Error("连接设备超时")), timeout);
    const done = () => clearTimeout(timer);
    req.once("close", done);
    req.once("upgrade", (r, stream, head) => {
      done();
      if (head.length || r.headers.upgrade !== PROTOCOL) {
        stream.destroy();
        return reject(new Error("设备没有接受加密连接"));
      }
      resolve(stream);
    });
    req.once("response", res => {
      done();
      res.resume();
      reject(new Error("设备不支持加密连接（HTTP " + res.statusCode + "），请更新设备并检查代理是否支持 Upgrade"));
    });
    req.on("error", reject);
    req.end();
  });
}

export async function connectDevice(app: App, p: BoundPeer, opts: { invite?: string; previous?: string; timeoutMs?: number; hops?: number } = {}) {
  const hops = opts.hops ?? 0;
  if (hops > 4) throw new Error("设备转发层数过多");
  const prove = (stream: Duplex) => authenticate(app, stream, p.pin, opts.invite ? { invite: opts.invite, previous: opts.previous } : { pair: p.token });
  const timeout = Math.max(1, Math.min(opts.timeoutMs ?? 10_000, 20_000));
  if (p.via) {
    const middle = findPeer(app, p.via);
    if (!middle?.pin) throw new Error("请先用新版配对码添加中转设备 " + p.via);
    const { socket } = await connectDevice(app, { ...middle, pin: middle.pin }, { hops: hops + 1, timeoutMs: timeout });
    const stream = await upgrade("http://relay/api/peers/" + encodeURIComponent(p.id) + LINK, timeout, { stream: socket, handle: middle.token });
    return prove(stream);
  }
  let why = "没有可用地址";
  for (const url of new Set([p.url, ...p.urls ?? []].filter(Boolean))) {
    try {
      const result = await prove(await upgrade(url + LINK, timeout));
      if (url !== p.url) {
        p.url = url;
        if (!opts.invite) {
          const peers = listPeers(app);
          const saved = peers.find(x => x.id === p.id && x.token === p.token && x.pin === p.pin);
          if (saved) {
            saved.url = url;
            savePeers(app, peers);
          }
        }
      }
      return result;
    } catch (e) {
      if (e instanceof IdentityError) throw e;
      why = (e as Error).message;
    }
  }
  if (p.back?.pin === p.pin && !opts.invite) {
    const { openBack } = await import("../peer-back.ts");
    const socket = await openBack(app, p.id);
    return prove(await upgrade("http://reverse" + LINK, timeout, { stream: socket }));
  }
  throw new Error("连不上设备 " + p.id + " 的加密通道：" + why);
}
