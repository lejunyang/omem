import { Agent } from "undici";
import type { App } from "../../../core/app.ts";
import { connectDevice, type BoundPeer } from "./connect.ts";
import { IdentityError } from "./link.ts";

/** One dispatcher per request: no pooling across devices, pairings or revocations. */
export async function deviceFetch(app: App, peer: BoundPeer, path: string, init: RequestInit & { timeoutMs?: number }, hops: number) {
  const headers = new Headers(init.headers);
  headers.set("authorization", "Bearer " + peer.token);
  headers.set("x-omem-hops", String(hops));
  const { timeoutMs = 120_000, ...options } = init;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  const attempt = async (p: BoundPeer) => {
    const dispatcher = new Agent({
      connections: 1, pipelining: 0, headersTimeout: timeoutMs, bodyTimeout: timeoutMs,
      connect(_target, done) {
        connectDevice(app, p, { timeoutMs, hops }).then(({ socket }) => {
          if (signal.aborted) socket.destroy();
          done(null, socket);
        }, error => done(error, null));
      },
    });
    try {
      const opts = { ...options, headers, signal, dispatcher, redirect: "manual" as const };
      // The URL only labels the origin. The connector above picks the address, always after verifying the key.
      const target = p.url || p.via ? "device" : "reverse";
      return await fetch("https://" + target + ".invalid" + path, opts);
    } finally {
      void dispatcher.close();
    }
  };
  try { return await attempt(peer); }
  catch (error) {
    const cause = (error as Error).cause ?? error;
    if (cause instanceof IdentityError) return Response.json({ error: cause.message }, { status: 401 });
    if (signal.aborted) throw cause;
    if (peer.url && peer.back?.pin === peer.pin && path === "/api/peer/exec") {
      // Work queries are reads and a repeated submission/cancellation refers to the same key.
      const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
      if (body?.command === "work-info" || (typeof body?.args?.key === "string" && /^work-(accept|cancel|status)$/.test(body.command)))
        return attempt({ ...peer, url: "", urls: [], via: undefined });
    }
    throw new Error("连不上设备 " + peer.id + "：" + (cause as Error).message, { cause });
  }
}
