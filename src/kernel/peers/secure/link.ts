import { once } from "node:events";
import type { Server } from "node:http";
import type { Duplex } from "node:stream";
import { connect, TLSSocket } from "node:tls";
import type { App } from "../../../core/app.ts";
import { dbAfter, dbEvent } from "../../../core/db.ts";
import { bindDevice, checkDeviceLinks, redeemDevice } from "../../identity/login/device-auth.ts";
import { certificatePin, deviceContext } from "./identity.ts";

export const LINK = "/api/peer/secure";
export const PROTOCOL = "omem-link-2";
const TIMEOUT = 15_000;

// The only plaintext exchange is an HTTP Upgrade. No invitation, credential or application
// request goes out until after TLS has authenticated the pinned certificate.
function line(socket: TLSSocket) {
  return new Promise<string>((ok, fail) => {
    let bytes = "";
    const finished = (error?: Error) => {
      socket.off("data", data).off("close", closed).off("error", finished);
      socket.pause();
      if (error) fail(error);
      else ok(bytes.slice(0, -1));
    };
    const closed = () => finished(new Error("设备在认证完成前断开"));
    const data = (b: Buffer) => {
      bytes += b.toString("latin1");
      if (bytes.length > 90 || bytes.includes("\n") && !bytes.endsWith("\n")) return finished(new Error("设备握手格式错误"));
      if (bytes.endsWith("\n")) finished();
    };
    socket.once("close", closed).once("error", finished).on("data", data);
    socket.resume();
  });
}

export class IdentityError extends Error {}

export async function authenticate(app: App, raw: Duplex, pin: string, proof: { invite: string; previous?: string } | { pair: string }) {
  let socket: TLSSocket | undefined;
  const timer = setTimeout(() => raw.destroy(), TIMEOUT);
  try {
    // Self-issued certificates. Validate the SPKI below instead of trusting machine-wide CAs.
    socket = connect({ socket: raw, secureContext: await deviceContext(app.home), rejectUnauthorized: false });
    socket.on("error", () => socket?.destroy());
    await once(socket, "secureConnect", { signal: AbortSignal.timeout(TIMEOUT) });
    if (certificatePin(socket) !== pin) throw new IdentityError("设备公钥与配对记录不符，已停止连接");
    const response = line(socket);
    socket.write("invite" in proof ? "PAIR " + proof.invite + (proof.previous ? " " + proof.previous : "") + "\n" : "OPEN " + proof.pair + "\n");
    const message = await response;
    if ("invite" in proof) {
      if (!/^BOUND [a-f0-9]{64}$/.test(message) && !/^om_[\w-]{32}$/.test(message)) throw new IdentityError("配对码已经使用、过期或被撤销，请重新生成");
      socket.end();
    } else if (message !== "OK") throw new IdentityError("设备授权已撤销或身份已变更，请重新配对");
    socket.resume();
    return { socket, handle: message };
  } catch (error) {
    socket?.destroy();
    raw.destroy();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export function linkListener(app: App, server: Server) {
  const pending = new Set<Duplex>();
  const sweep = setInterval(() => {
    if (pending.size) dbEvent(() => checkDeviceLinks(app));
  }, 30_000);
  sweep.unref();
  let stopped = false;
  const take = async (raw: Duplex, head: Buffer) => {
    if (stopped || head.length || pending.size >= 256) return void raw.destroy();
    pending.add(raw);
    raw.once("close", () => pending.delete(raw));
    raw.on("error", () => raw.destroy());
    const timer = setTimeout(() => raw.destroy(), TIMEOUT);
    let socket: TLSSocket | undefined;
    try {
      const secureContext = await deviceContext(app.home);
      if (raw.destroyed) return;
      raw.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: " + PROTOCOL + "\r\n\r\n");
      socket = new TLSSocket(raw, { secureContext, isServer: true, requestCert: true, rejectUnauthorized: false });
      socket.on("error", () => socket?.destroy());
      await once(socket, "secure", { signal: AbortSignal.timeout(TIMEOUT) });
      const pin = certificatePin(socket);
      const first = await line(socket);
      if (first.startsWith("PAIR ")) {
        const [, secret, previous] = first.split(" ");
        const handle = await dbAfter(() => redeemDevice(app, secret, pin, previous));
        socket.end((handle ?? "REFUSED") + "\n");
        return;
      }
      const channel = socket;
      if (!first.startsWith("OPEN ") || !await dbAfter(() => bindDevice(app, channel, first.slice(5), pin))) {
        channel.end("REFUSED\n");
        return;
      }
      // Never inherit loopback trust, even on a local reverse proxy or a same-host test.
      Object.defineProperty(channel, "remoteAddress", { configurable: true, value: "0.0.0.0" });
      channel.write("OK\n");
      server.emit("connection", channel);
      channel.resume();
    } catch {
      socket?.destroy();
      raw.destroy();
    } finally { clearTimeout(timer); }
  };
  return {
    take,
    close() {
      stopped = true;
      clearInterval(sweep);
      for (const socket of pending) socket.destroy();
      pending.clear();
    },
  };
}
