import { dbEvent } from "../../../core/db.ts";
import type { DesktopViewer } from "../../../kernel/agent/commands/desktop-executor.ts";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import { addRunEvent } from "../../../kernel/agent/run/runs.ts";
import type { App } from "../../../core/app.ts";
import { OWNER } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { launchedGuarded } from "../bridge/browser-guard.ts";
import { closeBrowserAt } from "../profiles.ts";
import { attachAgentPage, closeSession, releaseAgentBrowser } from "../sessions.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { applyBrowserLogin } from "./login.ts";

/** Read Chrome's announcement from the profile chosen by the host for this run.
 * Verify the live target's own launch directory over CDP before attaching assist. */
export async function registerAgentBrowser(app: App, opts: {
  viewer?: DesktopViewer; root: string; profile: string; pageId: string; userId: string; runId: string; spaceId: string;
  /** Called back when the run (its tool token) ends. */
  onRunEnd?: (release: () => void) => () => void;
  /**
   * Someone else's profile lent to this run (lending.ts): its real directory here, and where the executor
   * shows it (what Chrome was started with).
   */
  lent?: { id: string; lender: string; mode: string; dir: string; launchDir: string };
}) {
  if (opts.lent && !opts.viewer) throw new HttpError(403, "借来的浏览器资料只能在沙箱执行器里打开");
  const login = opts.viewer?.login;
  if ((login || opts.profile.startsWith("@")) && (!login || login.profile !== opts.profile ||
      login.root !== opts.root || opts.lent || !await login.lease.valid())) throw new HttpError(403, "无效的专用浏览器资料");
  const dir = opts.lent?.dir ?? join(opts.root, opts.profile);
  const file = join(dir, "DevToolsActivePort");
  if (await realpath(file) !== (opts.lent ? join(opts.lent.dir, "DevToolsActivePort") : join(await realpath(opts.root), opts.profile, "DevToolsActivePort")))
    throw new HttpError(403, "浏览器资料必须属于这次运行");
  const f = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  const buf = Buffer.alloc(512);
  let port: number;
  try {
    if (!(await f.stat()).isFile()) throw new HttpError(409, "浏览器端口记录无效");
    const { bytesRead } = await f.read(buf);
    port = Number(buf.toString("utf8", 0, bytesRead).split("\n")[0]);
  } finally { await f.close(); }
  const launchDir = opts.lent ? opts.lent.launchDir : opts.viewer ? await realpath(dir) : resolve(dir);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new HttpError(409, "浏览器没有公布调试端口");
  const endpoint = await opts.viewer?.endpoint(port);
  const address = endpoint ? "ws+unix://" + endpoint + ":" : "ws://127.0.0.1:" + port;
  const socket = new WebSocket(address + "/devtools/page/" + opts.pageId, { handshakeTimeout: 5000, maxPayload: 1 << 20 });
  let sessionId: string | undefined;
  let launchArgs: string[] = [];
  const ended = () => { if (sessionId) dbEvent(() => closeSession(app, sessionId!)); };
  socket.on("error", ended).on("close", ended);
  try {
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => done(false), 5000);
      const done = (valid: boolean) => {
        clearTimeout(timer);
        socket.off("message", message).off("close", closed);
        if (valid) ok(); else fail(new HttpError(409, "页面已关闭或浏览器的资料目录不匹配"));
      };
      const closed = () => done(false);
      const message = (data: Buffer) => {
        try {
          const response = JSON.parse(data.toString());
          if (response.id === 1) {
            launchArgs = (response.result?.arguments ?? []) as string[];
            done(launchArgs.includes("--user-data-dir=" + launchDir));
          }
        } catch { done(false); }
      };
      socket.on("message", message).once("close", closed).once("open", () =>
        socket.send(JSON.stringify({ id: 1, method: "Browser.getBrowserCommandLine" })));
    });
    // Someone else's run opens browsers only in its sandbox's desktop executor (runner.ts), behind the run's own
    // proxy; one launched any other way is not shown to anyone.
    const guarded = opts.viewer ? opts.userId !== OWNER && launchArgs.includes("--proxy-bypass-list=<-loopback>")
      && launchArgs.some(arg => /^--proxy-server=http:\/\/127\.0\.0\.1:\d+$/.test(arg)) : await launchedGuarded(launchArgs);
    if (opts.userId !== OWNER && (!opts.viewer || !guarded)) throw new HttpError(403, "替别人跑的运行只能用沙箱执行器里开的浏览器：用 `aad omem-browser open` 重新打开（先关掉它）");
    const lend = opts.lent && { id: opts.lent.id, lender: opts.lent.lender, mode: opts.lent.mode };
    if (login) {
      if (!guarded || !await login.lease.valid()) throw new HttpError(403, "浏览器授权已失效");
      if (login.prepared) {
        const first = login.prepared;
        login.prepared = undefined;
        await applyBrowserLogin(socket, first);
        login.port = port;
        await audit(app, opts.userId, "credentials.browser.open", opts.profile, { source: "agent", runId: opts.runId });
      } else if (login.port !== port) throw new HttpError(409, "请重新打开专用浏览器");
    }
    const { session, added } = await attachAgentPage(app, { ...opts, lend, port, guarded, detach: () => socket.terminate() });
    if (added) {
      sessionId = session.id;
      if (socket.readyState !== WebSocket.OPEN) {
        await closeSession(app, session.id);
        throw new HttpError(409, "浏览器页面已经关闭");
      }
      // A browser on this machine stays after the run unless closed: close it when the run ends (a sandboxed
      // run's executor closes its own, desktop-executor.ts).
      if (!opts.viewer && opts.onRunEnd) {
        const id = session.id;
        opts.onRunEnd(() => releaseAgentBrowser(app, id, () => closeBrowserAt(port)));
      }
      await addRunEvent(app, opts.runId, "status", { text: "已打开远程浏览器", sessionId, link: `#/remote/${sessionId}` });
    }
    return { id: session.id };
  } catch (e) {
    login?.terminate();
    socket.terminate();
    throw e;
  }
}
