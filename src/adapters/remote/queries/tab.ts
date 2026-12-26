import { readFileSync, lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";

// Only the browser started on this exact profile may handle the request. No caller-supplied
// port, tab or script. A background target never renders a response or follows a redirect.
export async function queryTab(dir: string, port: number) {
  const file = join(dir, "DevToolsActivePort");
  const st = lstatSync(file);
  if (!st.isFile() || st.size > 512) throw new Error();
  const [number, path] = readFileSync(file, "utf8").trim().split("\n");
  if (Number(number) !== port || !/^\/devtools\/browser\/[\da-f-]+$/i.test(path)) throw new Error();
  const ws = new WebSocket("ws://127.0.0.1:" + port + path, { handshakeTimeout: 4000, maxPayload: 2 << 20 });
  let id = 0, targetId = "", sessionId = "";
  type Reply = { arguments?: string[]; targetId?: string; sessionId?: string; body?: string; base64Encoded?: boolean };
  const calls = new Map<number, { resolve: (v: Reply) => void; reject: () => void }>();
  const send = (method: string, params: object = {}, session = sessionId) => new Promise<Reply>((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) return reject(new Error());
    calls.set(++id, { resolve, reject: () => reject(new Error()) });
    ws.send(JSON.stringify({ id, method, params, sessionId: session || undefined }));
  });
  type Paused = { requestId: string; request: { url: string; method: string }; responseStatusCode?: number;
    responseErrorReason?: string; responseHeaders?: { name: string; value: string }[] };
  let pending: { url: string; check: () => unknown; resolve: (v: unknown) => void; reject: () => void } | undefined;
  const abort = (requestId: string) => send("Fetch.failRequest", { requestId, errorReason: "Aborted" });
  async function paused(p: Paused) {
    const job = pending;
    const { requestId } = p;
    if (!job || p.request.url !== job.url || p.request.method !== "GET") {
      await abort(requestId).catch(() => {});
      return;
    }
    try {
      await job.check();
      if (p.responseErrorReason) throw new Error();
      if (!p.responseStatusCode) {
        await send("Fetch.continueRequest", { requestId, interceptResponse: true });
        return;
      }
      const type = p.responseHeaders?.find(h => h.name.toLowerCase() === "content-type")?.value ?? "";
      if (p.responseStatusCode !== 200 || !/^application\/(?:[\w.-]+\+)?json\s*(?:;|$)/i.test(type)) throw new Error();
      const result = await send("Fetch.getResponseBody", { requestId });
      const text = result.base64Encoded ? Buffer.from(result.body!, "base64").toString() : result.body!;
      if (Buffer.byteLength(text) > 200_000) throw new Error();
      const data: unknown = JSON.parse(text);
      await abort(requestId);
      pending = undefined;
      job.resolve(data);
    } catch {
      pending = undefined;
      job.reject();
    }
  }
  const timer = setTimeout(() => { void close(); }, 45_000);
  const stopped = () => {
    clearTimeout(timer);
    for (const c of calls.values()) c.reject();
    calls.clear();
    pending?.reject();
  };
  ws.on("error", stopped).on("close", stopped);
  ws.on("message", raw => {
    try {
      const message = JSON.parse(raw.toString());
      if (message.method === "Fetch.requestPaused" && message.sessionId === sessionId) void paused(message.params);
      const call = calls.get(message.id);
      if (call) {
        calls.delete(message.id);
        if (message.error) call.reject();
        else call.resolve(message.result);
      }
    } catch { ws.terminate(); }
  });
  async function close() {
    clearTimeout(timer);
    const end = setTimeout(() => ws.terminate(), 1500);
    if (targetId) await send("Target.closeTarget", { targetId }, "").catch(() => {});
    clearTimeout(end);
    ws.terminate();
    stopped();
  }
  try {
    await new Promise<void>((resolve, reject) => ws.once("open", resolve).once("error", reject).once("close", () => reject(new Error())));
    const launch = await send("Browser.getBrowserCommandLine");
    const actual = launch.arguments?.find(arg => arg.startsWith("--user-data-dir="))?.slice(16);
    if (!actual || realpathSync(actual) !== realpathSync(dir)) throw new Error();
    targetId = (await send("Target.createTarget", { url: "about:blank", background: true })).targetId!;
    sessionId = (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId!;
    await send("Network.setBypassServiceWorker", { bypass: true });
    await send("Network.setCacheDisabled", { cacheDisabled: true });
    await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    return { close, async read(url: string, check: () => unknown) {
      await check();
      return new Promise<unknown>((resolve, reject) => {
        if (pending) return reject(new Error());
        pending = { url, check, resolve, reject: () => reject(new Error()) };
        void send("Page.navigate", { url }).catch(reject);
      });
    } };
  } catch (e) { await close(); throw e; }
}
