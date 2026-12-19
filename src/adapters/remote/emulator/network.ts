import { lookup } from "node:dns/promises";
import { isIP, Socket } from "node:net";
import type { WebSocket } from "ws";
import { ownAddresses, privateAddress } from "../../../kernel/agent/egress/egress-proxy.ts";

const dnsName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
export function permitsAddress(host: string, ip: string, fakeDomains: string, local: (ip: string) => boolean) {
  if (local(ip)) return false;
  if (!privateAddress(ip)) return true;
  // For an administrator's DNS-based proxy only. Never accept a literal fake IP from the guest.
  if (!dnsName.test(host) || isIP(host) || !/^198\.18\./.test(ip) || /^198\.18\.0\.[0-3]$/.test(ip)) return false;
  return fakeDomains.toLowerCase().split(",").map(d => d.trim())
    .some(d => dnsName.test(d) && (host === d || host.endsWith("." + d)));
}

async function resolveTarget(host: string) {
  if (!isIP(host) && !dnsName.test(host)) return;
  const local = ownAddresses();
  const addresses = isIP(host) ? [host] : (await lookup(host, { all: true })).map(row => row.address);
  return addresses.find(ip => permitsAddress(host, ip, process.env.OMEM_EMULATOR_FAKE_IP_DOMAINS ?? "", local));
}

// Wisp v1 TCP, limited to web traffic. Resolve once and connect to the checked literal, never re-resolve.
export function relay(ws: WebSocket) {
  const streams = new Map<number, { tcp: Socket; credit: number; queue: Buffer[]; bytes: number }>();
  function packet(kind: number, id: number, body: Buffer) {
    if (ws.readyState !== ws.OPEN) return;
    const head = Buffer.alloc(5);
    head[0] = kind;
    head.writeUInt32LE(id, 1);
    ws.send(Buffer.concat([head, body]));
  }
  function credit(id: number) { packet(3, id, Buffer.from([64, 0, 0, 0])); }
  function end(id: number, reason: number) {
    const st = streams.get(id);
    streams.delete(id);
    st?.tcp.destroy();
    packet(4, id, Buffer.from([reason]));
  }
  function open(id: number, msg: Buffer) {
    if (msg.length < 9 || msg.length > 262 || msg[5] !== 1 || !id || streams.has(id)) return end(id, 0x41);
    const host = msg.toString("utf8", 8).toLowerCase().replace(/\.$/, "");
    const port = msg.readUInt16LE(6);
    if (streams.size >= 64 || (port !== 80 && port !== 443)) return end(id, 0x48);
    const tcp = new Socket();
    const st = { tcp, credit: 64, queue: [] as Buffer[], bytes: 0 };
    streams.set(id, st);
    const finish = (code: number) => { if (streams.get(id) === st) end(id, code); };
    tcp.setTimeout(60000, () => finish(0x43));
    tcp.on("error", () => finish(0x03));
    tcp.on("close", () => finish(0x02));
    tcp.on("data", chunk => {
      if (ws.bufferedAmount > 8 * 1024 * 1024) return finish(0x03);
      packet(2, id, chunk);
    });
    void resolveTarget(host).then(ip => {
      if (streams.get(id) !== st) return;
      if (!ip) return finish(0x48);
      tcp.connect({ host: ip, port });
      for (const chunk of st.queue) tcp.write(chunk);
      st.queue = [];
    }).catch(() => finish(0x42));
  }
  ws.on("message", (msg, binary) => {
    if (!binary || !Buffer.isBuffer(msg) || msg.length < 5 || msg.length > 256 * 1024) return ws.terminate();
    const id = msg.readUInt32LE(1);
    if (msg[0] === 1) return open(id, msg);
    const st = streams.get(id);
    if (!st) return;
    if (msg[0] === 4) {
      streams.delete(id);
      st.tcp.destroy();
    } else if (msg[0] === 2) {
      const data = msg.subarray(5);
      if (st.credit-- <= 0 || st.tcp.writableLength + data.length > 2 * 1024 * 1024) return end(id, 0x03);
      if (st.tcp.pending && !st.tcp.connecting) {
        st.bytes += data.length;
        if (st.bytes > 512 * 1024) return end(id, 0x03);
        st.queue.push(data);
      } else st.tcp.write(data);
      if (st.credit === 32) {
        const refill = () => {
          if (streams.get(id) !== st) return;
          st.credit = 64;
          credit(id);
        };
        if (st.tcp.writableNeedDrain) st.tcp.once("drain", refill);
        else refill();
      }
    }
  });
  ws.once("close", () => {
    for (const { tcp } of streams.values()) tcp.destroy();
    streams.clear();
  });
  credit(0);
}
