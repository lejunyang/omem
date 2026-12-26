import { on, once } from "node:events";
import WebSocket from "ws";
import type { App } from "../../../core/app.ts";
import { HttpError, untilAbort } from "../../../core/util.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { leaseBrowserLogin } from "../../../kernel/agent/credentials/browser/grants.ts";

type Prepared = Awaited<ReturnType<typeof leaseBrowserLogin>>;
const failed = () => new HttpError(409, "没能安全地打开专用浏览器，请重新打开");

/** Use the host-verified page socket before any navigation. No credential goes through the page,
 * the agent's command stream or the viewer. Refuse redirects, extra frames and partial installs. */
export async function applyBrowserLogin(socket: WebSocket, prepared: Prepared) {
  const { lease, origin, cookies } = prepared;
  const signal = AbortSignal.any([lease.signal, AbortSignal.timeout(10_000)]);
  let next = 200;
  const request = async (method: string, params: unknown = {}) => {
    const id = ++next;
    if (!await lease.valid() || socket.readyState !== WebSocket.OPEN) throw failed();
    return untilAbort(signal, async () => {
      // A single WebSocket read can contain several events followed by our reply.
      const replies = on(socket, "message", { signal, close: ["close"] });
      try {
        socket.send(JSON.stringify({ id, method, params }));
        for await (const [data] of replies) {
          const reply = JSON.parse(data.toString());
          if (reply.id !== id) continue;
          if (reply.error || !reply.result || !await lease.valid()) throw failed();
          return reply.result;
        }
        throw failed();
      } finally { await replies.return?.(); }
    });
  };
  try {
    const { frameTree } = await request("Page.getFrameTree");
    if (frameTree?.frame?.url !== "about:blank" || frameTree.childFrames?.length) throw failed();
    await request("Network.setCookies", { cookies: cookies.map(({ expiresAt, ...cookie }) => ({
      ...cookie, url: origin + "/", secure: true, httpOnly: true,
      ...(expiresAt !== undefined && { expires: expiresAt / 1000 }),
    })) });
  } catch { throw failed(); }
  finally { cookies.length = 0; }
}

export async function prepareManualLogin(app: App, user: string, profile: string) {
  const end = new AbortController();
  const prepared = await leaseBrowserLogin(app, user, profile, end.signal);
  return {
    lease: prepared.lease,
    end: () => end.abort(),
    async install(port: number, page: string) {
      if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-zA-Z0-9_-]{1,128}$/.test(page)) throw failed();
      const socket = new WebSocket("ws://127.0.0.1:" + port + "/devtools/page/" + page, { handshakeTimeout: 5000, maxPayload: 1 << 20 });
      socket.on("error", () => {});
      try {
        await once(socket, "open", { signal: prepared.lease.signal });
        await applyBrowserLogin(socket, prepared);
        await audit(app, user, "credentials.browser.open", profile, { source: "remote" });
      } catch { throw failed(); }
      finally { prepared.cookies.length = 0; socket.terminate(); }
    },
  };
}
